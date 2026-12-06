/**
 * 运行时动态分析：对**内存中的源码副本**做探针插桩，在封闭 QuickJS 沙箱里
 * 真实执行，采集函数调用、分支、参数值、source / sink 与动态污点，并可选
 * 运行有界 fuzz campaign。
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
import traverseModule from "@babel/traverse";
import * as t from "@babel/types";

import { createSandbox } from "../engine/index.js";
import { sourceHash } from "../insights/dynamic.js";
import { generate } from "../utils/babel.js";

const traverse = traverseModule.default ?? traverseModule;

const DEFAULT_MAX_EVENTS = 20_000;
const DEFAULT_MAX_FUZZ_CASES = 8;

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

/**
 * 在 AST 副本上插入探针，返回可执行源码与插桩元数据。
 *
 * @param {string} code
 * @param {{ sourceType?: string, parserPlugins?: string[], maxProbes?: number }} [options]
 * @returns {{ code: string, probes: number, truncated: boolean, limitations: string[] }}
 */
export function instrumentProgram(code, options = {}) {
  const ast = parse(code, {
    sourceType: options.sourceType ?? "unambiguous",
    plugins: options.parserPlugins ?? [],
    allowReturnOutsideFunction: true,
  });
  const maxProbes = positiveInteger(options.maxProbes, DEFAULT_MAX_EVENTS);
  const state = {
    nextId: 0,
    probes: 0,
    truncated: false,
    wrapped: new WeakSet(),
    functions: new WeakSet(),
  };

  const addProbe = () => {
    if (state.probes >= maxProbes) {
      state.truncated = true;
      return null;
    }

    state.probes++;
    return `p${state.nextId++}`;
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

    NewExpression(path) {
      if (calleeName(path.node.callee) === "Function") {
        wrapSink(path, "Function", state, addProbe);
      }
    },

    MemberExpression(path) {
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
export async function runInstrumentedProgram(code, options = {}) {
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
      complete: !truncated,
      limitations: [...limitations].sort(),
      sourceHash: sourceHash(code),
    };
  } finally {
    await sandbox.dispose();
  }
}

/**
 * 读取 `__cj_events`，按 900 条分块，避免触发引擎 1,000 条序列化截断。
 *
 * @param {object} sandbox
 * @param {Set<string>} limitations
 * @returns {{ events: object[], truncated: boolean }}
 */
function readEvents(sandbox, limitations) {
  try {
    const lengthResult = sandbox.evaluate("globalThis.__cj_events.length");
    const total = Number(lengthResult.value);

    if (!Number.isFinite(total) || total <= 0) {
      return { events: [], truncated: lengthResult.truncated === true };
    }

    const events = [];
    let truncated = lengthResult.truncated === true;
    const chunkSize = 900;

    for (let start = 0; start < total; start += chunkSize) {
      const chunk = sandbox.evaluate(
        `globalThis.__cj_events.slice(${start}, ${start + chunkSize})`
      );

      if (chunk.truncated === true) {
        truncated = true;
        limitations.add("runtime-trace-serializer-truncated");
        break;
      }

      if (Array.isArray(chunk.value)) {
        events.push(...chunk.value);
      }
    }

    const normalized = events.map(normalizeEvent).filter(Boolean);

    if (total > DEFAULT_MAX_EVENTS) {
      truncated = true;
      limitations.add("runtime-trace-event-budget");
    }

    return { events: normalized, truncated };
  } catch {
    limitations.add("runtime-trace-events-unreadable");

    return { events: [], truncated: true };
  }
}

/**
 * 在入口函数上执行 fuzz 的具体实参。
 *
 * @param {{ name?: string, args?: unknown[] } | null | undefined} call
 * @returns {string}
 */
function callSuffix(call) {
  if (!call || typeof call.name !== "string" || call.name.length === 0) {
    return "";
  }

  const name = JSON.stringify(call.name);
  const args = JSON.stringify(Array.isArray(call.args) ? call.args : []);

  // `__cj_probe` 只存在于插桩副本；control run 用 typeof 守卫跳过标记。
  return `\n;if (typeof globalThis[${name}] === "function") { if (typeof globalThis.__cj_probe === "function") { globalThis.__cj_probe("call", "__cj_fuzz__", ${name}, null, null); } globalThis[${name}](...${args}); }`;
}

/**
 * 采集运行时 trace：调用 / 分支 / 值 / source-sink 污点。
 *
 * @param {string} code
 * @param {object} [options]
 * @returns {Promise<object>}
 */
export async function collectRuntimeTrace(code, options = {}) {
  const run = await runInstrumentedProgram(code, options);
  const calls = [];
  const branches = [];
  const values = [];
  const taint = [];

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

  const taintSeen = new Set();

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

      if (sink.kind !== "sink" || !matchesTaint(source.value, sink.value)) {
        continue;
      }

      const key = `${source.name}|${source.line}|${sink.name}|${sink.line}`;

      if (taintSeen.has(key)) {
        continue;
      }

      taintSeen.add(key);
      taint.push({
        source: { name: source.name, line: source.line, value: source.value },
        sink: { name: sink.name, line: sink.line, value: sink.value },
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
 * 对 fuzz campaign 的用例做真实执行，监控异常与分支覆盖。
 *
 * @param {string} code
 * @param {{ cases?: object[] }} campaign
 * @param {{
 *   maxCases?: number,
 *   seed?: number | string,
 *   limits?: object,
 *   profile?: string,
 * }} [options]
 * @returns {Promise<object>}
 */
export async function runFuzzing(code, campaign = {}, options = {}) {
  const maxCases = positiveInteger(options.maxCases, DEFAULT_MAX_FUZZ_CASES);
  const source = Array.isArray(campaign.cases) ? campaign.cases : [];
  const cases = [];
  const coverage = new Set();
  let crashed = 0;
  let instrumentationFailures = 0;
  let timeouts = 0;
  let truncated = false;
  let argsSkipped = false;

  for (const entry of source) {
    if (cases.length >= maxCases) {
      truncated = true;
      break;
    }

    const call =
      typeof entry.targetName === "string" && Array.isArray(entry.args)
        ? { name: entry.targetName, args: entry.args }
        : null;

    if (!call && Array.isArray(entry.args) && entry.args.length > 0) {
      argsSkipped = true;
    }

    const run = await runInstrumentedProgram(code, {
      ...options,
      globals: entry.globals ?? {},
      call,
    });

    for (const event of run.events) {
      if (event.kind === "branch") {
        coverage.add(`${event.line}:${event.value === true}`);
      }
    }

    if (
      call &&
      !run.events.some(
        (event) => event.kind === "call" && event.id === "__cj_fuzz__"
      )
    ) {
      argsSkipped = true;
    }

    const failureKind = await classifyFailure(code, run, {
      ...options,
      globals: entry.globals ?? {},
      call,
    });

    if (failureKind === "program") {
      crashed++;
    } else if (failureKind === "instrumentation") {
      instrumentationFailures++;
    } else if (failureKind === "timeout") {
      timeouts++;
    }

    cases.push({
      id: entry.id ?? `case/${cases.length}`,
      ok: run.ok,
      error: run.error,
      failureKind,
      eventCount: run.events.length,
      branches: run.events.filter((event) => event.kind === "branch").length,
    });
  }

  const limitations = [
    "runtime-fuzz-instrumented",
    ...(truncated ? ["runtime-fuzz-case-budget"] : []),
    ...(argsSkipped ? ["runtime-fuzz-args-not-applied"] : []),
    ...(instrumentationFailures > 0
      ? ["runtime-fuzz-instrumentation-failure"]
      : []),
    ...(timeouts > 0 ? ["runtime-fuzz-timeout"] : []),
  ];

  return {
    schemaVersion: 1,
    engine: "cj-runtime-fuzz",
    sourceHash: sourceHash(code),
    status:
      crashed > 0
        ? "crashed"
        : instrumentationFailures > 0 || timeouts > 0
          ? "inconclusive"
          : "completed",
    cases,
    crashed,
    instrumentationFailures,
    timeouts,
    coverage: {
      cases: cases.length,
      branchDirections: coverage.size,
      uniqueDirections: [...coverage].sort(),
    },
    truncated,
    complete:
      !truncated &&
      instrumentationFailures === 0 &&
      timeouts === 0 &&
      !argsSkipped,
    limitations,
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
async function classifyFailure(code, run, options) {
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

/**
 * @param {string} code
 * @param {object} options
 * @returns {Promise<{ ok: boolean, error: object | null, timedOut: boolean }>}
 */
async function runUninstrumentedProgram(code, options = {}) {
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
      timedOut: result.timedOut === true,
    };
  } finally {
    await sandbox.dispose();
  }
}

/**
 * @param {object | null} left
 * @param {object | null} right
 * @returns {boolean}
 */
function sameError(left, right) {
  if (!left || !right) {
    return left === right;
  }

  return left.name === right.name && left.message === right.message;
}

/**
 * @param {object} path
 * @param {object} state
 * @param {() => string | null} addProbe
 */
function instrumentFunction(path, state, addProbe) {
  if (state.functions.has(path.node)) {
    return;
  }

  state.functions.add(path.node);

  const id = addProbe();

  if (!id) {
    return;
  }

  const name = path.node.id?.name ?? path.node.key?.name ?? "<anonymous>";
  const line = path.node.loc?.start?.line ?? null;
  const bodyPath = path.get("body");
  const entry = probeStatement("enter", id, name, null, line);
  const paramProbes = [];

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

/**
 * @param {object} path
 * @param {string} key
 * @param {object} state
 * @param {() => string | null} addProbe
 */
function wrapTest(path, key, state, addProbe) {
  const testPath = path.get(key);

  if (!testPath?.node || state.wrapped.has(testPath.node)) {
    return;
  }

  const id = addProbe();

  if (!id) {
    return;
  }

  const original = testPath.node;
  state.wrapped.add(original);
  testPath.replaceWith(testCall(id, original, lineOf(path)));
}

/**
 * @param {object} path
 * @param {object} state
 * @param {() => string | null} addProbe
 */
function instrumentCall(path, state, addProbe) {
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
    wrapSourceCall(path, pathName, state, addProbe);
    return;
  }

  const sink = SINK_PATHS.has(name) || SINK_PATHS.has(pathName);

  if (sink) {
    wrapSink(path, name, state, addProbe);
    return;
  }

  const id = addProbe();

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

/**
 * @param {object} path
 * @param {string} name
 * @param {object} state
 * @param {() => string | null} addProbe
 */
function wrapSink(path, name, state, addProbe) {
  const id = addProbe();

  if (!id) {
    return;
  }

  state.wrapped.add(path.node);

  if (path.isCallExpression()) {
    const [first] = path.node.arguments;

    if (first && !t.isSpreadElement(first)) {
      path.node.arguments[0] = sinkValueCall(id, name, first, lineOf(path));
    }

    return;
  }

  if (path.isNewExpression()) {
    path.node.arguments = path.node.arguments.map((argument) =>
      t.isSpreadElement(argument)
        ? argument
        : sinkValueCall(id, name, argument, lineOf(path))
    );
  }
}

/**
 * @param {object} path
 * @param {object} state
 * @param {() => string | null} addProbe
 */
function instrumentSourceRead(path, state, addProbe) {
  if (state.wrapped.has(path.node) || !isReadPosition(path)) {
    return;
  }

  const name = calleePath(path.node);

  if (!name || !SOURCE_PATHS.has(name)) {
    return;
  }

  const id = addProbe();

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

/**
 * @param {object} path
 * @param {string} name
 * @param {object} state
 * @param {() => string | null} addProbe
 */
function wrapSourceCall(path, name, state, addProbe) {
  const id = addProbe();

  if (!id) {
    return;
  }

  const original = path.node;
  state.wrapped.add(original);
  state.wrapped.add(path.node.callee);
  path.replaceWith(sourceCall(id, name, original, lineOf(path)));
}

/**
 * @param {object} path
 * @param {object} state
 * @param {() => string | null} addProbe
 */
function instrumentSinkAssignment(path, addProbe) {
  const left = path.node.left;

  if (!t.isMemberExpression(left) || left.computed) {
    return;
  }

  const key = t.isIdentifier(left.property) ? left.property.name : null;

  if (!SINK_PROPERTIES.has(key)) {
    return;
  }

  const rightPath = path.get("right");

  if (!rightPath?.node) {
    return;
  }

  const id = addProbe();

  if (!id) {
    return;
  }

  rightPath.replaceWith(sinkValueCall(id, key, rightPath.node, lineOf(path)));
}

/**
 * @param {object} node
 * @returns {boolean}
 */
function isProbeCall(node) {
  const path = calleePath(node.callee);

  return Boolean(path && path.startsWith("globalThis.__cj_"));
}

/**
 * @param {object | null} node
 * @returns {string | null}
 */
function calleeName(node) {
  if (node?.type === "Identifier") {
    return node.name;
  }

  if (node?.type === "MemberExpression" && !node.computed) {
    return t.isIdentifier(node.property) ? node.property.name : null;
  }

  return null;
}

/**
 * @param {object | null} node
 * @returns {string | null}
 */
function calleePath(node) {
  if (!node) {
    return null;
  }

  if (node.type === "Identifier") {
    return node.name;
  }

  if (node.type === "ThisExpression") {
    return "this";
  }

  if (node.type !== "MemberExpression" || node.computed) {
    return null;
  }

  const base = calleePath(node.object);
  const property = t.isIdentifier(node.property) ? node.property.name : null;

  return base && property ? `${base}.${property}` : null;
}

/**
 * @param {object} path
 * @returns {boolean}
 */
function isReadPosition(path) {
  const parent = path.parentPath;

  if (!parent) {
    return true;
  }

  if (parent.isCallExpression() && parent.node.callee === path.node) {
    return false;
  }

  if (parent.isAssignmentExpression() && parent.node.left === path.node) {
    return false;
  }

  if (parent.isUpdateExpression()) {
    return false;
  }

  if (parent.isUnaryExpression({ operator: "delete" })) {
    return false;
  }

  return true;
}

/**
 * @param {unknown} source
 * @param {unknown} sink
 * @returns {boolean}
 */
function matchesTaint(source, sink) {
  if (source == null || sink == null) {
    return false;
  }

  if (typeof source === "string" && typeof sink === "string") {
    return source.length > 0 && sink.includes(source);
  }

  // 非字符串只接受同值：避免数值 1 命中字符串 "10" 这类前缀误报。
  return Object.is(source, sink);
}

/**
 * @param {string} id
 * @param {object} value
 * @param {number | null} line
 * @returns {object}
 */
function testCall(id, value, line) {
  return helperCall("__cj_test", [t.stringLiteral(id), value, lineArg(line)]);
}

/**
 * @param {string} id
 * @param {string} name
 * @param {object} value
 * @param {number | null} line
 * @returns {object}
 */
function sourceCall(id, name, value, line) {
  return helperCall("__cj_source", [
    t.stringLiteral(id),
    t.stringLiteral(name),
    value,
    lineArg(line),
  ]);
}

/**
 * @param {string} id
 * @param {string} name
 * @param {object} value
 * @param {number | null} line
 * @returns {object}
 */
function sinkValueCall(id, name, value, line) {
  return helperCall("__cj_sink", [
    t.stringLiteral(id),
    t.stringLiteral(name),
    value,
    lineArg(line),
  ]);
}

/**
 * @param {string} helper
 * @param {object[]} args
 * @returns {object}
 */
function helperCall(helper, args) {
  return t.callExpression(
    t.memberExpression(t.identifier("globalThis"), t.identifier(helper)),
    args
  );
}

/**
 * @param {number | null} line
 * @returns {object}
 */
function lineArg(line) {
  return line == null ? t.nullLiteral() : t.numericLiteral(line);
}

/**
 * @param {string} kind
 * @param {string} id
 * @param {string | null} name
 * @param {object | null} value
 * @param {number | null} line
 * @returns {object}
 */
function probeCall(kind, id, name, value, line) {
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

/**
 * @param {string} kind
 * @param {string} id
 * @param {string | null} name
 * @param {object | null} value
 * @param {number | null} line
 * @returns {object}
 */
function probeStatement(kind, id, name, value, line) {
  return t.expressionStatement(probeCall(kind, id, name, value, line));
}

/**
 * @param {object} path
 * @returns {number | null}
 */
function lineOf(path) {
  return path.node?.loc?.start?.line ?? null;
}

/**
 * @param {unknown} value
 * @returns {object | null}
 */
function normalizeEvent(value) {
  if (!value || typeof value !== "object" || value.kind == null) {
    return null;
  }

  return {
    kind: String(value.kind ?? ""),
    id: String(value.id ?? ""),
    name: value.name == null ? null : String(value.name),
    value: value.value ?? null,
    type: String(value.type ?? "unknown"),
    line: Number.isInteger(value.line) ? value.line : null,
  };
}

/**
 * @param {Record<string, unknown> | undefined} globals
 * @returns {string}
 */
function globalsPrelude(globals) {
  if (!globals || typeof globals !== "object") {
    return "";
  }

  return Object.keys(globals)
    .sort()
    .map(
      (name) =>
        `globalThis[${JSON.stringify(name)}] = ${literal(globals[name])};`
    )
    .join("\n");
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function literal(value) {
  try {
    const json = JSON.stringify(value);

    return json === undefined ? "undefined" : json;
  } catch {
    return "undefined";
  }
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}
