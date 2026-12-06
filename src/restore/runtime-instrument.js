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

  if (!state.truncated) {
    const preamble = parse(PROBE_SOURCE, { sourceType: "script" });
    ast.program.body.unshift(...preamble.program.body);
  }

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

  try {
    const prelude = globalsPrelude(options.globals);
    const result = sandbox.evaluate(`${prelude}\n${instrumented.code}`);

    if (!result.ok || result.timedOut) {
      const failureEvents = sandbox.evaluate("globalThis.__cj_events");
      const events = Array.isArray(failureEvents.value)
        ? failureEvents.value.map(normalizeEvent).filter(Boolean)
        : [];

      return {
        ok: false,
        events,
        error: result.error ?? {
          name: "TraceError",
          message: "execution failed",
        },
        timedOut: result.timedOut === true,
        truncated: instrumented.truncated,
        instrumented: instrumented.probes,
        complete: false,
        limitations: [
          ...instrumented.limitations,
          "runtime-trace-execution-failed",
        ],
        sourceHash: sourceHash(code),
      };
    }

    const eventsResult = sandbox.evaluate("globalThis.__cj_events");
    const events = Array.isArray(eventsResult.value)
      ? eventsResult.value.map(normalizeEvent).filter(Boolean)
      : [];
    const truncated =
      instrumented.truncated || events.length >= DEFAULT_MAX_EVENTS;

    return {
      ok: true,
      events,
      error: null,
      timedOut: false,
      truncated,
      instrumented: instrumented.probes,
      complete: !truncated,
      limitations: [
        ...instrumented.limitations,
        ...(truncated ? ["runtime-trace-event-budget"] : []),
      ],
      sourceHash: sourceHash(code),
    };
  } finally {
    await sandbox.dispose();
  }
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

  for (const source of run.events.filter((event) => event.kind === "source")) {
    if (typeof source.value !== "string" && typeof source.value !== "number") {
      continue;
    }

    for (const sink of run.events.filter((event) => event.kind === "sink")) {
      if (matchesTaint(source.value, sink.value)) {
        taint.push({
          source: { name: source.name, line: source.line, value: source.value },
          sink: { name: sink.name, line: sink.line, value: sink.value },
          matchedBy: "value-flow",
        });
      }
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
  let truncated = false;
  let argsSkipped = false;

  for (const entry of source) {
    if (cases.length >= maxCases) {
      truncated = true;
      break;
    }

    if (Array.isArray(entry.args) && entry.args.length > 0) {
      argsSkipped = true;
    }

    const run = await runInstrumentedProgram(code, {
      ...options,
      globals: entry.globals ?? {},
    });

    for (const event of run.events) {
      if (event.kind === "branch") {
        coverage.add(`${event.line}:${event.value === true}`);
      }
    }

    if (!run.ok) {
      crashed++;
    }

    cases.push({
      id: entry.id ?? `case/${cases.length}`,
      ok: run.ok,
      error: run.error,
      eventCount: run.events.length,
      branches: run.events.filter((event) => event.kind === "branch").length,
    });
  }

  const limitations = [
    "runtime-fuzz-instrumented",
    ...(truncated ? ["runtime-fuzz-case-budget"] : []),
    ...(argsSkipped ? ["runtime-fuzz-args-not-applied"] : []),
  ];

  return {
    schemaVersion: 1,
    engine: "cj-runtime-fuzz",
    status: crashed > 0 ? "crashed" : "completed",
    cases,
    crashed,
    coverage: {
      cases: cases.length,
      branchDirections: coverage.size,
      uniqueDirections: [...coverage].sort(),
    },
    truncated,
    complete: !truncated,
    limitations,
  };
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

  if (!name || name === "eval") {
    return;
  }

  const sink =
    SINK_PATHS.has(name) || SINK_PATHS.has(calleePath(path.node.callee));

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
  path.replaceWith(
    t.sequenceExpression([
      sourceCall(id, name, original, lineOf(path)),
      original,
    ])
  );
  path.skip();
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

  const left = String(source);
  const right = String(sink);

  return left.length > 0 && right.includes(left);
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
  if (!value || typeof value !== "object") {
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
