/**
 * 运行时动态分析：对**内存中的源码副本**做探针插桩，在封闭 QuickJS 沙箱里
 * 真实执行，采集函数调用、分支、参数值、source / sink 与动态污点。
 * 有界 fuzz / 未插桩差分编排位于 `runtime-fuzz.js`。
 *
 * 边界：
 * - 插桩只发生在内存副本；磁盘上的输入与输出永远不被修改；
 * - 执行使用 `src/engine` 的封闭 sandbox（无宿主 IO / 网络 / 进程）；
 * - 动态污点是**值流匹配**：source 与 sink 的值相同或 sink 包含 source
 *   字符串时记为命中；不声称跨变换的完备传播（见 limitations）；
 * - 预算是事件数 / 用例数；超限 fail-closed。
 *
 * 依赖方向：restore → insights（取 sourceHash / fuzz 计划）；insights 不依赖
 * 本模块。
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

const PROBE_SOURCE = `
globalThis.__cj_events = [];
globalThis.__cj_probe = function (kind, id, name, value, line) {
  try {
    if (globalThis.__cj_events.length >= ${DEFAULT_MAX_EVENTS}) return;
    var scalar = null;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      scalar = value;
    }
    globalThis.__cj_events.push({
      kind: kind,
      id: id,
      name: name == null ? null : String(name),
      value: scalar,
      type: typeof value,
      line: line == null ? null : Number(line),
    });
  } catch (error) {}
};
globalThis.__cj_test = function (id, value, line) {
  globalThis.__cj_probe("branch", id, null, !!value, line);
  return value;
};
globalThis.__cj_source = function (id, name, value, line) {
  globalThis.__cj_probe("source", id, name, value, line);
  return value;
};
globalThis.__cj_sink = function (id, name, value, line) {
  globalThis.__cj_probe("sink", id, name, value, line);
  return value;
};
`;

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
  nextId: number;
  probes: number;
  truncated: boolean;
  wrapped: WeakSet<t.Node>;
  functions: WeakSet<t.Node>;
  probeEntries: ProbeEntry[];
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
  const state: InstrumentState = {
    nextId: 0,
    probes: 0,
    truncated: false,
    wrapped: new WeakSet(),
    functions: new WeakSet(),
    probeEntries: [],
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
      instrumentSinkAssignment(path, addProbe);
    },
  });

  const preamble = parse(PROBE_SOURCE, { sourceType: "script" });
  ast.program.body.unshift(...preamble.program.body);

  return {
    code: generate(ast, { comments: true, compact: false }),
    probes: state.probes,
    probeMap: state.probeEntries,
    truncated: state.truncated,
    limitations: state.truncated ? ["runtime-trace-probe-budget"] : [],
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
    const prelude = globalsPrelude(options.globals);
    const result = sandbox.evaluate(
      `${prelude}\n${instrumented.code}${callSuffix(options.call)}`
    );

    if (!result.ok || result.timedOut) {
      const failure = readEvents(sandbox, limitations);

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

    const read = readEvents(sandbox, limitations);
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
      complete: !truncated,
      limitations: [...limitations].sort(),
      sourceHash: sourceHash(code),
    };
  } finally {
    await sandbox.dispose();
  }
}

/** 读取 `__cj_events`，按 900 条分块，避免触发引擎 1,000 条序列化截断。 */
function readEvents(sandbox: EngineSandbox, limitations: Set<string>) {
  try {
    const lengthResult = sandbox.evaluate("globalThis.__cj_events.length");
    const total = Number(lengthResult.value);
    if (lengthResult.ok !== true || !Number.isInteger(total) || total < 0) {
      limitations.add("runtime-trace-events-unreadable");
      return { events: [], truncated: true };
    }
    if (total === 0) {
      return { events: [], truncated: lengthResult.truncated === true };
    }
    const overBudget = total > DEFAULT_MAX_EVENTS;
    let truncated = lengthResult.truncated === true || overBudget;
    if (overBudget) limitations.add("runtime-trace-event-budget");
    const events: DecodedValue[] = [];
    const chunkSize = 900;
    // 只读取预算内的前缀：guest 可改写 __cj_events.length，不能放大宿主循环。
    for (
      let start = 0;
      start < Math.min(total, DEFAULT_MAX_EVENTS);
      start += chunkSize
    ) {
      const chunk = sandbox.evaluate(
        `globalThis.__cj_events.slice(${start}, ${start + chunkSize})`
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
function callSuffix(call: CallTarget | null | undefined) {
  if (!call || typeof call.name !== "string" || call.name.length === 0) {
    return "";
  }

  const name = JSON.stringify(call.name);
  const args = (Array.isArray(call.args) ? call.args : [])
    .map((entry) => jsLiteral(entry))
    .join(", ");

  // `__cj_probe` 只存在于插桩副本；control run 用 typeof 守卫跳过标记。
  return `\n;if (typeof globalThis[${name}] === "function") { if (typeof globalThis.__cj_probe === "function") { globalThis.__cj_probe("call", "__cj_fuzz__", ${name}, null, null); } globalThis[${name}](${args}); }`;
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

/**
 * 执行未插桩源码并保留完整可观测面（返回值、错误、日志、截断标志）。
 *
 * @param {string} code
 * @param {object} options
 * @returns {Promise<object>}
 */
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
    const result = sandbox.evaluate(
      `${globalsPrelude(options.globals)}\n${code}${callSuffix(options.call)}`
    );

    return {
      ok: result.ok === true && result.timedOut !== true,
      error: result.error ?? null,
      asyncError: result.asyncError ?? null,
      timedOut: result.timedOut === true,
      truncated: result.truncated === true,
      value: result.value,
      logs: Array.isArray(result.logs) ? result.logs : [],
      droppedLogs: result.droppedLogs ?? 0,
      sourceHash: result.sourceHash ?? null,
    };
  } finally {
    await sandbox.dispose();
  }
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
  const entry = probeStatement("enter", id, name, null, line);
  const paramProbes: t.ExpressionStatement[] = [];

  for (const parameter of path.node.params) {
    if (!t.isIdentifier(parameter)) {
      continue;
    }

    paramProbes.push(
      t.expressionStatement(
        probeCall("value", id, parameter.name, parameter, line)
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
  testPath.replaceWith(testCall(id, original, lineOf(path)));
}

function instrumentCall(
  path: NodePath<t.CallExpression | t.OptionalCallExpression>,
  state: InstrumentState,
  addProbe: AddProbe
) {
  if (state.wrapped.has(path.node) || isProbeCall(path.node)) {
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
      probeCall("call", id, name, null, lineOf(path)),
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
      path.node.arguments[0] = sinkValueCall(id, name, first, lineOf(path));
    }

    return;
  }

  path.node.arguments = path.node.arguments.map((argument) =>
    t.isExpression(argument)
      ? sinkValueCall(id, name, argument, lineOf(path))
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
  path.replaceWith(sourceCall(id, name, original, lineOf(path)));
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
  path.replaceWith(sourceCall(id, name, original, lineOf(path)));
}

function instrumentSinkAssignment(
  path: NodePath<t.AssignmentExpression>,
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

  rightPath.replaceWith(sinkValueCall(id, key, rightPath.node, lineOf(path)));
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

function isProbeCall(node: t.CallExpression | t.OptionalCallExpression) {
  const path = calleePath(node.callee);

  return Boolean(path && path.startsWith("globalThis.__cj_"));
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

  let current: NodePath = path;
  let ancestor: NodePath | null = parent;

  while (ancestor) {
    if (
      ancestor.isObjectProperty() &&
      ancestor.node.value === current.node &&
      ancestor.parentPath?.isObjectPattern()
    ) {
      current = ancestor;
      ancestor = ancestor.parentPath;
    } else if (
      ancestor.isAssignmentPattern() &&
      ancestor.node.left === current.node
    ) {
      current = ancestor;
      ancestor = ancestor.parentPath;
    } else if (
      ancestor.isRestElement() &&
      ancestor.node.argument === current.node
    ) {
      current = ancestor;
      ancestor = ancestor.parentPath;
    } else if (
      ancestor.isArrayPattern() ||
      (ancestor.isObjectPattern() &&
        ancestor.node.properties.some((entry) => entry === current.node))
    ) {
      current = ancestor;
      ancestor = ancestor.parentPath;
    } else {
      break;
    }
  }

  if (
    ancestor?.isAssignmentExpression() &&
    ancestor.node.left === current.node
  ) {
    return false;
  }

  if (
    ancestor?.isUpdateExpression() &&
    ancestor.node.argument === current.node
  ) {
    return false;
  }

  if (
    (ancestor?.isForInStatement() || ancestor?.isForOfStatement()) &&
    ancestor.node.left === current.node
  ) {
    return false;
  }

  return !(
    ancestor?.isUnaryExpression({ operator: "delete" }) &&
    ancestor.node.argument === current.node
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

function testCall(id: string, value: t.Expression, line: number | null) {
  return helperCall("__cj_test", [t.stringLiteral(id), value, lineArg(line)]);
}

function sourceCall(
  id: string,
  name: string,
  value: t.Expression,
  line: number | null
) {
  return helperCall("__cj_source", [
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
  line: number | null
) {
  return helperCall("__cj_sink", [
    t.stringLiteral(id),
    t.stringLiteral(name),
    value,
    lineArg(line),
  ]);
}

function helperCall(helper: string, args: t.Expression[]) {
  return t.callExpression(
    t.memberExpression(t.identifier("globalThis"), t.identifier(helper)),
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
  line: number | null
) {
  return t.callExpression(
    t.memberExpression(t.identifier("globalThis"), t.identifier("__cj_probe")),
    [
      t.stringLiteral(kind),
      t.stringLiteral(id),
      name == null ? t.nullLiteral() : t.stringLiteral(name),
      value ?? t.nullLiteral(),
      line == null ? t.nullLiteral() : t.numericLiteral(line),
    ]
  );
}

function probeStatement(
  kind: string,
  id: string,
  name: string | null,
  value: t.Expression | null,
  line: number | null
) {
  return t.expressionStatement(probeCall(kind, id, name, value, line));
}

function lineOf(path: NodePath) {
  return path.node?.loc?.start?.line ?? null;
}

function normalizeEvent(value: DecodedValue | null | undefined) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  const kind = Reflect.get(value, "kind");

  if (kind == null) {
    return null;
  }

  const name = Reflect.get(value, "name");
  const scalar = Reflect.get(value, "value");
  const line = Reflect.get(value, "line");

  return {
    kind: String(kind),
    id: String(Reflect.get(value, "id") ?? ""),
    name: name == null ? null : String(name),
    value:
      typeof scalar === "string" ||
      typeof scalar === "number" ||
      typeof scalar === "boolean"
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
