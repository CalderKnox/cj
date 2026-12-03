import { describeObservable } from "../../src/engine/describe.js";
import { createSandbox } from "../../src/engine/sandbox.js";
import { execute } from "../vv/harness/execute.js";
import { stableStringify } from "../vv/harness/stable.js";
import {
  describeCoreValue,
  evaluateExpression,
  parseCoreExpression,
} from "./expression-core.js";

/**
 * 独立 oracle 组。
 *
 * - `node`：Node 内置 V8（`node:vm`），与 cj 的 QuickJS 封闭运行时不同引擎；
 * - `quickjs`：quickjs-wasi，独立进程内 VM；
 * - `reference`：CJ-Core 的参考操作语义（仅表达式子集）。
 *
 * 三者必须一致，才把一个重建候选视为“独立验证通过”。test262 作为外部
 * 语料由 CI 注入（见 `EXTERNAL_CORPORA`），不在离线默认路径里伪造。
 */
export const EXTERNAL_CORPORA = Object.freeze([
  {
    id: "test262",
    required: false,
    note: "pin a checkout and run conformance for the delimited subset",
  },
  {
    id: "v8",
    required: true,
    note: "node:vm differential oracle (always available)",
  },
  {
    id: "quickjs-wasi",
    required: true,
    note: "independent in-process engine via the engine package",
  },
]);

export function runNodeOracle(code, options = {}) {
  return execute(withEnvironment(code, options), {
    timeoutMs: options.timeoutMs ?? 1000,
    filename: options.filename ?? "cj-reconstruction-node.js",
  });
}

export async function runQuickJSOracle(code, options = {}) {
  let sandbox = null;

  try {
    sandbox = await createSandbox({
      runtime: "quickjs",
      seed: options.seed ?? 1,
      limits: {
        timeoutMs: options.timeoutMs ?? 1000,
        maxStringLength: options.maxStringLength ?? 10_000,
      },
    });

    const result = sandbox.evaluate(withEnvironment(code, options), {
      filename: options.filename ?? "cj-reconstruction-quickjs.js",
    });

    return normalizeQuickJSResult(result);
  } catch (error) {
    return {
      ok: false,
      value: null,
      error: {
        name: error?.name ?? "Error",
        message: error?.message ?? String(error),
        code: null,
      },
      logs: [],
      truncated: false,
    };
  } finally {
    await sandbox?.dispose();
  }
}

function normalizeQuickJSResult(result) {
  if (result.ok) {
    return {
      ok: true,
      value: describeObservable(result.value),
      error: null,
      logs: [...(result.logs ?? [])],
      truncated: Boolean(result.truncated),
    };
  }

  return {
    ok: false,
    value: null,
    error: {
      name: result.error?.name ?? "Error",
      message: sanitizeMessage(result.error?.message ?? "unknown error"),
      code: result.error?.code ?? null,
    },
    logs: [...(result.logs ?? [])],
    truncated: Boolean(result.truncated),
  };
}

export function runReferenceOracle(code, env, options = {}) {
  try {
    const ast = parseCoreExpression(code);
    const value = evaluateExpression(ast, env ?? {});

    return {
      ok: true,
      value: describeCoreValue(value),
      error: null,
    };
  } catch (error) {
    return {
      ok: false,
      value: null,
      error: {
        name: error?.name ?? "Error",
        message: error?.message ?? String(error),
        code: error?.code ?? null,
      },
      ...(options.includeTrace ? { trace: error?.trace ?? null } : {}),
    };
  }
}

/**
 * 比较 original 与 candidate 在三个 oracle 上的行为。
 *
 * `kind: "program"` 时跳过 reference（CJ-Core 只覆盖表达式子集），
 * 并在返回值里显式标记 `reference: "skipped"`，避免把“未覆盖”当成“通过”。
 */
export async function compareOracles(original, candidate, options = {}) {
  const kind = options.kind ?? "expression";
  const wrapping = {
    ...options,
    env: options.env,
    wrap: kind === "expression",
  };
  const node = compareNode(original, candidate, wrapping);
  const quickjs = await compareQuickJS(original, candidate, wrapping);
  const reference =
    kind === "expression"
      ? compareReference(original, candidate, options.env ?? {})
      : { status: "skipped", reason: "reference-subset-expressions-only" };

  return {
    ok:
      node.status === "match" &&
      quickjs.status === "match" &&
      (reference.status === "match" || reference.status === "skipped"),
    kind,
    node,
    quickjs,
    reference,
  };
}

/** 把表达式放进预定义环境，避免两边都以 ReferenceError“匹配”而假通过。 */
export function withEnvironment(code, options = {}) {
  if (!options.wrap || !options.env) {
    return code;
  }

  const declarations = Object.entries(options.env)
    .map(([name, value]) => `var ${name} = ${literalSource(value)};`)
    .join("\n");

  return `${declarations}\n(${code});`;
}

function literalSource(value) {
  if (value === undefined) {
    return "void 0";
  }

  if (typeof value === "number" && Object.is(value, -0)) {
    return "-0";
  }

  if (typeof value === "number" && !Number.isFinite(value)) {
    return value > 0 ? "Infinity" : Number.isNaN(value) ? "NaN" : "-Infinity";
  }

  return JSON.stringify(value);
}

function compareNode(original, candidate, options) {
  const before = runNodeOracle(original, options);
  const after = runNodeOracle(candidate, options);

  return {
    status: before.fingerprint === after.fingerprint ? "match" : "mismatch",
    before: fingerprintOf(before),
    after: fingerprintOf(after),
  };
}

async function compareQuickJS(original, candidate, options) {
  const before = await runQuickJSOracle(original, options);
  const after = await runQuickJSOracle(candidate, options);
  const left = stableStringify(before);
  const right = stableStringify(after);

  return {
    status: left === right ? "match" : "mismatch",
    before,
    after,
  };
}

function compareReference(original, candidate, env) {
  const before = runReferenceOracle(original, env);
  const after = runReferenceOracle(candidate, env);

  if (!before.ok || !after.ok) {
    const matches =
      !before.ok && !after.ok && before.error?.name === after.error?.name;

    return {
      status: matches ? "match" : "mismatch",
      before,
      after,
    };
  }

  return {
    status: Object.is(before.value, after.value) ? "match" : "mismatch",
    before,
    after,
  };
}

function fingerprintOf(result) {
  return {
    ok: result.ok,
    value: result.value ?? null,
    error: result.error ?? null,
    logs: result.logs ?? [],
    timedOut: Boolean(result.timedOut),
    truncated: Boolean(result.truncated),
  };
}

function sanitizeMessage(message) {
  return String(message)
    .replaceAll(/\(<anonymous>:\d+:\d+\)/g, "(<anonymous>)")
    .replaceAll(/[\r\n][ \t]+at [^\r\n]*/g, "");
}
