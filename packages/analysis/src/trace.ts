/**
 * 运行时追踪（trace）层：归一化调用序列、运行时值剖面与动态污点事件，
 * 并与静态调用图 / 类型系统 / 污点 finding 交叉验证。
 *
 * 动态观察由调用方以**纯数据**注入，本模块不执行输入、不创建 VM、不插桩。
 * 追踪证据的作用是：
 * - 静态难以获得的运行时调用 / 参数 / 类型，直接进入证据链；
 * - 与静态结论不一致时披露为 contradiction，而不是静默接受；
 * - 未观察到的静态调用 / sink 只记为 unobserved，不构成反证。
 */

import { checkSchemaVersion } from "@cj/core/schema-versions.js";
import { positiveInteger } from "@cj/core/shared/budgets.js";

import { compareText } from "./cpg-graph.js";
import { provenanceOf } from "./provenance.js";
import type { AnalysisProvenance, AnalysisState } from "./provenance.js";

const MAX_EVENTS = 20_000;

/** Untrusted runtime trace input; every nested collection is normalized separately. */
export interface TraceRecord {
  readonly schemaVersion?: unknown;
  readonly sourceHash?: string | null;
  readonly complete?: boolean;
  readonly truncated?: boolean;
  readonly calls?: readonly unknown[];
  readonly values?: readonly unknown[];
  readonly taint?: readonly unknown[];
  readonly line?: number | null;
  readonly column?: number | null;
  readonly name?: string | null;
  readonly nodeId?: number | null;
  readonly bindingKey?: string | null;
  readonly type?: string | null;
  readonly sink?: TraceSink | null;
  readonly source?: TraceSink | null;
  readonly loc?: TraceSink | null;
  readonly start?: TraceSink | null;
  readonly accessPath?: string | null;
}

interface TraceComparable {
  readonly line?: number | null;
  readonly column?: number | null;
  readonly name?: string | null;
  readonly sink?: TraceSink | null;
}

interface TraceSink {
  readonly name?: string | null;
  readonly line?: number | null;
  readonly accessPath?: string | null;
  readonly loc?: TraceSink | null;
  readonly start?: TraceSink | null;
}

/** 运行时调用投影；额外字段原样保留。 */
export interface NormalizedTraceCall extends TraceComparable {
  readonly nodeId?: number | null;
}

/** 运行时值投影；额外字段原样保留。 */
export interface NormalizedTraceValue extends TraceComparable {
  readonly bindingKey?: string | null;
  readonly type?: string | null;
  readonly nodeId?: number | null;
  readonly accessPath?: string | null;
}

/** 运行时污点事件投影；额外字段原样保留。 */
export interface NormalizedTaintEvent extends TraceComparable {
  readonly source?: TraceSink | null;
}

import type { TypeBinding } from "./type-system.js";

/** trace 归一化的预算与来源绑定选项。 */
export interface TraceNormalizeOptions {
  readonly sourceHash?: string | null;
  readonly maxEvents?: number;
}

/** 归一化 trace 的稳定、可序列化形状。 */
export interface NormalizedTrace {
  readonly schemaVersion: 1;
  readonly engine: "cj-trace";
  readonly sourceHash: string | null;
  readonly bound: boolean;
  readonly calls: NormalizedTraceCall[];
  readonly values: NormalizedTraceValue[];
  readonly taint: NormalizedTaintEvent[];
  readonly complete: boolean;
  readonly truncated: boolean;
  readonly state: AnalysisState;
  readonly provenance: AnalysisProvenance;
  readonly limitations: string[];
  readonly stats: {
    readonly calls: number;
    readonly values: number;
    readonly taint: number;
    readonly truncated: boolean;
  };
}

/** 静态调用图中参与 trace 对齐的最小结构。 */
export interface TraceStaticCall {
  readonly id: string;
  readonly nodeId?: number | null;
  readonly name?: string | null;
  readonly loc?: TraceSink | null;
}

/** 静态调用图投影。 */
export interface TraceCallGraphView {
  readonly calls?: readonly TraceStaticCall[];
}

type TraceTypeBinding = Partial<Pick<TypeBinding, "key" | "name" | "types">>;

interface TraceTypeFunction {
  readonly bindings?: readonly TraceTypeBinding[];
}

/** 类型系统投影。 */
export interface TraceTypeSummaryView {
  readonly functions?: readonly TraceTypeFunction[];
}

/** 静态污点 finding 投影。 */
export interface TraceTaintFinding {
  readonly sink?: TraceSink | null;
}

/** trace 交叉验证的上下文。 */
export interface TraceValidationContext {
  readonly trace?: NormalizedTrace | null;
  readonly callgraph?: TraceCallGraphView | null;
  readonly types?: TraceTypeSummaryView | null;
  readonly taintFindings?: readonly TraceTaintFinding[];
}

type TraceFindingCode =
  | "trace/call-ambiguous"
  | "trace/call-unmatched"
  | "trace/value-contradiction"
  | "trace/taint-unexplained";
type TraceSeverity = "info" | "warning";

/** trace 交叉验证产生的单条证据。 */
export interface TraceFinding {
  readonly code: TraceFindingCode;
  readonly severity: TraceSeverity;
  readonly line: number | null | undefined;
  readonly message: string;
  readonly candidates?: readonly string[];
  readonly nodeId?: number | null;
  readonly name?: string | null;
  readonly bindingKey?: string | null;
}

interface TraceFindingExtra {
  readonly candidates?: readonly string[];
  readonly nodeId?: number | null;
  readonly name?: string | null;
  readonly bindingKey?: string | null;
}

interface CallValidation {
  readonly matched: number;
  readonly ambiguous: number;
  readonly unmatched: number;
  readonly unobserved: number;
  readonly unobservedCalls: string[];
  readonly findings: TraceFinding[];
  readonly complete: boolean;
}

interface ValueValidation {
  readonly confirmed: number;
  readonly refined: number;
  readonly contradicted: number;
  readonly unmatched: number;
  readonly findings: TraceFinding[];
  readonly complete: boolean;
}

interface TaintValidation {
  readonly corroborated: number;
  readonly dynamicOnly: number;
  readonly unobservedStatic: number;
  readonly findings: TraceFinding[];
  readonly complete: boolean;
}

/** trace 静态 × 动态交叉验证结果。 */
export interface TraceCrossValidation {
  readonly schemaVersion: 1;
  readonly engine: "cj-trace";
  readonly sourceHash: string | null;
  readonly bound: boolean;
  readonly calls: CallValidation;
  readonly values: ValueValidation;
  readonly taint: TaintValidation;
  readonly findings: TraceFinding[];
  readonly complete: boolean;
  readonly state: AnalysisState;
  readonly provenance: AnalysisProvenance;
  readonly truncated: boolean;
  readonly limitations: string[];
}

interface TypeLookupEntry {
  readonly types: readonly string[];
}

interface NormalizedEntries<Entry> {
  readonly entries: Entry[];
}

type TraceParser<Entry> = (entry: TraceRecord) => Entry | null;

const parseCall: TraceParser<NormalizedTraceCall> = (entry) =>
  hasValidTraceFields(entry) ? { ...entry } : null;
const parseValue: TraceParser<NormalizedTraceValue> = (entry) =>
  hasValidTraceFields(entry) ? { ...entry } : null;
const parseTaint: TraceParser<NormalizedTaintEvent> = (entry) =>
  hasValidTraceFields(entry) ? { ...entry } : null;

/**
 * 归一化 trace 输入。
 *
 * 输入可以是任意对象；只有数组形式的 calls / values / taint 会被消费。
 * 每个类别按各自稳定键去重，共享同一事件预算。
 */
export function normalizeTrace(
  value: TraceRecord | null | undefined,
  options: TraceNormalizeOptions = {}
) {
  const validInput = isTraceRecord(value);
  const input: TraceRecord = validInput ? value : {};
  const budget = { remaining: positiveInteger(options.maxEvents, MAX_EVENTS) };
  const rawExpected: unknown = options.sourceHash;
  const expected =
    typeof rawExpected === "string" && rawExpected.length > 0
      ? rawExpected
      : null;
  const rawSourceHash: unknown = Reflect.get(input, "sourceHash");
  const provided =
    typeof rawSourceHash === "string" && rawSourceHash.length > 0
      ? rawSourceHash
      : null;
  const limitations = new Set<string>();
  // 失败关闭：缺少 / 空 / 不匹配的期望哈希都不能把外部 trace 绑定到当前源码。
  const bound = expected !== null && provided !== null && provided === expected;
  const rawSchemaVersion: unknown = Object.hasOwn(input, "schemaVersion")
    ? Reflect.get(input, "schemaVersion")
    : undefined;
  const schemaCheck = checkSchemaVersion("analysis.trace", rawSchemaVersion);

  if (!schemaCheck.ok) {
    limitations.add("trace-schema-version");
  }

  if (value != null && !validInput) {
    limitations.add("trace-malformed");
  }

  if (
    rawSourceHash !== undefined &&
    rawSourceHash !== null &&
    typeof rawSourceHash !== "string"
  ) {
    limitations.add("trace-malformed");
  }

  if (input.complete !== undefined && typeof input.complete !== "boolean") {
    limitations.add("trace-malformed");
  }

  if (input.truncated !== undefined && typeof input.truncated !== "boolean") {
    limitations.add("trace-malformed");
  }

  if (input.truncated === true) {
    limitations.add("trace-truncated");
  }

  if (!bound) {
    limitations.add("trace-unbound");
  }

  const calls = normalizeEntries(
    arrayField(input, "calls", limitations),
    parseCall,
    callKey,
    budget,
    limitations
  );
  const values = normalizeEntries(
    arrayField(input, "values", limitations),
    parseValue,
    valueKey,
    budget,
    limitations
  );
  const taint = normalizeEntries(
    arrayField(input, "taint", limitations),
    parseTaint,
    taintKey,
    budget,
    limitations
  );
  const truncated = input.truncated === true || limitations.has("trace-budget");
  const limitationsList = [...limitations].sort();
  const complete =
    bound &&
    input.complete === true &&
    schemaCheck.ok &&
    !truncated &&
    !limitations.has("trace-malformed");
  const provenance = provenanceOf({
    sourceHash: provided,
    binding: bound ? "bound" : "unbound",
    complete,
    truncated,
    limitations: limitationsList,
  });
  const result: NormalizedTrace = {
    schemaVersion: 1,
    engine: "cj-trace",
    sourceHash: provided,
    bound,
    calls: calls.entries,
    values: values.entries,
    taint: taint.entries,
    complete,
    truncated,
    state: provenance.state,
    provenance,
    limitations: limitationsList,
    stats: {
      calls: calls.entries.length,
      values: values.entries.length,
      taint: taint.entries.length,
      truncated,
    },
  };

  return result;
}

/**
 * 静态 × 运行时追踪交叉验证。
 *
 * 未观察到的静态调用 / sink 只计入 unobserved；运行时独有证据则以 limitation
 * 和 warning finding 显式披露，保持失败关闭。
 */
export function crossValidateTrace(context: TraceValidationContext = {}) {
  const safeContext: TraceValidationContext =
    context && typeof context === "object" && !Array.isArray(context)
      ? context
      : {};
  const trace = validatePreNormalizedTrace(safeContext.trace ?? null);
  const calls = crossValidateCalls(trace.calls, safeContext.callgraph ?? null);
  const values = crossValidateValues(trace.values, safeContext.types ?? null);
  const taint = crossValidateTaint(
    trace.taint,
    Array.isArray(safeContext.taintFindings) ? safeContext.taintFindings : []
  );
  const findings = [
    ...calls.findings,
    ...values.findings,
    ...taint.findings,
  ].sort(compareFindings);
  const limitations = new Set<string>(trace.limitations);

  if (trace.limitations.includes("trace-malformed")) {
    limitations.add("trace-malformed");
  }

  if (trace.bound !== true) {
    limitations.add("trace-unbound");
  }

  if (calls.unmatched > 0) {
    limitations.add("trace-call-unmatched");
  }

  if (calls.ambiguous > 0) {
    limitations.add("trace-call-ambiguous");
  }

  if (values.contradicted > 0) {
    limitations.add("trace-value-contradiction");
  }

  if (taint.dynamicOnly > 0) {
    limitations.add("trace-taint-unexplained");
  }

  const limitationsList = [...limitations].sort();
  const complete =
    trace.bound === true &&
    trace.complete === true &&
    !limitations.has("trace-malformed") &&
    calls.unmatched === 0 &&
    calls.ambiguous === 0 &&
    values.contradicted === 0 &&
    taint.dynamicOnly === 0;
  const provenance = provenanceOf({
    sourceHash: trace.sourceHash,
    binding: trace.bound === true ? "bound" : "unbound",
    complete,
    truncated: trace.truncated === true,
    conflicts:
      trace.bound === true
        ? findings
            .filter((entry) => entry.code === "trace/value-contradiction")
            .map((entry) => entry.code)
        : [],
    limitations: limitationsList,
  });
  const result: TraceCrossValidation = {
    schemaVersion: 1,
    engine: "cj-trace",
    sourceHash: trace.sourceHash,
    bound: trace.bound === true,
    calls,
    values,
    taint,
    findings,
    complete,
    state: provenance.state,
    provenance,
    truncated: trace.truncated === true,
    limitations: limitationsList,
  };

  return result;
}

function crossValidateCalls(
  traceCalls: readonly NormalizedTraceCall[],
  callgraph: TraceCallGraphView | null
) {
  const staticCalls: readonly TraceStaticCall[] = Array.isArray(
    callgraph?.calls
  )
    ? callgraph.calls.filter(
        (call) => call && typeof call === "object" && !Array.isArray(call)
      )
    : [];
  const byNode = new Map<number, TraceStaticCall[]>();
  const bySite = new Map<string, TraceStaticCall[]>();

  for (const call of staticCalls) {
    if (Number.isInteger(call.nodeId)) {
      const nodeId = call.nodeId ?? 0;
      const list = byNode.get(nodeId) ?? [];
      list.push(call);
      byNode.set(nodeId, list);
    }

    const key = `${call.name ?? ""}|${staticCallLine(call) ?? ""}`;
    const list = bySite.get(key) ?? [];
    list.push(call);
    bySite.set(key, list);
  }

  const observed = new Set<string>();
  const findings: TraceFinding[] = [];
  let matched = 0;
  let ambiguous = 0;
  let unmatched = 0;

  for (const call of traceCalls) {
    let candidates: TraceStaticCall[];

    if (call.nodeId == null) {
      const key = `${call.name ?? ""}|${call.line ?? ""}`;
      candidates = filterStaticCandidates(bySite.get(key) ?? [], call);
    } else {
      candidates = byNode.get(call.nodeId) ?? [];

      if (candidates.length > 0) {
        candidates = filterStaticCandidates(candidates, call);
      }
    }

    if (candidates.length > 1) {
      ambiguous++;
      findings.push(
        finding(
          "trace/call-ambiguous",
          "warning",
          call.line,
          `trace call ${call.name ?? "?"} matches multiple static call sites`,
          { candidates: candidates.map((entry) => entry.id) }
        )
      );
      continue;
    }

    const match = candidates[0] ?? null;

    if (!match) {
      unmatched++;
      findings.push(
        finding(
          "trace/call-unmatched",
          "warning",
          call.line,
          `trace call ${call.name ?? "?"} has no static call site`,
          { nodeId: call.nodeId ?? null }
        )
      );
      continue;
    }

    matched++;
    observed.add(match.id);
  }

  const unobserved = staticCalls.filter((call) => !observed.has(call.id));
  const result: CallValidation = {
    matched,
    ambiguous,
    unmatched,
    unobserved: unobserved.length,
    unobservedCalls: unobserved.slice(0, 100).map((call) => call.id),
    findings,
    complete: ambiguous === 0 && unmatched === 0,
  };

  return result;
}

function filterStaticCandidates(
  candidates: readonly TraceStaticCall[],
  call: NormalizedTraceCall
) {
  let result = [...candidates];

  if (call.name != null) {
    const named = result.filter((entry) => entry.name === call.name);

    if (named.length > 0) {
      result = named;
    }
  }

  if (call.line != null) {
    const known = result.some((entry) => staticCallLine(entry) !== null);

    if (known) {
      result = result.filter((entry) => staticCallLine(entry) === call.line);
    }
  }

  if (call.column != null) {
    const known = result.some((entry) => staticCallColumn(entry) !== null);

    if (known) {
      result = result.filter(
        (entry) => staticCallColumn(entry) === call.column
      );
    }
  }

  return result;
}

function crossValidateValues(
  traceValues: readonly NormalizedTraceValue[],
  types: TraceTypeSummaryView | null
) {
  const staticTypes = collectStaticTypes(types);
  const findings: TraceFinding[] = [];
  let confirmed = 0;
  let refined = 0;
  let contradicted = 0;

  for (const value of traceValues) {
    const entry =
      staticTypes.get(value.bindingKey ?? "") ??
      staticTypes.get(value.name ?? "") ??
      null;

    if (!entry) {
      continue;
    }

    if (entry.types.includes("unknown") || entry.types.length === 0) {
      refined++;
      continue;
    }

    if (value.type && entry.types.includes(value.type)) {
      confirmed++;
      continue;
    }

    if (value.type && entry.types.length > 0) {
      contradicted++;
      findings.push(
        finding(
          "trace/value-contradiction",
          "warning",
          value.line,
          `runtime type ${value.type} contradicts static ${entry.types.join("|")}`,
          { name: value.name ?? null, bindingKey: value.bindingKey ?? null }
        )
      );
    }
  }

  const result: ValueValidation = {
    confirmed,
    refined,
    contradicted,
    unmatched: Math.max(
      0,
      traceValues.length - confirmed - refined - contradicted
    ),
    findings,
    complete: contradicted === 0,
  };

  return result;
}

function crossValidateTaint(
  traceTaint: readonly NormalizedTaintEvent[],
  staticFindings: readonly TraceTaintFinding[]
) {
  const findings: TraceFinding[] = [];
  const matchedStatic = new Set<TraceTaintFinding>();
  let corroborated = 0;
  let dynamicOnly = 0;

  for (const event of traceTaint) {
    const sink = recordField(event, "sink");
    const match = staticFindings.find((entry) =>
      staticSinkMatches(sink, recordField(entry, "sink"))
    );

    if (match) {
      corroborated++;
      matchedStatic.add(match);
    } else {
      dynamicOnly++;
      findings.push(
        finding(
          "trace/taint-unexplained",
          "warning",
          sinkLine(sink),
          `runtime taint event at ${sinkName(sink) ?? "sink"} has no static finding`
        )
      );
    }
  }

  const result: TaintValidation = {
    corroborated,
    dynamicOnly,
    unobservedStatic: staticFindings.length - matchedStatic.size,
    findings,
    complete: dynamicOnly === 0,
  };

  return result;
}

function normalizeEntries<Entry extends TraceComparable>(
  entries: readonly unknown[],
  parse: TraceParser<Entry>,
  keyOf: (entry: Entry) => string,
  budget: { remaining: number },
  limitations: Set<string>
) {
  const seen = new Set<string>();
  const result: Entry[] = [];

  for (const candidate of entries) {
    if (
      !candidate ||
      typeof candidate !== "object" ||
      Array.isArray(candidate)
    ) {
      limitations.add("trace-malformed");
      continue;
    }

    // SAFETY: the guard above proves a non-array object; only consumed fields
    // are interpreted, while the clone preserves the original trace payload.
    const entry = parse(candidate as TraceRecord);

    if (!entry) {
      limitations.add("trace-malformed");
      continue;
    }

    const key = keyOf(entry);

    if (seen.has(key)) {
      continue;
    }

    if (budget.remaining <= 0) {
      limitations.add("trace-budget");
      break;
    }

    budget.remaining -= 1;
    seen.add(key);
    result.push(entry);
  }

  const normalized: NormalizedEntries<Entry> = {
    entries: result.sort(
      (left, right) =>
        compareEntries(left, right) || compareText(keyOf(left), keyOf(right))
    ),
  };

  return normalized;
}

function callKey(call: NormalizedTraceCall) {
  return JSON.stringify([
    "call",
    call.nodeId ?? null,
    call.name ?? null,
    call.line ?? null,
    call.column ?? null,
    sinkName(recordField(call, "sink")),
  ]);
}

function valueKey(value: NormalizedTraceValue) {
  return JSON.stringify([
    "value",
    value.bindingKey ?? null,
    value.name ?? null,
    value.line ?? null,
    value.column ?? null,
    value.type ?? null,
    value.nodeId ?? null,
    value.accessPath ?? null,
    sinkName(recordField(value, "sink")),
  ]);
}

function taintKey(taint: NormalizedTaintEvent) {
  const sink = recordField(taint, "sink");
  const source = recordField(taint, "source");

  return JSON.stringify([
    "taint",
    sinkName(sink),
    sinkLine(sink),
    numberField(sink, "column"),
    numberField(sink, "nodeId"),
    stringField(sink, "accessPath"),
    stringField(source, "id"),
    stringField(source, "accessPath"),
    stringField(source, "name"),
    numberField(source, "line"),
    numberField(source, "column"),
  ]);
}

function compareEntries(left: TraceComparable, right: TraceComparable) {
  return (
    (left.line ?? 0) - (right.line ?? 0) ||
    (left.column ?? 0) - (right.column ?? 0) ||
    compareText(
      String(left.name ?? left.sink?.name ?? ""),
      String(right.name ?? right.sink?.name ?? "")
    )
  );
}

function collectStaticTypes(types: TraceTypeSummaryView | null) {
  const map = new Map<string, TypeLookupEntry>();
  const byName = new Map<string, TypeLookupEntry>();
  const ambiguousNames = new Set<string>();
  const functions = Array.isArray(types?.functions) ? types.functions : [];

  for (const fn of functions) {
    if (!fn || typeof fn !== "object") {
      continue;
    }

    const bindings = Array.isArray(fn.bindings) ? fn.bindings : [];

    for (const binding of bindings) {
      if (!binding || typeof binding !== "object") {
        continue;
      }

      const entry: TypeLookupEntry = {
        types: Array.isArray(binding.types) ? binding.types : [],
      };

      if (binding.key) {
        map.set(binding.key, entry);
      }

      if (!binding.name || ambiguousNames.has(binding.name)) {
        continue;
      }

      // 同名绑定出现在多个函数中时不能按名字匹配：trace 只带 name /
      // line，没有函数身份，名字回退会把 A 函数的值归到 B 函数的类型上。
      if (byName.has(binding.name) && byName.get(binding.name) !== entry) {
        ambiguousNames.add(binding.name);
        byName.delete(binding.name);

        continue;
      }

      byName.set(binding.name, entry);
    }
  }

  for (const [name, entry] of byName) {
    if (!map.has(name)) {
      map.set(name, entry);
    }
  }

  return map;
}

function finding(
  code: TraceFindingCode,
  severity: TraceSeverity,
  line: number | null | undefined,
  message: string,
  extra: TraceFindingExtra = {}
) {
  const result: TraceFinding = { code, severity, line, message, ...extra };

  return result;
}

function compareFindings(left: TraceFinding, right: TraceFinding) {
  return (
    (left.line ?? 0) - (right.line ?? 0) ||
    compareText(left.code, right.code) ||
    compareText(left.message, right.message)
  );
}

function isTraceRecord(
  value: TraceRecord | null | undefined
): value is TraceRecord {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function hasValidTraceFields(entry: TraceRecord) {
  for (const key of [
    "sourceHash",
    "name",
    "bindingKey",
    "type",
    "accessPath",
  ]) {
    const value: unknown = Reflect.get(entry, key);

    if (value !== undefined && value !== null && typeof value !== "string") {
      return false;
    }
  }

  for (const key of ["line", "column", "nodeId"]) {
    const value: unknown = Reflect.get(entry, key);

    if (value !== undefined && value !== null && !Number.isInteger(value)) {
      return false;
    }
  }

  for (const key of ["sink", "source", "loc", "start"]) {
    const value: unknown = Reflect.get(entry, key);

    if (value === undefined || value === null) {
      continue;
    }

    if (!isTraceRecord(value) || !hasValidSinkFields(value)) {
      return false;
    }
  }

  return true;
}

function hasValidSinkFields(entry: TraceRecord) {
  for (const key of ["name", "accessPath"]) {
    const value: unknown = Reflect.get(entry, key);

    if (value !== undefined && value !== null && typeof value !== "string") {
      return false;
    }
  }

  for (const key of ["line", "column", "nodeId"]) {
    const value: unknown = Reflect.get(entry, key);

    if (value !== undefined && value !== null && !Number.isInteger(value)) {
      return false;
    }
  }

  for (const key of ["loc", "start"]) {
    const value: unknown = Reflect.get(entry, key);

    if (value !== undefined && value !== null && !isTraceRecord(value)) {
      return false;
    }
  }

  return true;
}

function arrayField(
  record: TraceRecord,
  key: string,
  limitations: Set<string>
) {
  const value: unknown = Reflect.get(record, key);

  if (value == null) {
    return [];
  }

  if (Array.isArray(value)) {
    return value;
  }

  limitations.add("trace-malformed");

  return [];
}

function validatePreNormalizedTrace(value: NormalizedTrace | null | undefined) {
  if (value == null) {
    return normalizeTrace(null);
  }

  if (!isTraceRecord(value)) {
    const fallback = normalizeTrace(null);
    const limitationsList = [
      ...new Set([...fallback.limitations, "trace-malformed"]),
    ].sort();
    const provenance = provenanceOf({
      sourceHash: fallback.sourceHash,
      binding: fallback.bound ? "bound" : "unbound",
      complete: false,
      truncated: fallback.truncated,
      limitations: limitationsList,
    });
    const malformed: NormalizedTrace = {
      ...fallback,
      complete: false,
      state: provenance.state,
      provenance,
      limitations: limitationsList,
    };

    return malformed;
  }

  const input: TraceRecord = value;
  const limitations = new Set<string>();
  const rawSchemaVersion: unknown = Object.hasOwn(input, "schemaVersion")
    ? Reflect.get(input, "schemaVersion")
    : undefined;
  const schemaCheck = checkSchemaVersion("analysis.trace", rawSchemaVersion);
  if (!schemaCheck.ok) {
    limitations.add("trace-schema-version");
  }
  const rawLimitations: unknown = Reflect.get(input, "limitations");

  if (Array.isArray(rawLimitations)) {
    for (const entry of rawLimitations) {
      if (typeof entry === "string") {
        limitations.add(entry);
      } else {
        limitations.add("trace-malformed");
      }
    }
  } else {
    limitations.add("trace-malformed");
  }

  for (const key of ["calls", "values", "taint"]) {
    if (!Array.isArray(Reflect.get(input, key))) {
      limitations.add("trace-malformed");
    }
  }

  for (const key of ["bound", "complete", "truncated"]) {
    const field: unknown = Reflect.get(input, key);

    if (field !== undefined && typeof field !== "boolean") {
      limitations.add("trace-malformed");
    }
  }

  const rawSourceHash: unknown = Reflect.get(input, "sourceHash");

  if (
    rawSourceHash !== undefined &&
    rawSourceHash !== null &&
    typeof rawSourceHash !== "string"
  ) {
    limitations.add("trace-malformed");
  }

  if (Reflect.get(input, "truncated") === true) {
    limitations.add("trace-truncated");
  }

  const budget = { remaining: Number.POSITIVE_INFINITY };
  const calls = normalizeEntries(
    arrayField(input, "calls", limitations),
    parseCall,
    callKey,
    budget,
    limitations
  );
  const values = normalizeEntries(
    arrayField(input, "values", limitations),
    parseValue,
    valueKey,
    budget,
    limitations
  );
  const taint = normalizeEntries(
    arrayField(input, "taint", limitations),
    parseTaint,
    taintKey,
    budget,
    limitations
  );
  const truncated =
    Reflect.get(input, "truncated") === true || limitations.has("trace-budget");
  const sourceHash = stringField(input, "sourceHash");
  const nonEmptyHash =
    typeof sourceHash === "string" && sourceHash.length > 0 ? sourceHash : null;
  const provenance = recordField(input, "provenance");
  let provenanceBound = true;

  if (provenance) {
    const provenanceBinding = stringField(provenance, "binding");
    const rawProvenanceHash: unknown = Reflect.get(provenance, "sourceHash");
    const provenanceHash =
      typeof rawProvenanceHash === "string" && rawProvenanceHash.length > 0
        ? rawProvenanceHash
        : null;

    provenanceBound =
      provenanceBinding === "bound" &&
      provenanceHash !== null &&
      provenanceHash === nonEmptyHash;
  }

  if (!provenanceBound) {
    limitations.add("trace-unbound");
  }

  // 失败关闭：预归一化对象自报的 bound 只有在携带非空且一致的 sourceHash
  // 时才能成立；伪造 bound:true + sourceHash:null 一律视为未绑定。
  const bound =
    Reflect.get(input, "bound") === true &&
    nonEmptyHash !== null &&
    provenanceBound;
  const limitationsList = [...limitations].sort();
  const complete =
    Reflect.get(input, "complete") === true &&
    bound &&
    schemaCheck.ok &&
    !truncated &&
    !limitations.has("trace-malformed");
  const normalizedProvenance = provenanceOf({
    sourceHash: nonEmptyHash,
    binding: bound ? "bound" : "unbound",
    complete,
    truncated,
    limitations: limitationsList,
  });
  const result: NormalizedTrace = {
    schemaVersion: 1,
    engine: "cj-trace",
    sourceHash: nonEmptyHash,
    bound,
    calls: calls.entries,
    values: values.entries,
    taint: taint.entries,
    complete,
    truncated,
    state: normalizedProvenance.state,
    provenance: normalizedProvenance,
    limitations: limitationsList,
    stats: {
      calls: calls.entries.length,
      values: values.entries.length,
      taint: taint.entries.length,
      truncated,
    },
  };

  return result;
}

function recordField(record: TraceRecord | null | undefined, key: string) {
  if (!isTraceRecord(record)) {
    return null;
  }

  const value: unknown = Reflect.get(record, key);

  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  // SAFETY: the runtime guard above proves a non-array object; trace records
  // are schema-normalized before any field is consumed.
  return value as TraceRecord;
}

function stringField(record: TraceRecord | null | undefined, key: string) {
  if (!isTraceRecord(record)) {
    return null;
  }

  const value: unknown = Reflect.get(record, key);

  return typeof value === "string" ? value : null;
}

function staticCallLine(call: TraceStaticCall) {
  const start = recordField(call.loc, "start");

  return numberField(start, "line");
}

function staticCallColumn(call: TraceStaticCall) {
  const start = recordField(call.loc, "start");

  return numberField(start, "column");
}

function sinkName(sink: TraceRecord | null) {
  return stringField(sink, "name");
}

function sinkLine(sink: TraceRecord | null) {
  return numberField(sink, "line");
}

function staticSinkName(findingSink: TraceRecord | null) {
  return stringField(findingSink, "name");
}

function staticSinkLine(findingSink: TraceRecord | null) {
  const loc = recordField(findingSink, "loc");
  const start = recordField(loc, "start");

  return numberField(start, "line") ?? numberField(findingSink, "line");
}

function staticSinkColumn(findingSink: TraceRecord | null) {
  const loc = recordField(findingSink, "loc");
  const start = recordField(loc, "start");

  return numberField(start, "column") ?? numberField(findingSink, "column");
}

function staticSinkMatches(
  sink: TraceRecord | null,
  staticSink: TraceRecord | null
) {
  const runtimeName = sinkName(sink);
  const staticName = staticSinkName(staticSink);

  if (runtimeName != null && staticName === runtimeName) {
    return true;
  }

  const runtimeLine = sinkLine(sink);
  const line = staticSinkLine(staticSink);

  if (runtimeLine == null || line !== runtimeLine) {
    return false;
  }

  const runtimeColumn = numberField(sink, "column");
  const column = staticSinkColumn(staticSink);

  return !(runtimeColumn != null && column != null && runtimeColumn !== column);
}

function numberField(record: TraceRecord | null | undefined, key: string) {
  if (!isTraceRecord(record)) {
    return null;
  }

  const value: unknown = Reflect.get(record, key);

  return typeof value === "number" ? value : null;
}
