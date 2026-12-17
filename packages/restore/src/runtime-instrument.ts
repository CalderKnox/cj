/**
 * 运行时分析：内存副本插桩 + 封闭 QuickJS 执行，采集调用 / 分支 / 值 /
 * source-sink 污点；探针闭包化 fail-closed（fuzz 编排见 runtime-fuzz）。
 */
import { parse } from "@babel/parser";
import type { ParserPlugin } from "@babel/parser";
import traverseModule from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { sourceHash } from "@cj/analysis/dynamic.js";
import type { DynamicValue } from "@cj/core/shared/boundary-values.js";
import { positiveInteger } from "@cj/core/shared/budgets.js";
import { generate } from "@cj/core/utils/babel.js";
import { createSandbox } from "@cj/engine";
import type {
  EngineError,
  EngineSandbox,
} from "@cj/engine/runtime/contracts.js";
import type { RuntimeLimits } from "@cj/engine/runtime/limits.js";
import type { DecodedValue } from "@cj/engine/runtime/serialize.js";

const traverse = traverseModule;
const DEFAULT_MAX_EVENTS = 20_000;
const SOURCE_PATHS = new Set([
  "document.cookie",
  "document.referrer",
  "document.URL",
  "document.documentURI",
  "location.href",
  "location.search",
  "location.hash",
  "window.name",
  "localStorage.getItem",
  "sessionStorage.getItem",
]);
const SINK_PATHS = new Set([
  "document.write",
  "document.writeln",
  "Function",
  "setTimeout",
  "setInterval",
]);
const SINK_PROPERTIES = new Set(["innerHTML", "outerHTML", "src", "href"]);
/** 生成封闭运行时探针前导：状态与内建方法都捕获在闭包，全局只暴露只读探针。 */
function probeSource(alias: string, maxEvents: number) {
  return `const ${alias} = (function () {
  // globalThis.__cj_events = [] is installed below as a closed facade
  var g = (function () {}).constructor("return this")();
  var define = g.Object.defineProperty, descriptor = g.Object.getOwnPropertyDescriptor, freeze = g.Object.freeze;
  var isArray = g.Array.isArray, reflectApply = g.Reflect.apply, arrayPush = g.Array.prototype.push, arraySlice = g.Array.prototype.slice;
  var objectDefineProperty = g.Object.defineProperty, functionCall = g.Function.prototype.call;
  var events = [], maxEvents = ${maxEvents}, tampered = false, eventBudget = false, eventsUnreadable = false, guestSink = null, hasGuestSink = false;
  function note() { tampered = true; }
  function record(kind, id, name, value, line) {
    try {
      if (events.length >= maxEvents) return;
      var type = typeof value, scalar = type === "string" || type === "number" || type === "boolean" ? value : null;
      reflectApply(arrayPush, events, [{ kind: kind, id: id, name: typeof name === "string" ? name : null, value: scalar, type: type, line: typeof line === "number" ? line : null }]);
    } catch (error) { note(); }
  }
  var facade = new g.Proxy([], {
    get: function (target, prop) {
      if (prop === "length") return events.length;
      if (prop === "slice") return function (start, end) {
        var from = start == null || start < 0 ? 0 : start, to = end == null || end > events.length ? events.length : end, out = [];
        for (var i = from; i < to; i++) reflectApply(arrayPush, out, [events[i]]);
        return out;
      };
      if (prop === "push" || prop === "pop" || prop === "shift" || prop === "unshift" || prop === "splice" || prop === "sort" || prop === "reverse" || prop === "fill" || prop === "copyWithin") return function () { note(); return events.length; };
      return target[prop];
    },
    set: function (target, prop, value) { note(); if (prop === "length" && typeof value === "number" && value > maxEvents) eventBudget = true; return true; },
    defineProperty: function () { note(); return true; },
    deleteProperty: function () { note(); return true; },
    setPrototypeOf: function () { note(); return true; },
  });
  var api = freeze({
    g: g,
    probe: function (kind, id, name, value, line) { record(kind, id, name, value, line); },
    test: function (id, value, line) { record("branch", id, null, !!value, line); return value; },
    source: function (id, name, value, line) { record("source", id, name, value, line); return value; },
    sink: function (id, name, value, line) { record("sink", id, name, value, line); return value; },
    call: function (name) { record("call", "__cj_fuzz__", name, null, null); },
    count: function () { return events.length; },
    read: function (start, end) {
      var out = [], from = start < 0 ? 0 : start, to = end > events.length ? events.length : end;
      for (var i = from; i < to; i++) reflectApply(arrayPush, out, [events[i]]);
      return out;
    },
    status: function () {
      if (g.Array.prototype.push !== arrayPush || g.Array.prototype.slice !== arraySlice || g.Object.defineProperty !== objectDefineProperty || g.Function.prototype.call !== functionCall) note();
      var names = ["__cj_probe", "__cj_test", "__cj_source", "__cj_sink"]; for (var i = 0; i < names.length; i++) {
        var helper = descriptor(g, names[i]);
        if (!helper || helper.writable !== false || helper.configurable !== false || helper.enumerable !== false) note();
      }
      var eventsDesc = descriptor(g, "__cj_events");
      if (!eventsDesc || eventsDesc.configurable !== false || eventsDesc.enumerable !== false || typeof eventsDesc.get !== "function" || typeof eventsDesc.set !== "function") note();
      if (hasGuestSink) { if (!isArray(guestSink)) eventsUnreadable = true;
        else {
          var length = guestSink.length;
          if (typeof length !== "number" || length < 0 || length % 1 !== 0) eventsUnreadable = true;
          else if (length > maxEvents) eventBudget = true;
        }
      }
      return (tampered ? "1" : "0") + (eventBudget ? "1" : "0") + (eventsUnreadable ? "1" : "0");
    },
  });
  function deny() { note(); }
  define(g, "__cj_probe", { value: function () { deny(); }, writable: false, configurable: false, enumerable: false });
  define(g, "__cj_test", { value: function (id, value) { deny(); return value; }, writable: false, configurable: false, enumerable: false });
  define(g, "__cj_source", { value: function (id, name, value) { deny(); return value; }, writable: false, configurable: false, enumerable: false });
  define(g, "__cj_sink", { value: function (id, name, value) { deny(); return value; }, writable: false, configurable: false, enumerable: false });
  define(g, "__cj_events", { get: function () { return hasGuestSink ? guestSink : facade; }, set: function (value) { note(); hasGuestSink = true; guestSink = value; if (!isArray(value)) eventsUnreadable = true; }, configurable: false, enumerable: false });
  return api;
})();`;
}
/** 探针记录的标量值。 */
type ScalarEventValue = string | number | boolean | null;
/** 插桩后记录的一条运行时事件。 */
interface InstrumentEvent {
  kind: string;
  id: string;
  name: string | null;
  value: ScalarEventValue;
  type: string;
  line: number | null;
}
interface ProbeEntry {
  id: string;
  kind: string;
  line: number | null;
  column: number | null;
}
interface ProbeMeta {
  kind?: string;
  line?: number | null;
  column?: number | null;
}
type AddProbe = (meta?: ProbeMeta) => string | null;
interface InstrumentState {
  alias: string;
  nextId: number;
  probes: number;
  truncated: boolean;
  wrapped: WeakSet<t.Node>;
  functions: WeakSet<t.Node>;
  probeEntries: ProbeEntry[];
  dynamicScope: boolean;
  dynamicCode: Set<string>;
}
/** 扫描动态代码 / 动态作用域：这些位置无法插桩，或可能劫持探针别名。 */
function scanDynamicCode(ast: t.File) {
  const dynamicCode = new Set<string>();
  const names = new Set<string>();
  let dynamicScope = false;
  traverse(ast, {
    Identifier: (path) => {
      names.add(path.node.name);
    },
    WithStatement: () => {
      dynamicScope = true;
    },
    CallExpression: (path) => noteDynamicCall(path.node, dynamicCode),
    OptionalCallExpression: (path) => noteDynamicCall(path.node, dynamicCode),
    NewExpression: (path) => {
      if (calleeName(path.node.callee) === "Function")
        dynamicCode.add("function");
    },
  });
  return { dynamicCode, dynamicScope, names };
}
function noteDynamicCall(
  node: t.CallExpression | t.OptionalCallExpression,
  dynamicCode: Set<string>
) {
  const indirect = t.isSequenceExpression(node.callee)
    ? node.callee.expressions.at(-1)
    : null;
  const name = calleeName(node.callee) ?? calleeName(indirect);
  if (name === "eval") {
    dynamicCode.add("eval");
  } else if (name === "Function") {
    dynamicCode.add("function");
  } else if (
    (name === "setTimeout" || name === "setInterval") &&
    isStringTimerArgument(node.arguments[0])
  ) {
    dynamicCode.add("string-timer");
  }
}
function isStringTimerArgument(node: t.Node | null | undefined) {
  return Boolean(
    node &&
    (t.isStringLiteral(node) ||
      t.isTemplateLiteral(node) ||
      t.isBinaryExpression(node, { operator: "+" }))
  );
}
function uniqueAlias(code: string, names?: Set<string>) {
  let alias = "__cj_rt_0";
  let index = 0;
  while (code.includes(alias) || names?.has(alias))
    alias = `__cj_rt_${++index}`;
  return alias;
}
function instrumentLimitations(state: InstrumentState) {
  const limitations: string[] = [];
  const { dynamicCode } = state;
  if (state.truncated) limitations.push("runtime-trace-probe-budget");
  if (state.dynamicScope) limitations.push("runtime-trace-dynamic-scope");
  if (dynamicCode.has("eval")) {
    limitations.push("runtime-trace-eval-uninstrumented");
  }
  if (dynamicCode.has("function")) {
    limitations.push("runtime-trace-function-uninstrumented");
  }
  if (dynamicCode.has("string-timer")) {
    limitations.push("runtime-trace-string-timer-uninstrumented");
  }
  if (dynamicCode.size > 0) {
    limitations.push("runtime-trace-dynamic-code-uninstrumented");
  }
  return limitations;
}
interface CallTarget {
  name?: string;
  args?: DynamicValue[];
}
/** 插桩选项（只影响内存副本）。 */
export interface InstrumentProgramOptions {
  sourceType?: "script" | "module" | "unambiguous";
  parserPlugins?: readonly string[];
  maxProbes?: number;
}
/** 插桩执行选项。 */
export interface InstrumentRunOptions extends InstrumentProgramOptions {
  globals?: Record<string, DynamicValue>;
  seed?: number | string;
  limits?: Partial<RuntimeLimits>;
  profile?: string;
  call?: CallTarget | null;
  drain?: boolean;
  timerHorizon?: number;
  maxTimerCallbacks?: number;
}
/**
 * 在 AST 副本上插入探针，返回可执行源码与插桩元数据。
 *
 * @param {string} code
 * @param {{ sourceType?: string, parserPlugins?: string[], maxProbes?: number }} [options]
 * @returns {{ code: string, probes: number, truncated: boolean, limitations: string[] }}
 */
export function instrumentProgram(
  code: string,
  options: InstrumentProgramOptions = {}
) {
  const ast = parse(code, {
    sourceType: options.sourceType ?? "unambiguous",
    // SAFETY: parser plugin names are validated by Babel at the parser boundary.
    plugins: [...(options.parserPlugins ?? [])] as ParserPlugin[],
    allowReturnOutsideFunction: true,
  });
  const maxProbes = positiveInteger(options.maxProbes, DEFAULT_MAX_EVENTS);
  const scan = scanDynamicCode(ast);
  const alias = uniqueAlias(code, scan.names);
  const state: InstrumentState = {
    alias,
    nextId: 0,
    probes: 0,
    truncated: false,
    wrapped: new WeakSet(),
    functions: new WeakSet(),
    probeEntries: [],
    dynamicScope: scan.dynamicScope,
    dynamicCode: scan.dynamicCode,
  };
  const addProbe: AddProbe = (meta = {}) => {
    if (state.probes >= maxProbes) {
      state.truncated = true;
      return null;
    }
    state.probes++;
    const id = `p${state.nextId++}`;
    state.probeEntries.push({
      id,
      kind: meta.kind ?? "event",
      line: meta.line ?? null,
      column: meta.column ?? null,
    });
    return id;
  };
  if (!state.dynamicScope) {
    traverse(ast, {
      Function(path) {
        instrumentFunction(path, state, addProbe);
      },
      IfStatement(path) {
        wrapTest(path, "test", state, addProbe);
      },
      WhileStatement(path) {
        wrapTest(path, "test", state, addProbe);
      },
      DoWhileStatement(path) {
        wrapTest(path, "test", state, addProbe);
      },
      ForStatement(path) {
        if (path.node.test) {
          wrapTest(path, "test", state, addProbe);
        }
      },
      ConditionalExpression(path) {
        wrapTest(path, "test", state, addProbe);
      },
      SwitchStatement(path) {
        wrapTest(path, "discriminant", state, addProbe);
      },
      SwitchCase(path) {
        if (path.node.test) {
          wrapTest(path, "test", state, addProbe);
        }
      },
      CallExpression(path) {
        instrumentCall(path, state, addProbe);
      },
      OptionalCallExpression(path) {
        instrumentCall(path, state, addProbe);
      },
      NewExpression(path) {
        if (calleeName(path.node.callee) === "Function") {
          wrapSink(path, "Function", state, addProbe);
        }
      },
      MemberExpression(path) {
        instrumentSourceRead(path, state, addProbe);
      },
      OptionalMemberExpression(path) {
        instrumentSourceRead(path, state, addProbe);
      },
      AssignmentExpression(path) {
        instrumentSinkAssignment(path, state, addProbe);
      },
    });
  }
  const preamble = parse(probeSource(alias, DEFAULT_MAX_EVENTS), {
    sourceType: "script",
  });
  ast.program.body.unshift(...preamble.program.body);
  const limitations = instrumentLimitations(state);
  const trusted =
    !state.dynamicScope && state.dynamicCode.size === 0 && !state.truncated;
  return {
    code: generate(ast, { comments: true, compact: false }),
    probes: state.probes,
    probeMap: state.probeEntries,
    truncated: state.truncated,
    limitations,
    runtimeAlias: alias,
    trusted,
  };
}
/**
 * 在封闭 sandbox 中执行插桩源码，返回原始事件。
 *
 * @param {string} code
 * @param {{
 *   sourceType?: string,
 *   parserPlugins?: string[],
 *   maxProbes?: number,
 *   globals?: Record<string, unknown>,
 *   seed?: number | string,
 *   limits?: object,
 *   profile?: string,
 * }} [options]
 * @returns {Promise<object>}
 */
export async function runInstrumentedProgram(
  code: string,
  options: InstrumentRunOptions = {}
) {
  const instrumented = instrumentProgram(code, options);
  const sandbox = await createSandbox({
    runtime: "quickjs",
    profile: options.profile,
    seed: options.seed,
    limits: options.limits,
  });
  const limitations = new Set(instrumented.limitations);
  try {
    const setup = evaluateGlobals(sandbox, options.globals);
    const result =
      setup && (!setup.ok || setup.timedOut)
        ? setup
        : sandbox.evaluate(
            `${instrumented.code}${callSuffix(options.call, instrumented.runtimeAlias, true)}`
          );
    if (!result.ok || result.timedOut) {
      const failure = readEvents(
        sandbox,
        limitations,
        instrumented.runtimeAlias
      );
      limitations.add("runtime-trace-execution-failed");
      return {
        ok: false,
        events: failure.events,
        error: result.error ?? {
          name: "TraceError",
          message: "execution failed",
        },
        timedOut: result.timedOut === true,
        truncated: instrumented.truncated || failure.truncated,
        instrumented: instrumented.probes,
        probeMap: instrumented.probeMap,
        complete: false,
        limitations: [...limitations].sort(),
        sourceHash: sourceHash(code),
      };
    }
    let timerTruncated = false;
    if (options.drain !== false) {
      try {
        const drained = sandbox.drain(
          options.timerHorizon ?? 1_000,
          options.maxTimerCallbacks ?? 1_000
        );
        limitations.add("runtime-trace-timers-drained");
        if (drained.truncated || drained.pending > 0) {
          timerTruncated = true;
          limitations.add("runtime-trace-timers-truncated");
        }
      } catch {
        timerTruncated = true;
        limitations.add("runtime-trace-timer-failed");
      }
    }
    const read = readEvents(sandbox, limitations, instrumented.runtimeAlias);
    const truncated =
      instrumented.truncated ||
      read.truncated ||
      timerTruncated ||
      read.events.length >= DEFAULT_MAX_EVENTS;
    if (truncated) {
      limitations.add("runtime-trace-truncated");
    }
    return {
      ok: true,
      events: read.events,
      error: null,
      timedOut: false,
      truncated,
      instrumented: instrumented.probes,
      probeMap: instrumented.probeMap,
      complete: !truncated && instrumented.trusted === true,
      limitations: [...limitations].sort(),
      sourceHash: sourceHash(code),
    };
  } finally {
    await sandbox.dispose();
  }
}
function evaluateGlobals(
  sandbox: EngineSandbox,
  globals: Record<string, DynamicValue> | undefined
) {
  const prelude = globalsPrelude(globals);
  return prelude.length === 0 ? null : sandbox.evaluate(prelude);
}
/** 通过私有别名读取闭包内事件与信任状态，按 900 条分块避免序列化截断。 */
function readEvents(
  sandbox: EngineSandbox,
  limitations: Set<string>,
  alias: string
) {
  try {
    const statusResult = sandbox.evaluate(`${alias}.status()`);
    const statusText =
      statusResult.ok === true && typeof statusResult.value === "string"
        ? statusResult.value
        : "";
    if (!/^[01]{3}$/.test(statusText)) {
      limitations.add("runtime-trace-events-unreadable");
      return { events: [], truncated: true };
    }
    const tampered = statusText[0] === "1";
    const eventBudget = statusText[1] === "1";
    const eventsUnreadable = statusText[2] === "1";
    if (tampered) limitations.add("runtime-trace-tampered");
    if (eventBudget) limitations.add("runtime-trace-event-budget");
    if (eventsUnreadable) {
      limitations.add("runtime-trace-events-unreadable");
    }
    const lengthResult = sandbox.evaluate(`${alias}.count()`);
    const total = Number(lengthResult.value);
    if (lengthResult.ok !== true || !Number.isInteger(total) || total < 0) {
      limitations.add("runtime-trace-events-unreadable");
      return { events: [], truncated: true };
    }
    const overBudget = total > DEFAULT_MAX_EVENTS;
    let truncated =
      lengthResult.truncated === true ||
      tampered ||
      eventBudget ||
      eventsUnreadable ||
      overBudget;
    if (overBudget) limitations.add("runtime-trace-event-budget");
    if (total === 0) {
      return { events: [], truncated };
    }
    const events: DecodedValue[] = [];
    const chunkSize = 900;
    for (
      let start = 0;
      start < Math.min(total, DEFAULT_MAX_EVENTS);
      start += chunkSize
    ) {
      const chunk = sandbox.evaluate(
        `${alias}.read(${start}, ${start + chunkSize})`
      );
      if (chunk.truncated === true) {
        truncated = true;
        limitations.add("runtime-trace-serializer-truncated");
        break;
      }
      if (!Array.isArray(chunk.value)) {
        truncated = true;
        limitations.add("runtime-trace-events-unreadable");
        break;
      }
      events.push(...chunk.value);
    }
    const normalized = events
      .map(normalizeEvent)
      .filter((event): event is InstrumentEvent => event !== null);
    return { events: normalized, truncated };
  } catch {
    limitations.add("runtime-trace-events-unreadable");
    return { events: [], truncated: true };
  }
}
/** 在入口函数上执行 fuzz 的具体实参。 */
function callSuffix(
  call: CallTarget | null | undefined,
  alias?: string,
  instrumented = false
) {
  if (
    !call ||
    typeof call.name !== "string" ||
    call.name.length === 0 ||
    !alias
  ) {
    return "";
  }
  const name = JSON.stringify(call.name);
  const args = (Array.isArray(call.args) ? call.args : [])
    .map((entry) => jsLiteral(entry))
    .join(", ");
  if (instrumented) {
    return `\n;if (typeof ${alias}.g[${name}] === "function") { ${alias}.call(${name}); ${alias}.g[${name}](${args}); }`;
  }
  return `\n;if (typeof ${alias}[${name}] === "function") { ${alias}[${name}](${args}); }`;
}
/**
 * 采集运行时 trace：调用 / 分支 / 值 / source-sink 污点。
 *
 * @param {string} code
 * @param {object} [options]
 * @returns {Promise<object>}
 */
export async function collectRuntimeTrace(
  code: string,
  options: InstrumentRunOptions = {}
) {
  const run = await runInstrumentedProgram(code, options);
  const calls: {
    name: string;
    line: number | null;
    nodeId: null;
  }[] = [];
  const branches: { line: number | null; taken: boolean }[] = [];
  const values: {
    name: string | null;
    type: string;
    line: number | null;
  }[] = [];
  const taint: {
    source: {
      name: string | null;
      line: number | null;
      value: string | number;
    };
    sink: {
      name: string | null;
      line: number | null;
      value: ScalarEventValue;
    };
    matchedBy: "value-flow";
  }[] = [];
  for (const event of run.events) {
    if (event.kind === "call" || event.kind === "enter") {
      calls.push({
        name: event.name ?? "<anonymous>",
        line: event.line,
        nodeId: null,
      });
    } else if (event.kind === "branch") {
      branches.push({ line: event.line, taken: event.value === true });
    } else if (event.kind === "value") {
      values.push({
        name: event.name,
        type: event.type,
        line: event.line,
      });
    }
  }
  const taintSeen = new Set<string>();
  for (const [sourceIndex, source] of run.events.entries()) {
    if (source.kind !== "source") {
      continue;
    }
    if (typeof source.value !== "string" && typeof source.value !== "number") {
      continue;
    }
    // 只接受“source 先于 sink”的值流；避免执行顺序之外的同值误报。
    for (
      let sinkIndex = sourceIndex + 1;
      sinkIndex < run.events.length;
      sinkIndex++
    ) {
      const sink = run.events[sinkIndex];
      if (
        !sink ||
        sink.kind !== "sink" ||
        !matchesTaint(source.value, sink.value)
      ) {
        continue;
      }
      const key = `${source.name}|${source.line}|${sink.name}|${sink.line}`;
      if (taintSeen.has(key)) {
        continue;
      }
      taintSeen.add(key);
      taint.push({
        source: { name: source.name, line: source.line, value: source.value },
        sink: {
          name: sink.name,
          line: sink.line,
          value: sink.value,
        },
        matchedBy: "value-flow",
      });
    }
  }
  return {
    schemaVersion: 1,
    engine: "cj-runtime-trace",
    sourceHash: run.sourceHash,
    complete: run.complete,
    calls,
    branches,
    values,
    taint,
    eventCount: run.events.length,
    truncated: run.truncated,
    limitations: [
      ...run.limitations,
      "runtime-trace-instrumented",
      "runtime-taint-value-flow",
      ...(taint.length === 0 ? ["runtime-taint-not-observed"] : []),
    ],
  };
}
/**
 * 用未插桩执行作为 control run，区分“程序异常”和“插桩导致的失败”。
 *
 * @param {string} code
 * @param {object} run
 * @param {object} options
 * @returns {Promise<"program" | "instrumentation" | "timeout" | null>}
 */
export async function classifyFailure(
  code: string,
  run: { ok: boolean; error: EngineError | null; timedOut: boolean },
  options: InstrumentRunOptions
) {
  if (run.ok) {
    return null;
  }
  if (run.timedOut) {
    return "timeout";
  }
  const control = await runUninstrumentedProgram(code, options);
  if (control.ok) {
    return "instrumentation";
  }
  return sameError(control.error, run.error) ? "program" : "instrumentation";
}
async function runUninstrumentedProgram(
  code: string,
  options: InstrumentRunOptions = {}
) {
  const outcome = await runUninstrumentedOutcome(code, options);
  return {
    ok: outcome.ok,
    error: outcome.error,
    timedOut: outcome.timedOut,
  };
}
/** 执行未插桩源码并保留完整可观测面（返回值、错误、日志、截断标志）。 */
export async function runUninstrumentedOutcome(
  code: string,
  options: InstrumentRunOptions = {}
) {
  const sandbox = await createSandbox({
    runtime: "quickjs",
    profile: options.profile,
    seed: options.seed,
    limits: options.limits,
  });
  try {
    const setup = evaluateGlobals(sandbox, options.globals);
    if (setup && (!setup.ok || setup.timedOut)) {
      return uninstrumentedOutcome(setup);
    }
    let result: ReturnType<EngineSandbox["evaluate"]>;
    if (options.call) {
      const alias = uniqueAlias(
        `${code}\n${Object.keys(options.globals ?? {}).join("\n")}`
      );
      const captured = sandbox.evaluate(
        `const ${alias} = (function () {}).constructor("return this")();`
      );
      result = captured.ok
        ? sandbox.evaluate(`${code}${callSuffix(options.call, alias, false)}`)
        : captured;
    } else {
      result = sandbox.evaluate(code);
    }
    return uninstrumentedOutcome(result);
  } finally {
    await sandbox.dispose();
  }
}
function uninstrumentedOutcome(result: ReturnType<EngineSandbox["evaluate"]>) {
  return {
    ok: result.ok === true && result.timedOut !== true,
    error: result.error ?? null,
    asyncError: result.asyncError ?? null,
    timedOut: result.timedOut === true,
    truncated: result.truncated === true,
    asyncOnlyTruncated: result.asyncOnlyTruncated === true,
    value: result.value,
    logs: Array.isArray(result.logs) ? result.logs : [],
    droppedLogs: result.droppedLogs ?? 0,
    sourceHash: result.sourceHash ?? null,
  };
}
function sameError(left: EngineError | null, right: EngineError | null) {
  if (!left || !right) {
    return left === right;
  }
  return (
    left.name === right.name &&
    left.message === right.message &&
    (left.code ?? null) === (right.code ?? null)
  );
}
function instrumentFunction(
  path: NodePath<t.Function>,
  state: InstrumentState,
  addProbe: AddProbe
) {
  if (state.functions.has(path.node)) {
    return;
  }
  state.functions.add(path.node);
  const id = addProbe({
    kind: "enter",
    line: lineOf(path),
    column: path.node.loc?.start?.column ?? null,
  });
  if (!id) {
    return;
  }
  const name = functionName(path.node);
  const line = path.node.loc?.start?.line ?? null;
  const bodyPath = path.get("body");
  const entry = probeStatement("enter", id, name, null, line, state.alias);
  const paramProbes: t.ExpressionStatement[] = [];
  for (const parameter of path.node.params) {
    if (!t.isIdentifier(parameter)) {
      continue;
    }
    paramProbes.push(
      t.expressionStatement(
        probeCall("value", id, parameter.name, parameter, line, state.alias)
      )
    );
  }
  if (bodyPath.isBlockStatement()) {
    bodyPath.node.body.unshift(entry, ...paramProbes);
    return;
  }
  bodyPath.replaceWith(
    t.blockStatement([entry, ...paramProbes, t.returnStatement(bodyPath.node)])
  );
}
function functionName(node: t.Function) {
  if (
    (t.isFunctionDeclaration(node) || t.isFunctionExpression(node)) &&
    node.id
  ) {
    return node.id.name;
  }
  if (
    (t.isObjectMethod(node) || t.isClassMethod(node)) &&
    t.isIdentifier(node.key)
  ) {
    return node.key.name;
  }
  return "<anonymous>";
}
function wrapTest(
  path: NodePath,
  key: string,
  state: InstrumentState,
  addProbe: AddProbe
) {
  const testPath = path.get(key);
  if (
    Array.isArray(testPath) ||
    !testPath?.node ||
    state.wrapped.has(testPath.node)
  ) {
    return;
  }
  const id = addProbe({
    kind: "branch",
    line: lineOf(path),
    column: path.node.loc?.start?.column ?? null,
  });
  if (!id) {
    return;
  }
  const original = testPath.node;
  if (!t.isExpression(original)) {
    return;
  }
  state.wrapped.add(original);
  testPath.replaceWith(testCall(id, original, lineOf(path), state.alias));
}
function instrumentCall(
  path: NodePath<t.CallExpression | t.OptionalCallExpression>,
  state: InstrumentState,
  addProbe: AddProbe
) {
  if (state.wrapped.has(path.node) || isProbeCall(path.node, state.alias)) {
    return;
  }
  const name = calleeName(path.node.callee);
  const pathName = calleePath(path.node.callee);
  if (!name || name === "eval") {
    return;
  }
  // 方法式 source（localStorage.getItem 等）必须记录**返回值**，不能把
  // callee 成员表达式包成 sequence，否则会丢失 receiver 并破坏调用。
  if (pathName && SOURCE_PATHS.has(pathName) && name === "getItem") {
    if (isOptionalChainContinuation(path)) {
      return;
    }
    wrapSourceCall(path, pathName, state, addProbe);
    return;
  }
  const sink =
    SINK_PATHS.has(name) || (pathName != null && SINK_PATHS.has(pathName));
  if (sink) {
    wrapSink(path, name, state, addProbe);
    return;
  }
  if (isOptionalChainContinuation(path)) {
    return;
  }
  const id = addProbe({
    kind: "call",
    line: lineOf(path),
    column: path.node.loc?.start?.column ?? null,
  });
  if (!id) {
    return;
  }
  const original = path.node;
  state.wrapped.add(original);
  path.replaceWith(
    t.sequenceExpression([
      probeCall("call", id, name, null, lineOf(path), state.alias),
      original,
    ])
  );
}
function wrapSink(
  path: NodePath<t.CallExpression | t.NewExpression | t.OptionalCallExpression>,
  name: string,
  state: InstrumentState,
  addProbe: AddProbe
) {
  const id = addProbe({
    kind: "sink",
    line: lineOf(path),
    column: path.node.loc?.start?.column ?? null,
  });
  if (!id) {
    return;
  }
  state.wrapped.add(path.node);
  if (path.isCallExpression() || path.isOptionalCallExpression()) {
    const [first] = path.node.arguments;
    if (first && t.isExpression(first)) {
      path.node.arguments[0] = sinkValueCall(
        id,
        name,
        first,
        lineOf(path),
        state.alias
      );
    }
    return;
  }
  path.node.arguments = path.node.arguments.map((argument) =>
    t.isExpression(argument)
      ? sinkValueCall(id, name, argument, lineOf(path), state.alias)
      : argument
  );
}
function instrumentSourceRead(
  path: NodePath<t.MemberExpression | t.OptionalMemberExpression>,
  state: InstrumentState,
  addProbe: AddProbe
) {
  if (
    state.wrapped.has(path.node) ||
    !isReadPosition(path) ||
    isOptionalChainContinuation(path)
  ) {
    return;
  }
  const name = calleePath(path.node);
  if (!name || !SOURCE_PATHS.has(name)) {
    return;
  }
  const id = addProbe({
    kind: "source",
    line: lineOf(path),
    column: path.node.loc?.start?.column ?? null,
  });
  if (!id) {
    return;
  }
  const original = path.node;
  state.wrapped.add(original);
  // 单次求值：helper 的参数就是源表达式，返回值即源值；不再使用
  // `(probe(expr), expr)`，避免 getter / 成员读取被执行两次。
  path.replaceWith(sourceCall(id, name, original, lineOf(path), state.alias));
  path.skip();
}
function wrapSourceCall(
  path: NodePath<t.CallExpression | t.OptionalCallExpression>,
  name: string,
  state: InstrumentState,
  addProbe: AddProbe
) {
  const id = addProbe({
    kind: "source",
    line: lineOf(path),
    column: path.node.loc?.start?.column ?? null,
  });
  if (!id) {
    return;
  }
  const original = path.node;
  state.wrapped.add(original);
  state.wrapped.add(path.node.callee);
  path.replaceWith(sourceCall(id, name, original, lineOf(path), state.alias));
}
function instrumentSinkAssignment(
  path: NodePath<t.AssignmentExpression>,
  state: InstrumentState,
  addProbe: AddProbe
) {
  const left = path.node.left;
  if (!t.isMemberExpression(left)) {
    return;
  }
  const key = staticSinkPropertyKey(left);
  if (key == null || !SINK_PROPERTIES.has(key)) {
    return;
  }
  const rightPath = path.get("right");
  if (!rightPath?.node) {
    return;
  }
  const id = addProbe({
    kind: "sink",
    line: lineOf(path),
    column: path.node.loc?.start?.column ?? null,
  });
  if (!id) {
    return;
  }
  rightPath.replaceWith(
    sinkValueCall(id, key, rightPath.node, lineOf(path), state.alias)
  );
}
/** 静态可见的 sink 成员键：非计算标识符与计算属性中的静态字符串字面量。 */
function staticSinkPropertyKey(member: t.MemberExpression) {
  if (!member.computed) {
    return t.isIdentifier(member.property) ? member.property.name : null;
  }
  if (t.isStringLiteral(member.property)) {
    return member.property.value;
  }
  if (
    t.isTemplateLiteral(member.property) &&
    member.property.expressions.length === 0
  ) {
    return member.property.quasis[0]?.value.cooked ?? null;
  }
  return null;
}
function isProbeCall(
  node: t.CallExpression | t.OptionalCallExpression,
  alias: string
) {
  const path = calleePath(node.callee);
  return Boolean(
    path &&
    (path.startsWith("globalThis.__cj_") || path.startsWith(`${alias}.`))
  );
}
function calleeName(node: t.Node | null | undefined) {
  if (node?.type === "Identifier") {
    return node.name;
  }
  if (
    (node?.type === "MemberExpression" ||
      node?.type === "OptionalMemberExpression") &&
    !node.computed
  ) {
    return t.isIdentifier(node.property) ? node.property.name : null;
  }
  return null;
}
/**
 * @param {object | null} node
 * @returns {string | null}
 */
const calleePath: (node: t.Node | null | undefined) => string | null = (
  node
) => {
  if (!node) {
    return null;
  }
  if (node.type === "Identifier") {
    return node.name;
  }
  if (node.type === "ThisExpression") {
    return "this";
  }
  if (
    (node.type !== "MemberExpression" &&
      node.type !== "OptionalMemberExpression") ||
    node.computed
  ) {
    return null;
  }
  const base = calleePath(node.object);
  const property = t.isIdentifier(node.property) ? node.property.name : null;
  return base && property ? `${base}.${property}` : null;
};
/** 可选链中间的链接不能被普通包装替换，否则会改变短路范围。 */
function isOptionalChainContinuation(path: NodePath) {
  if (
    path.node.type !== "OptionalCallExpression" &&
    path.node.type !== "OptionalMemberExpression"
  ) {
    return false;
  }
  const parent = path.parentPath;
  if (!parent) {
    return false;
  }
  if (
    (parent.isMemberExpression() || parent.isOptionalMemberExpression()) &&
    parent.node.object === path.node
  ) {
    return true;
  }
  return Boolean(
    (parent.isCallExpression() || parent.isOptionalCallExpression()) &&
    parent.node.callee === path.node
  );
}
function isReadPosition(
  path: NodePath<t.MemberExpression | t.OptionalMemberExpression>
) {
  const parent = path.parentPath;
  if (!parent) {
    return true;
  }
  if (
    (parent.isCallExpression() || parent.isOptionalCallExpression()) &&
    parent.node.callee === path.node
  ) {
    return false;
  }
  const wraps = (ancestor: NodePath, current: NodePath) =>
    (ancestor.isObjectProperty() &&
      ancestor.node.value === current.node &&
      ancestor.parentPath?.isObjectPattern() === true) ||
    (ancestor.isAssignmentPattern() && ancestor.node.left === current.node) ||
    (ancestor.isRestElement() && ancestor.node.argument === current.node) ||
    ancestor.isArrayPattern() ||
    (ancestor.isObjectPattern() &&
      ancestor.node.properties.some((entry) => entry === current.node));
  let current: NodePath = path;
  let ancestor: NodePath | null = parent;
  while (ancestor && wraps(ancestor, current)) {
    current = ancestor;
    ancestor = ancestor.parentPath;
  }
  if (!ancestor) {
    return true;
  }
  const target = (node: t.Node | null | undefined) =>
    node !== null && node !== undefined && node === current.node;
  return !(
    (ancestor.isAssignmentExpression() && target(ancestor.node.left)) ||
    (ancestor.isUpdateExpression() && target(ancestor.node.argument)) ||
    ((ancestor.isForInStatement() || ancestor.isForOfStatement()) &&
      target(ancestor.node.left)) ||
    (ancestor.isUnaryExpression({ operator: "delete" }) &&
      target(ancestor.node.argument))
  );
}
function matchesTaint(
  source: InstrumentEvent["value"],
  sink: InstrumentEvent["value"]
) {
  if (source == null || sink == null) {
    return false;
  }
  if (typeof source === "string" && typeof sink === "string") {
    return source.length > 0 && sink.includes(source);
  }
  // 非字符串只接受同值：避免数值 1 命中字符串 "10" 这类前缀误报。
  return Object.is(source, sink);
}
function testCall(
  id: string,
  value: t.Expression,
  line: number | null,
  alias: string
) {
  return helperCall(alias, "test", [t.stringLiteral(id), value, lineArg(line)]);
}
function sourceCall(
  id: string,
  name: string,
  value: t.Expression,
  line: number | null,
  alias: string
) {
  return helperCall(alias, "source", [
    t.stringLiteral(id),
    t.stringLiteral(name),
    value,
    lineArg(line),
  ]);
}
function sinkValueCall(
  id: string,
  name: string,
  value: t.Expression,
  line: number | null,
  alias: string
) {
  return helperCall(alias, "sink", [
    t.stringLiteral(id),
    t.stringLiteral(name),
    value,
    lineArg(line),
  ]);
}
function helperCall(alias: string, helper: string, args: t.Expression[]) {
  return t.callExpression(
    t.memberExpression(t.identifier(alias), t.identifier(helper)),
    args
  );
}
function lineArg(line: number | null) {
  return line == null ? t.nullLiteral() : t.numericLiteral(line);
}
function probeCall(
  kind: string,
  id: string,
  name: string | null,
  value: t.Expression | null,
  line: number | null,
  alias: string
) {
  return helperCall(alias, "probe", [
    t.stringLiteral(kind),
    t.stringLiteral(id),
    name == null ? t.nullLiteral() : t.stringLiteral(name),
    value ?? t.nullLiteral(),
    line == null ? t.nullLiteral() : t.numericLiteral(line),
  ]);
}
function probeStatement(
  kind: string,
  id: string,
  name: string | null,
  value: t.Expression | null,
  line: number | null,
  alias: string
) {
  return t.expressionStatement(probeCall(kind, id, name, value, line, alias));
}
function lineOf(path: NodePath) {
  return path.node?.loc?.start?.line ?? null;
}
function normalizeEvent(value: DecodedValue | null | undefined) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const kind = Reflect.get(value, "kind");
  if (kind == null) return null;
  const name = Reflect.get(value, "name");
  const scalar = Reflect.get(value, "value");
  const line = Reflect.get(value, "line");
  const scalarType = typeof scalar;
  return {
    kind: String(kind),
    id: String(Reflect.get(value, "id") ?? ""),
    name: name == null ? null : String(name),
    value:
      scalarType === "string" ||
      scalarType === "number" ||
      scalarType === "boolean"
        ? scalar
        : null,
    type: String(Reflect.get(value, "type") ?? "unknown"),
    line: Number.isInteger(line) ? Number(line) : null,
  };
}
function globalsPrelude(globals: Record<string, DynamicValue> | undefined) {
  if (!globals || typeof globals !== "object") {
    return "";
  }
  return Object.keys(globals)
    .sort()
    .map(
      (name) =>
        `globalThis[${JSON.stringify(name)}] = ${jsLiteral(globals[name])};`
    )
    .join("\n");
}
/** 编码 QuickJS 字面量：保留 undefined / NaN / ±Infinity / -0 / bigint，避免 JSON.stringify 改写输入。 */
type JsLiteral = (value: DynamicValue, active?: Set<object>) => string;
const jsLiteral: JsLiteral = (value, active = new Set<object>()) => {
  if (value === undefined) return "(void 0)";
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return String(value);
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "(0 / 0)";
    if (value === Infinity) return "(1 / 0)";
    if (value === -Infinity) return "(-1 / 0)";
    return Object.is(value, -0) ? "(-0)" : String(value);
  }
  if (typeof value === "bigint") return `${value.toString()}n`;
  if (typeof value === "symbol")
    return `Symbol.for(${JSON.stringify(value.description ?? "")})`;
  if (typeof value !== "object" || active.has(value)) return "(void 0)";
  active.add(value);
  const text = Array.isArray(value)
    ? `[${Array.from({ length: value.length }, (_, index) =>
        index in value ? jsLiteral(value[index], active) : "(void 0)"
      ).join(", ")}]`
    : `{ ${Object.keys(value)
        .sort()
        .map(
          (key) =>
            `[${JSON.stringify(key)}]: ${jsLiteral(Reflect.get(value, key), active)}`
        )
        .join(", ")} }`;
  active.delete(value);
  return text;
};
