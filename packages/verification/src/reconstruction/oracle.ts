import { describeObservable } from "@cj/engine/describe.js";
import type {
  EngineEvaluation,
  EngineLog,
} from "@cj/engine/runtime/contracts.js";
import { createSandbox } from "@cj/engine/sandbox.js";

import { execute } from "../vv/harness/execute.js";
import { stableStringify } from "../vv/harness/stable.js";
import type { CoreEnvironment, CoreValue } from "./expression-core.js";
import {
  describeCoreValue,
  evaluateExpression,
  parseCoreExpression,
} from "./expression-core.js";

/** 独立 oracle 的选项。 */
interface OracleOptions {
  timeoutMs?: number;
  filename?: string;
  seed?: number;
  maxStringLength?: number;
  wrap?: boolean;
  env?: CoreEnvironment;
}

/** QuickJS oracle 的稳定结果。 */
interface QuickJSOracleResult {
  ok: boolean;
  value: string | null;
  error: ReferenceErrorInfo | null;
  logs: EngineLog[];
  truncated: boolean;
  oracleError: boolean;
  timedOut: boolean;
  droppedLogs: number;
  asyncError: ReferenceErrorInfo | null;
}

interface ReferenceErrorInfo {
  name: string;
  message: string;
  code: string | null;
}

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

/** 在 Node 内置 V8（`node:vm`）上执行并返回可比较指纹。 */
export function runNodeOracle(code: string, options: OracleOptions = {}) {
  return execute(withEnvironment(code, options), {
    timeoutMs: options.timeoutMs ?? 1000,
    filename: options.filename ?? "cj-reconstruction-node.js",
  });
}

/** 在独立的 QuickJS 实例上执行并返回稳定结果。 */
export async function runQuickJSOracle(
  code: string,
  options: OracleOptions = {}
) {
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
    const thrown = thrownOf(error);

    return {
      ok: false,
      value: null,
      error: {
        name: thrown.name,
        message: thrown.message,
        code: null,
      },
      logs: [],
      truncated: false,
      oracleError: true,
      timedOut: false,
      droppedLogs: 0,
      asyncError: null,
    };
  } finally {
    await sandbox?.dispose();
  }
}

const normalizeQuickJSResult: (
  result: EngineEvaluation
) => QuickJSOracleResult = (result) => {
  const asyncError = normalizeAsyncError(result.asyncError);

  if (result.ok) {
    return {
      ok: true,
      value: describeObservable(result.value),
      error: null,
      logs: [...(result.logs ?? [])],
      truncated: Boolean(result.truncated),
      oracleError: false,
      timedOut: Boolean(result.timedOut),
      droppedLogs: normalizeDroppedLogs(result.droppedLogs),
      asyncError,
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
    oracleError: false,
    timedOut: Boolean(result.timedOut),
    droppedLogs: normalizeDroppedLogs(result.droppedLogs),
    asyncError,
  };
};

function normalizeDroppedLogs(value: number) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function normalizeAsyncError(value: EngineEvaluation["asyncError"]) {
  if (!value) {
    return null;
  }

  return {
    name: typeof value.name === "string" ? value.name : "Error",
    message: sanitizeMessage(String(value.message ?? "unknown error")),
    code: typeof value.code === "string" ? value.code : null,
  };
}

/** 用 CJ-Core 的参考操作语义求值（仅表达式子集）。 */
export function runReferenceOracle(
  code: string,
  env: CoreEnvironment,
  options: { includeTrace?: boolean } = {}
) {
  try {
    const ast = parseCoreExpression(code);
    const value = evaluateExpression(ast, env ?? {});

    return {
      ok: true,
      value: describeCoreValue(value),
      error: null,
    };
  } catch (error) {
    const thrown = thrownOf(error);

    return {
      ok: false,
      value: null,
      error: {
        name: thrown.name,
        message: thrown.message,
        code: thrown.code,
      },
      ...(options.includeTrace ? { trace: thrown.trace } : {}),
    };
  }
}

/**
 * 比较 original 与 candidate 在三个 oracle 上的行为。
 *
 * `kind: "program"` 时跳过 reference（CJ-Core 只覆盖表达式子集），
 * 并在返回值里显式标记 `reference: "skipped"`，避免把“未覆盖”当成“通过”。
 */
export async function compareOracles(
  original: string,
  candidate: string,
  options: OracleOptions & { kind?: "expression" | "program" } = {}
) {
  const kind = options.kind ?? "expression";
  const wrapping: OracleOptions = {
    ...options,
    env: options.env,
    wrap: kind === "expression",
  };
  const node = compareNode(original, candidate, wrapping, kind);
  const quickjs = await compareQuickJS(original, candidate, wrapping, kind);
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
export function withEnvironment(code: string, options: OracleOptions = {}) {
  if (!options.wrap) {
    return code;
  }

  const declarations = Object.entries(options.env ?? {})
    .map(([name, value]) => {
      if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) {
        throw new TypeError(`invalid environment identifier: ${name}`);
      }

      return `var ${name} = ${literalSource(value)};`;
    })
    .join("\n");

  return declarations.length === 0
    ? `(${code});`
    : `${declarations}\n(${code});`;
}

function literalSource(value: CoreValue) {
  if (value === undefined) {
    return "void 0";
  }

  if (typeof value === "number" && Object.is(value, -0)) {
    return "-0";
  }

  if (typeof value === "number" && !Number.isFinite(value)) {
    return value > 0 ? "Infinity" : Number.isNaN(value) ? "NaN" : "-Infinity";
  }

  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return JSON.stringify(value);
  }

  throw new TypeError("environment values must be primitive CJ-Core values");
}

function compareNode(
  original: string,
  candidate: string,
  options: OracleOptions,
  kind: "expression" | "program"
) {
  const before = runNodeOracle(original, options);
  const after = runNodeOracle(candidate, options);
  const status = nodeStatus(before, after, kind);

  return {
    status,
    before: fingerprintOf(before),
    after: fingerprintOf(after),
  };
}

function nodeStatus(
  before: ReturnType<typeof execute>,
  after: ReturnType<typeof execute>,
  kind: "expression" | "program"
) {
  if (before.timedOut || after.timedOut) {
    return "timeout";
  }

  if (
    before.truncated ||
    after.truncated ||
    before.logsTruncated ||
    after.logsTruncated
  ) {
    return "truncated";
  }

  if (!before.ok || !after.ok) {
    if (
      kind === "program" &&
      !before.ok &&
      !after.ok &&
      before.fingerprint === after.fingerprint &&
      isRuntimeException(before.error)
    ) {
      return "match";
    }

    return "mismatch";
  }

  return before.fingerprint === after.fingerprint ? "match" : "mismatch";
}

async function compareQuickJS(
  original: string,
  candidate: string,
  options: OracleOptions,
  kind: "expression" | "program"
) {
  const before = await runQuickJSOracle(original, options);
  const after = await runQuickJSOracle(candidate, options);
  const status = quickJSStatus(before, after, kind);

  return {
    status,
    before,
    after,
  };
}

function quickJSStatus(
  before: QuickJSOracleResult,
  after: QuickJSOracleResult,
  kind: "expression" | "program"
) {
  if (before.oracleError || after.oracleError) {
    return "error";
  }

  if (before.timedOut || after.timedOut) {
    return "timeout";
  }

  if (
    before.truncated ||
    after.truncated ||
    before.droppedLogs > 0 ||
    after.droppedLogs > 0
  ) {
    return "truncated";
  }

  if (before.asyncError || after.asyncError) {
    return "error";
  }

  if (!before.ok || !after.ok) {
    if (
      kind === "program" &&
      !before.ok &&
      !after.ok &&
      sameReferenceError(before.error, after.error) &&
      isRuntimeException(before.error)
    ) {
      return "match";
    }

    return "mismatch";
  }

  return stableStringify(before) === stableStringify(after)
    ? "match"
    : "mismatch";
}

function compareReference(
  original: string,
  candidate: string,
  env: CoreEnvironment
) {
  const before = runReferenceOracle(original, env);
  const after = runReferenceOracle(candidate, env);

  if (!before.ok || !after.ok) {
    return {
      status: "mismatch",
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

function isRuntimeException(error: ReferenceErrorInfo | null | undefined) {
  if (!error) {
    return false;
  }

  return error.name !== "SyntaxError" && error.name !== "CoreSubsetError";
}

function sameReferenceError(
  left: ReferenceErrorInfo | null,
  right: ReferenceErrorInfo | null
) {
  if (!left || !right) {
    return false;
  }

  if (left.name !== right.name) {
    return false;
  }

  if ((left.code ?? null) !== (right.code ?? null)) {
    return false;
  }

  return (
    referenceErrorMessage(left.message) === referenceErrorMessage(right.message)
  );
}

/**
 * 剥离解析器错误里的行列后缀，保留稳定原因。
 *
 * Babel 的语法错误消息形如 `Unexpected token (1:4)`，行号随排版变化；
 * 同一错误原因在不同候选源码上可能位置不同，因此只比较首行原因。
 */
function referenceErrorMessage(message: string) {
  const newline = message.indexOf("\n");
  const head = newline === -1 ? message : message.slice(0, newline);
  const trimmed = head.trimEnd();

  if (!trimmed.endsWith(")")) {
    return trimmed;
  }

  const open = trimmed.lastIndexOf("(");

  if (open <= 0) {
    return trimmed;
  }

  const tail = trimmed.slice(open + 1, -1);

  if (!/^\d+:\d+$/.test(tail)) {
    return trimmed;
  }

  return trimmed.slice(0, open).trimEnd();
}

function fingerprintOf(result: ReturnType<typeof execute>) {
  return {
    ok: result.ok,
    value: result.value ?? null,
    error: result.error ?? null,
    logs: result.logs ?? [],
    timedOut: Boolean(result.timedOut),
    truncated: Boolean(result.truncated),
  };
}

function sanitizeMessage(message: string) {
  return String(message)
    .replaceAll(/\(<anonymous>:\d+:\d+\)/g, "(<anonymous>)")
    .replaceAll(/[\r\n][ \t]+at [^\r\n]*/g, "");
}

/** 把抛出的值规范成稳定错误三元组；`trace` 仅参考 oracle 会设置。 */
function thrownOf<T>(error: T) {
  if (typeof error === "object" && error !== null) {
    const name = "name" in error ? error.name : "Error";
    const message = "message" in error ? error.message : error;
    const code = "code" in error ? error.code : null;
    const trace = "trace" in error ? error.trace : null;

    return {
      name: typeof name === "string" ? name : "Error",
      message: String(message),
      code: typeof code === "string" ? code : null,
      trace,
    };
  }

  return {
    name: "Error",
    message: String(error),
    code: null,
    trace: null,
  };
}
