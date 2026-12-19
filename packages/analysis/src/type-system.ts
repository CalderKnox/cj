/**
 * 类型与作用系统内核：用可计算的抽象类型描述绑定的良构性，并把
 * 函数级效果摘要与类型证据结合成可判定的诊断。
 *
 * 类型域是标签集合（联合类型）：
 * `unknown`、`null`、`undefined`、`boolean`、`number`、`bigint`、`string`、
 * `symbol`、`function`、`object`、`array`、`class`、`regexp`、`promise`。
 *
 * 证据来源：
 * - 抽象解释在每个 CFG 点给出的抽象值（常量 / 区间 / truthiness /
 *   nullish / 对象种类）；
 * - 调用点解析结果（用于发现“解析不到、且绑定类型明确不可调用”的调用）。
 *
 * 边界：只读、确定、有界；不做完整的 Hindley–Milner 推断，不做对象形状
 * 展开；`unknown` 是合法的顶类型，不等于“分析失败”。只有上游抽象解释
 * 不完整时 `complete=false`。
 *
 * 本模块是洞察基础设施，不是新的 MECE 分析层。
 */

import * as t from "@babel/types";
import type { DynamicValue } from "@cj/core/shared/boundary-values.js";

import type { AbstractInterpretationResult } from "./abstract-interpretation.js";
import type { AbstractState } from "./abstract-state.js";
import type { CallGraph } from "./callgraph.js";
import type { ProgramCFGResult, FunctionCFG } from "./cfg.js";
import { compareText, orderedCfgs } from "./cpg-graph.js";
import type { DataflowResult, DefinitionSite } from "./dataflow.js";
import { rankOf } from "./eff.js";
import { classifyExpression, classifyStatement } from "./effect-model.js";
import type { buildProgramIR } from "./ir.js";
import type { AbstractValue } from "./lattice.js";

/** 类型标签的稳定顺序。 */
export const TYPE_TAGS = Object.freeze([
  "unknown",
  "null",
  "undefined",
  "boolean",
  "number",
  "bigint",
  "string",
  "symbol",
  "function",
  "object",
  "array",
  "class",
  "regexp",
  "promise",
] as const);

/** 可计算的抽象类型标签。 */
export type TypeTag = (typeof TYPE_TAGS)[number];

/** 类型置信度。 */
export type TypeConfidence = "high" | "medium" | "low";

type ProgramIR = ReturnType<typeof buildProgramIR>;
type DynamicFunctionValues = Readonly<{ [key: string]: DynamicValue }>;

interface DynamicInputs {
  readonly globals?: DynamicFunctionValues;
  readonly functions?: DynamicFunctionValues;
}

interface DynamicError {
  readonly code?: string;
  readonly message?: string;
}

interface DynamicObservationsView {
  readonly complete?: boolean;
  readonly unbound?: boolean;
  readonly errors?: readonly DynamicError[];
  readonly inputs?: DynamicInputs | null;
}

/** 类型系统输入。 */
export interface TypeSystemContext {
  readonly programCFG?: ProgramCFGResult | null;
  readonly ir?: ProgramIR | null;
  readonly abstractResults?: ReadonlyMap<
    number,
    AbstractInterpretationResult
  > | null;
  readonly dataflowResults?: ReadonlyMap<number, DataflowResult> | null;
  readonly callgraph?: CallGraph | null;
  readonly dynamic?: DynamicObservationsView | null;
}

interface BindingEntry {
  readonly key: string;
  readonly name: string;
  readonly cfgId: number;
  readonly types: Set<TypeTag>;
  readonly evidence: Set<string>;
  unknown: boolean;
  confidence: TypeConfidence;
}

/** 函数摘要中的绑定类型投影。 */
export interface TypeBinding {
  readonly key: string;
  readonly name: string;
  readonly types: TypeTag[];
  readonly confidence: TypeConfidence;
}

/** 函数级效果摘要。 */
export interface TypeEffectSummary {
  readonly effect: string;
  readonly counts: Readonly<Record<string, number>>;
}

/** 函数级类型摘要。 */
export interface TypeFunction {
  readonly cfgId: number;
  readonly kind: "program" | "function";
  readonly name: string | null;
  readonly bindings: TypeBinding[];
  readonly effects: TypeEffectSummary;
}

/** 类型系统诊断。 */
export interface TypeDiagnostic {
  readonly code: "type/call-non-function";
  readonly severity: "warning";
  readonly cfgId: number;
  readonly nodeId: number;
  readonly bindingKey: string;
  readonly name: string;
  readonly type: TypeTag;
  readonly message: string;
}

/** 类型系统统计。 */
export interface TypeSystemStats {
  readonly functions: number;
  readonly bindings: number;
  readonly known: number;
  readonly unknown: number;
  readonly runtime: number;
  readonly runtimeRejected: number;
  readonly diagnostics: number;
}

/** 类型系统完整输出。 */
export interface TypeSystemResult {
  readonly schemaVersion: 1;
  readonly engine: "cj-types";
  readonly types: TypeTag[];
  readonly functions: TypeFunction[];
  readonly diagnostics: TypeDiagnostic[];
  readonly stats: TypeSystemStats;
  readonly complete: boolean;
  readonly limitations: string[];
}

interface ParameterBinding {
  readonly key: string;
  readonly name: string;
  readonly slot: number;
}

const TYPE_ORDER: ReadonlyMap<string, number> = new Map(
  TYPE_TAGS.map((tag, index) => [tag, index])
);

const NON_CALLABLE: ReadonlySet<TypeTag> = new Set([
  "null",
  "undefined",
  "boolean",
  "number",
  "bigint",
  "string",
  "symbol",
]);

/**
 * 推断每个函数 / 绑定的抽象类型，并生成类型诊断与函数效果摘要。
 *
 * `dynamic` 必须是 `normalizeDynamicObservations()` 的结果：只有通过源码
 * 指纹绑定且被观察者标记为完整的证据才进入类型事实；原始输入一律拒绝并
 * 失败关闭。
 */
export function inferTypes(context: TypeSystemContext = {}) {
  // SAFETY: orderedCfgs() only returns entries from the typed buildProgramCFG result.
  const cfgs = orderedCfgs(context.programCFG) as FunctionCFG[];
  const abstractResults = asMap(context.abstractResults);
  const dataflowResults = asMap(context.dataflowResults);
  const limitations = new Set<string>();
  const functions: TypeFunction[] = [];
  const typesByCfg = new Map<number, Map<string, BindingEntry>>();
  let complete = true;
  let runtimeEvidence = 0;
  const dynamicEvidence = context.dynamic ?? null;
  const dynamicUsable =
    dynamicEvidence != null &&
    isNormalizedDynamicEvidence(dynamicEvidence) &&
    dynamicEvidence.complete === true &&
    dynamicEvidence.unbound === false;

  if (cfgs.length === 0) {
    limitations.add("types-program-missing");
    complete = false;
  }

  if (dynamicEvidence != null && !dynamicUsable) {
    // 失败关闭：未通过指纹 / 完整性校验的观察不是类型证据。静默使用
    // 过期数据会把“另一个版本的运行时值”写成当前程序的类型事实。
    limitations.add("types-dynamic-evidence-incomplete");
    complete = false;

    for (const error of asList(dynamicEvidence.errors)) {
      if (
        error &&
        typeof error === "object" &&
        typeof error.code === "string"
      ) {
        limitations.add(`types-${error.code}`);
      }
    }
  }

  const names = collectBindingNames(context.ir ?? null);

  for (const cfg of cfgs) {
    const abstract = abstractResults.get(cfg.id) ?? null;

    if (!abstract) {
      limitations.add("types-abstract-missing");
      complete = false;
    } else if (abstract.complete !== true) {
      limitations.add("types-abstract-incomplete");
      complete = false;

      for (const limitation of asList(abstract.limitations)) {
        if (
          limitation &&
          typeof limitation === "object" &&
          typeof limitation.code === "string"
        ) {
          limitations.add(limitation.code);
        }
      }
    }

    const bindings = inferBindings(
      cfg,
      abstract,
      dataflowResults.get(cfg.id),
      names
    );

    runtimeEvidence += applyRuntimeInputs(
      bindings,
      cfg,
      context.ir ?? null,
      dynamicUsable ? (dynamicEvidence.inputs ?? null) : null
    );

    const effects = summarizeFunctionEffects(cfg);

    typesByCfg.set(cfg.id, bindings);
    functions.push({
      cfgId: cfg.id,
      kind: cfg.kind,
      name: cfg.name ?? null,
      bindings: [...bindings.values()].map((entry) => ({
        key: entry.key,
        name: entry.name,
        types: [...entry.types].sort(compareTypes),
        confidence: entry.confidence,
      })),
      effects,
    });
  }

  const diagnostics = detectTypeDiagnostics(context.ir ?? null, typesByCfg);
  const result: TypeSystemResult = {
    schemaVersion: 1,
    engine: "cj-types",
    types: [...TYPE_TAGS],
    functions,
    diagnostics,
    stats: {
      functions: functions.length,
      bindings: functions.reduce(
        (sum, entry) => sum + entry.bindings.length,
        0
      ),
      known: functions.reduce(
        (sum, entry) =>
          sum +
          entry.bindings.filter((binding) => binding.confidence === "high")
            .length,
        0
      ),
      unknown: functions.reduce(
        (sum, entry) =>
          sum +
          entry.bindings.filter((binding) => binding.types.includes("unknown"))
            .length,
        0
      ),
      runtime: runtimeEvidence,
      runtimeRejected: dynamicEvidence != null && !dynamicUsable ? 1 : 0,
      diagnostics: diagnostics.length,
    },
    complete,
    limitations: [...limitations].sort(compareText),
  };

  return result;
}

function inferBindings(
  cfg: FunctionCFG,
  abstract: AbstractInterpretationResult | null,
  dataflow: DataflowResult | undefined,
  names: ReadonlyMap<string, string>
) {
  const bindings = new Map<string, BindingEntry>();

  for (const [, states] of sortedStateEntries(abstract?.states)) {
    for (const phase of ["before", "after"] as const) {
      const state = states[phase];

      if (!(state instanceof Map)) {
        continue;
      }

      for (const [key, value] of sortedValueEntries(state)) {
        if (value.kind === "unknown") {
          const entry = ensureBinding(bindings, cfg, key, names.get(key));

          entry.unknown = true;
          entry.evidence.add("abstract:unknown");
          continue;
        }

        const types = typesOfAbstractValue(value);

        if (types.length === 0) {
          continue;
        }

        const entry = ensureBinding(bindings, cfg, key, names.get(key));

        for (const type of types) {
          entry.types.add(type);
        }

        entry.evidence.add(`abstract:${value.kind}`);
      }
    }
  }

  for (const definition of asList(dataflow?.definitions)) {
    if (!definition || typeof definition !== "object" || definition.field) {
      continue;
    }

    const entry = ensureBinding(
      bindings,
      cfg,
      definition.bindingKey,
      definition.name ?? names.get(definition.bindingKey)
    );
    const type = definitionType(definition);

    if (type) {
      entry.types.add(type);
      entry.evidence.add(`definition:${definition.defKind}`);
    }
  }

  for (const entry of bindings.values()) {
    if (entry.types.size === 0) {
      entry.types.add("unknown");
    }

    entry.confidence = confidenceOf(entry.types, entry.unknown);
  }

  return bindings;
}

/**
 * 动态辅助静态：用**已验证**的具体值补充绑定类型。单次观察只作为证据，
 * 不冒充完整类型证明；置信度仍由 `confidenceOf` 计算。
 */
function applyRuntimeInputs(
  bindings: Map<string, BindingEntry>,
  cfg: FunctionCFG,
  ir: ProgramIR | null,
  inputs: DynamicInputs | null
) {
  if (!inputs) {
    return 0;
  }

  let count = 0;

  if (
    cfg.kind === "program" &&
    inputs.globals &&
    typeof inputs.globals === "object" &&
    !Array.isArray(inputs.globals)
  ) {
    for (const name of Object.keys(inputs.globals).sort()) {
      const type = runtimeTypeOf(inputs.globals[name]);

      if (!type) {
        continue;
      }

      const entry =
        findBindingByName(bindings, name) ??
        ensureBinding(bindings, cfg, `global:${name}`, name);

      entry.types.add(type);
      entry.evidence.add("runtime:global");
      entry.confidence = confidenceOf(entry.types, entry.unknown);
      count++;
    }
  }

  if (cfg.kind === "function") {
    const args = runtimeArguments(inputs.functions, cfg);

    if (!args) {
      return count;
    }

    const parameters = parameterBindings(cfg, ir);

    for (const parameter of parameters) {
      const value = args[parameter.slot];

      if (value === undefined) {
        continue;
      }

      const type = runtimeTypeOf(value);

      if (!type) {
        continue;
      }

      const entry = ensureBinding(bindings, cfg, parameter.key, parameter.name);

      entry.types.add(type);
      entry.evidence.add("runtime:argument");
      entry.confidence = confidenceOf(entry.types, entry.unknown);
      count++;
    }
  }

  return count;
}

function findBindingByName(
  bindings: ReadonlyMap<string, BindingEntry>,
  name: string
) {
  for (const entry of bindings.values()) {
    if (entry.name === name) {
      return entry;
    }
  }

  return null;
}

function runtimeArguments(
  functions: DynamicFunctionValues | undefined,
  cfg: FunctionCFG
) {
  if (!functions || typeof functions !== "object" || Array.isArray(functions)) {
    return null;
  }

  const idKey = String(cfg.id);
  const byId = Object.hasOwn(functions, idKey) ? functions[idKey] : undefined;
  const byNumericId = Object.hasOwn(functions, cfg.id)
    ? Reflect.get(functions, cfg.id)
    : undefined;
  const byName =
    cfg.name && Object.hasOwn(functions, cfg.name)
      ? functions[cfg.name]
      : undefined;
  const provided: DynamicValue | undefined = byId ?? byNumericId ?? byName;

  if (Array.isArray(provided)) {
    return provided;
  }

  const args: unknown =
    provided && typeof provided === "object"
      ? Object.hasOwn(provided, "args")
        ? Reflect.get(provided, "args")
        : null
      : null;

  const result: readonly DynamicValue[] | null = Array.isArray(args)
    ? args
    : null;

  return result;
}

function parameterBindings(cfg: FunctionCFG, ir: ProgramIR | null) {
  const references =
    ir?.referencesById instanceof Map
      ? (ir.referencesById.get(cfg.id) ?? null)
      : null;
  const definitions = asList(references?.entryDefs);
  const slots = parameterSlots(cfg);
  const result: ParameterBinding[] = [];
  const seen = new Set<string>();

  for (const definition of definitions) {
    if (
      !definition ||
      typeof definition !== "object" ||
      definition.defKind !== "param" ||
      typeof definition.bindingKey !== "string" ||
      seen.has(definition.bindingKey)
    ) {
      continue;
    }

    // 解构参数里的每个标识符都共享同一个运行时实参（整个对象 / 数组），
    // 不能按 entryDefs 的相对顺序扁平化成独立的位置槽位。
    const slot = slots.get(definition.node);

    if (slot == null) {
      continue;
    }

    seen.add(definition.bindingKey);
    result.push({
      key: definition.bindingKey,
      name: definition.name ?? definition.bindingKey,
      slot,
    });
  }

  return result;
}

function parameterSlots(cfg: FunctionCFG) {
  const slots = new Map<t.Node, number>();

  if (!t.isFunction(cfg.node)) {
    return slots;
  }

  cfg.node.params.forEach((param, index) => {
    const identifier = directParameterIdentifier(param);

    if (identifier) {
      slots.set(identifier, index);
    }
  });

  return slots;
}

function directParameterIdentifier(param: t.Node | null | undefined) {
  if (t.isIdentifier(param)) {
    return param;
  }

  if (t.isAssignmentPattern(param) && t.isIdentifier(param.left)) {
    return param.left;
  }

  return null;
}

function runtimeTypeOf(value: DynamicValue) {
  return typeOfRuntime(value);
}

function ensureBinding(
  bindings: Map<string, BindingEntry>,
  cfg: FunctionCFG,
  key: string,
  name: string | null | undefined
) {
  let entry = bindings.get(key);

  if (!entry) {
    entry = {
      key,
      name: name ?? deriveName(key),
      cfgId: cfg.id,
      types: new Set(),
      evidence: new Set(),
      unknown: false,
      confidence: "low",
    };
    bindings.set(key, entry);
  }

  return entry;
}

function definitionType(definition: DefinitionSite) {
  return definition.kind === "function-hoist"
    ? ("function" satisfies TypeTag)
    : null;
}

function confidenceOf(types: ReadonlySet<TypeTag>, unknown: boolean) {
  if (types.size === 1 && types.has("unknown")) {
    return "low" satisfies TypeConfidence;
  }

  if (types.size === 1) {
    return (unknown ? "medium" : "high") satisfies TypeConfidence;
  }

  return "medium" satisfies TypeConfidence;
}

function typesOfAbstractValue(value: AbstractValue) {
  let result: TypeTag[] = [];

  switch (value.kind) {
    case "constant": {
      const type = typeOfRuntime(value.value);
      result = type ? [type] : [];
      break;
    }

    case "interval": {
      result = ["number"];
      break;
    }

    case "string": {
      result = ["string"];
      break;
    }

    case "nullish": {
      result = ["null", "undefined"];
      break;
    }

    case "object": {
      result = [normalizeObjectKind(value.objectKind)];
      break;
    }

    default: {
      result = [];
    }
  }

  return result;
}

function typeOfRuntime<Value>(value: Value) {
  if (value === null) {
    return "null";
  }

  if (value === undefined) {
    return "undefined";
  }

  const type = typeof value;

  return isTypeTag(type) ? type : null;
}

function isTypeTag(value: string): value is TypeTag {
  for (const tag of TYPE_TAGS) {
    if (tag === value) {
      return true;
    }
  }

  return false;
}

function normalizeObjectKind(objectKind: string) {
  switch (objectKind) {
    case "function":
    case "class":
    case "array":
    case "regexp":
    case "promise": {
      return objectKind;
    }

    default: {
      return "object";
    }
  }
}

function summarizeFunctionEffects(cfg: FunctionCFG) {
  const counts: Record<string, number> = {};

  for (const node of cfg.nodes) {
    if (!node.node) {
      continue;
    }

    const category =
      node.kind === "test" ||
      node.kind === "update" ||
      node.kind === "iteration"
        ? classifyExpression(node.node)
        : classifyStatement(node.node);

    const current = Object.hasOwn(counts, category)
      ? (counts[category] ?? 0)
      : 0;
    Object.defineProperty(counts, category, {
      value: current + 1,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }

  const effect = Object.keys(counts).reduce(
    (best, category) => (rankOf(category) > rankOf(best) ? category : best),
    "none"
  );

  const result: TypeEffectSummary = {
    effect,
    counts: sortRecord(counts),
  };

  return result;
}

function detectTypeDiagnostics(
  ir: ProgramIR | null,
  typesByCfg: ReadonlyMap<number, ReadonlyMap<string, BindingEntry>>
) {
  const diagnostics: TypeDiagnostic[] = [];

  for (const op of asList(ir?.ops)) {
    if (
      !op ||
      typeof op !== "object" ||
      op.resolution !== "unresolved" ||
      op.calleeKind !== "identifier"
    ) {
      continue;
    }

    if (
      typeof op.bindingKey !== "string" ||
      op.bindingKey.startsWith("global:")
    ) {
      continue;
    }

    const entry = typesByCfg.get(op.cfgId)?.get(op.bindingKey);

    if (!entry || entry.confidence !== "high" || entry.types.size !== 1) {
      continue;
    }

    const type = entry.types.values().next().value;

    if (type == null || !NON_CALLABLE.has(type)) {
      continue;
    }

    diagnostics.push({
      code: "type/call-non-function",
      severity: "warning",
      cfgId: op.cfgId,
      nodeId: op.nodeId,
      bindingKey: op.bindingKey,
      name: op.name ?? deriveName(op.bindingKey),
      type,
      message: `call target ${op.name ?? op.bindingKey} is statically ${type}, not callable`,
    });
  }

  return diagnostics.sort(
    (left, right) =>
      left.cfgId - right.cfgId ||
      left.nodeId - right.nodeId ||
      compareText(left.code, right.code)
  );
}

function collectBindingNames(ir: ProgramIR | null) {
  const names = new Map<string, string>();
  const referencesById = ir?.referencesById;

  if (!(referencesById instanceof Map)) {
    return names;
  }

  const note = (
    key: string | null | undefined,
    name: string | null | undefined
  ) => {
    if (
      typeof key === "string" &&
      typeof name === "string" &&
      !names.has(key)
    ) {
      names.set(key, name);
    }
  };

  for (const references of referencesById.values()) {
    if (!references || typeof references !== "object") {
      continue;
    }

    const noteBucket = (bucket: readonly unknown[]) => {
      for (const record of bucket) {
        if (!record || typeof record !== "object") {
          continue;
        }

        const bindingKey = Reflect.get(record, "bindingKey");
        const name = Reflect.get(record, "name");
        note(
          typeof bindingKey === "string" ? bindingKey : null,
          typeof name === "string" ? name : null
        );
      }
    };

    noteBucket(asList(references.entryDefs));
    noteBucket(asList(references.defs));
    noteBucket(asList(references.reads));
    noteBucket(asList(references.writes));
    noteBucket(asList(references.calls));
  }

  return names;
}

function deriveName(key: string) {
  if (key.startsWith("global:")) {
    return key.slice("global:".length);
  }

  return key.split("#")[0] || key;
}

function compareTypes(left: string, right: string) {
  return (
    (TYPE_ORDER.get(left) ?? Number.MAX_SAFE_INTEGER) -
      (TYPE_ORDER.get(right) ?? Number.MAX_SAFE_INTEGER) ||
    compareText(left, right)
  );
}

function sortedStateEntries(
  states:
    | ReadonlyMap<number, { before: AbstractState; after: AbstractState }>
    | null
    | undefined
) {
  if (!(states instanceof Map)) {
    return [];
  }

  return [...states.entries()].sort((left, right) => left[0] - right[0]);
}

function sortedValueEntries<Value>(state: ReadonlyMap<string | symbol, Value>) {
  const result: [string, Value][] = [];

  for (const [key, value] of state) {
    if (typeof key === "string") {
      result.push([key, value]);
    }
  }

  return result.sort((left, right) => compareText(left[0], right[0]));
}

/**
 * 只接受 `normalizeDynamicObservations()` 的完整投影：缺字段或伪造
 * `{complete:true, unbound:false}` 的原始输入一律失败关闭。
 */
function isNormalizedDynamicEvidence(value: DynamicObservationsView) {
  if (typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  const sourceHash: unknown = Reflect.get(value, "sourceHash");
  const inputs: unknown = Reflect.get(value, "inputs");
  const errors: unknown = Reflect.get(value, "errors");

  return (
    Number.isInteger(Reflect.get(value, "schemaVersion")) &&
    Array.isArray(Reflect.get(value, "branches")) &&
    Array.isArray(Reflect.get(value, "taint")) &&
    Array.isArray(errors) &&
    errors.length === 0 &&
    Array.isArray(Reflect.get(value, "limitations")) &&
    typeof Reflect.get(value, "complete") === "boolean" &&
    typeof Reflect.get(value, "truncated") === "boolean" &&
    typeof Reflect.get(value, "unbound") === "boolean" &&
    (sourceHash === null || typeof sourceHash === "string") &&
    (inputs === null ||
      (typeof inputs === "object" && !Array.isArray(inputs))) &&
    (Reflect.get(value, "unbound") !== false ||
      (typeof sourceHash === "string" && sourceHash.length > 0))
  );
}

function asMap<Entry>(value: ReadonlyMap<number, Entry> | null | undefined) {
  return value instanceof Map ? value : new Map<number, Entry>();
}

function asList<Entry>(value: readonly Entry[] | null | undefined) {
  return Array.isArray(value) ? value : [];
}

function sortRecord(value: Readonly<Record<string, number>>) {
  const result: Record<string, number> = {};

  for (const key of Object.keys(value).sort(compareText)) {
    Object.defineProperty(result, key, {
      value: value[key] ?? 0,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }

  return result;
}
