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

import { compareText, orderedCfgs } from "./cpg-graph.js";
import { rankOf } from "./eff.js";
import { classifyExpression, classifyStatement } from "./effect-model.js";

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
]);

const TYPE_ORDER = new Map(TYPE_TAGS.map((tag, index) => [tag, index]));

const NON_CALLABLE = new Set([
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
 * @param {{
 *   programCFG?: object,
 *   ir?: object | null,
 *   abstractResults?: Map<number, object>,
 *   dataflowResults?: Map<number, object>,
 *   callgraph?: object | null,
 *   dynamic?: object | null,
 * }} [context] `dynamic` 必须是 `normalizeDynamicObservations()` 的结果：
 *   只有通过源码指纹绑定且被观察者标记为完整的证据才进入类型事实；原始
 *   输入（缺 `complete` / `unbound` / 指纹错误 / 截断）一律拒绝并失败关闭。
 * @returns {object}
 */
export function inferTypes(context = {}) {
  const cfgs = orderedCfgs(context.programCFG);
  const abstractResults = asMap(context.abstractResults);
  const dataflowResults = asMap(context.dataflowResults);
  const limitations = new Set();
  const functions = [];
  const typesByCfg = new Map();
  let complete = true;
  let runtimeEvidence = 0;
  const dynamicEvidence = context.dynamic ?? null;
  const dynamicUsable =
    dynamicEvidence != null &&
    dynamicEvidence.complete === true &&
    dynamicEvidence.unbound === false;

  if (dynamicEvidence != null && !dynamicUsable) {
    // 失败关闭：未通过指纹 / 完整性校验的观察不是类型证据。静默使用
    // 过期数据会把“另一个版本的运行时值”写成当前程序的类型事实。
    limitations.add("types-dynamic-evidence-incomplete");
    complete = false;

    for (const error of dynamicEvidence.errors ?? []) {
      if (typeof error?.code === "string") {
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
    } else if (abstract.complete === false) {
      limitations.add("types-abstract-incomplete");
      complete = false;

      for (const limitation of abstract.limitations ?? []) {
        if (typeof limitation === "string") {
          limitations.add(limitation);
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
      dynamicUsable ? dynamicEvidence.inputs : null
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

  return {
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
}

/**
 * @param {object} cfg
 * @param {object | null} abstract
 * @param {object | undefined} dataflow
 * @param {Map<string, string>} names
 * @returns {Map<string, object>}
 */
function inferBindings(cfg, abstract, dataflow, names) {
  const bindings = new Map();

  for (const [nodeId, states] of sortedStateEntries(abstract?.states)) {
    void nodeId;

    for (const phase of ["before", "after"]) {
      const state = states?.[phase];

      if (!(state instanceof Map)) {
        continue;
      }

      for (const [key, value] of sortedValueEntries(state)) {
        if (value?.kind === "unknown") {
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

        entry.evidence.add(`abstract:${value?.kind ?? "unknown"}`);
      }
    }
  }

  for (const definition of dataflow?.definitions ?? []) {
    if (definition.field) {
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
 *
 * @param {Map<string, object>} bindings
 * @param {object} cfg
 * @param {object | null} ir
 * @param {{ globals?: object, functions?: object } | null} inputs
 *   已通过 `normalizeDynamicObservations()` 校验的 `inputs`；null 表示没有
 *   可用证据。
 * @returns {number}
 */
function applyRuntimeInputs(bindings, cfg, ir, inputs) {
  if (!inputs || typeof inputs !== "object") {
    return 0;
  }

  let count = 0;

  if (
    cfg.kind === "program" &&
    inputs.globals &&
    typeof inputs.globals === "object"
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

    for (
      let index = 0;
      index < parameters.length && index < args.length;
      index++
    ) {
      const type = runtimeTypeOf(args[index]);

      if (!type) {
        continue;
      }

      const entry = ensureBinding(
        bindings,
        cfg,
        parameters[index].key,
        parameters[index].name
      );

      entry.types.add(type);
      entry.evidence.add("runtime:argument");
      entry.confidence = confidenceOf(entry.types, entry.unknown);
      count++;
    }
  }

  return count;
}

/**
 * @param {Map<string, object>} bindings
 * @param {string} name
 * @returns {object | null}
 */
function findBindingByName(bindings, name) {
  for (const entry of bindings.values()) {
    if (entry.name === name) {
      return entry;
    }
  }

  return null;
}

/**
 * @param {Record<string, unknown> | undefined} functions
 * @param {object} cfg
 * @returns {unknown[] | null}
 */
function runtimeArguments(functions, cfg) {
  if (!functions || typeof functions !== "object") {
    return null;
  }

  const provided =
    functions[String(cfg.id)] ??
    functions[cfg.id] ??
    (cfg.name ? functions[cfg.name] : undefined);

  if (Array.isArray(provided)) {
    return provided;
  }

  return Array.isArray(provided?.args) ? provided.args : null;
}

/**
 * @param {object} cfg
 * @param {object | null} ir
 * @returns {Array<{ key: string, name: string }>}
 */
function parameterBindings(cfg, ir) {
  const definitions = ir?.referencesById?.get?.(cfg.id)?.entryDefs ?? [];
  const result = [];
  const seen = new Set();

  for (const definition of definitions) {
    if (
      definition.defKind !== "param" ||
      typeof definition.bindingKey !== "string" ||
      seen.has(definition.bindingKey)
    ) {
      continue;
    }

    seen.add(definition.bindingKey);
    result.push({
      key: definition.bindingKey,
      name: definition.name ?? definition.bindingKey,
    });
  }

  return result;
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function runtimeTypeOf(value) {
  if (value === null) {
    return "null";
  }

  if (Array.isArray(value)) {
    return "array";
  }

  if (typeof value === "function") {
    return "function";
  }

  const type = typeof value;

  return TYPE_ORDER.has(type) ? type : null;
}

/**
 * @param {Map<string, object>} bindings
 * @param {object} cfg
 * @param {string} key
 * @param {string | null | undefined} name
 * @returns {object}
 */
function ensureBinding(bindings, cfg, key, name) {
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

/**
 * @param {object} definition
 * @returns {string | null}
 */
function definitionType(definition) {
  return definition.kind === "function-hoist" ? "function" : null;
}

/**
 * @param {Set<string>} types
 * @param {boolean} unknown
 * @returns {"high" | "medium" | "low"}
 */
function confidenceOf(types, unknown) {
  if (types.size === 1 && types.has("unknown")) {
    return "low";
  }

  if (types.size === 1) {
    return unknown ? "medium" : "high";
  }

  return "medium";
}

/**
 * @param {object | null} value
 * @returns {string[]}
 */
function typesOfAbstractValue(value) {
  switch (value?.kind) {
    case "constant": {
      const type = typeOfRuntime(value.value);

      return type ? [type] : [];
    }

    case "interval": {
      return ["number"];
    }

    case "string": {
      return ["string"];
    }

    case "nullish": {
      return ["null", "undefined"];
    }

    case "object": {
      return [normalizeObjectKind(value.objectKind)];
    }

    default: {
      return [];
    }
  }
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function typeOfRuntime(value) {
  if (value === null) {
    return "null";
  }

  if (value === undefined) {
    return "undefined";
  }

  const type = typeof value;

  return TYPE_ORDER.has(type) ? type : null;
}

/**
 * @param {unknown} objectKind
 * @returns {string}
 */
function normalizeObjectKind(objectKind) {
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

/**
 * @param {object} cfg
 * @returns {{ effect: string, counts: Record<string, number> }}
 */
function summarizeFunctionEffects(cfg) {
  const counts = {};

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

    counts[category] = (counts[category] ?? 0) + 1;
  }

  const effect = Object.keys(counts).reduce(
    (best, category) => (rankOf(category) > rankOf(best) ? category : best),
    "none"
  );

  return { effect, counts: sortRecord(counts) };
}

/**
 * @param {object | null} ir
 * @param {Map<number, Map<string, object>>} typesByCfg
 * @returns {object[]}
 */
function detectTypeDiagnostics(ir, typesByCfg) {
  const diagnostics = [];

  for (const op of ir?.ops ?? []) {
    if (op.resolution !== "unresolved" || op.calleeKind !== "identifier") {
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

    const [type] = entry.types;

    if (!NON_CALLABLE.has(type)) {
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

/**
 * @param {object | null} ir
 * @returns {Map<string, string>}
 */
function collectBindingNames(ir) {
  const names = new Map();
  const referencesById = ir?.referencesById;

  if (!(referencesById instanceof Map)) {
    return names;
  }

  const note = (key, name) => {
    if (
      typeof key === "string" &&
      typeof name === "string" &&
      !names.has(key)
    ) {
      names.set(key, name);
    }
  };

  for (const references of referencesById.values()) {
    for (const bucket of ["entryDefs", "defs", "reads", "writes", "calls"]) {
      for (const record of references?.[bucket] ?? []) {
        note(record.bindingKey, record.name);
      }
    }
  }

  return names;
}

/**
 * @param {string} key
 * @returns {string}
 */
function deriveName(key) {
  if (key.startsWith("global:")) {
    return key.slice("global:".length);
  }

  return key.split("#")[0] || key;
}

/**
 * @param {string} left
 * @param {string} right
 * @returns {number}
 */
function compareTypes(left, right) {
  return (
    (TYPE_ORDER.get(left) ?? Number.MAX_SAFE_INTEGER) -
      (TYPE_ORDER.get(right) ?? Number.MAX_SAFE_INTEGER) ||
    compareText(left, right)
  );
}

/**
 * @param {Map<number, object> | Iterable | null | undefined} states
 * @returns {Array<[number, object]>}
 */
function sortedStateEntries(states) {
  if (!(states instanceof Map)) {
    return [];
  }

  return [...states.entries()].sort((left, right) => left[0] - right[0]);
}

/**
 * @param {Map<string, object>} state
 * @returns {Array<[string, object]>}
 */
function sortedValueEntries(state) {
  return [...state.entries()]
    .filter(([key]) => typeof key === "string")
    .sort((left, right) => compareText(left[0], right[0]));
}

/**
 * @param {unknown} value
 * @returns {Map<number, object>}
 */
function asMap(value) {
  return value instanceof Map ? value : new Map();
}

/**
 * @param {Record<string, number>} counts
 * @returns {Record<string, number>}
 */
function sortRecord(counts) {
  const result = {};

  for (const key of Object.keys(counts).sort(compareText)) {
    result[key] = counts[key];
  }

  return result;
}
