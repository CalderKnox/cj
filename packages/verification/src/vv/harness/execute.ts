import vm from "node:vm";

import { describeValueDetailed, sha256, stableStringify } from "./stable.js";

interface ExecuteOptions {
  timeoutMs?: number;
  filename?: string;
  maxDepth?: number;
  maxEntries?: number;
}

interface ExecuteBody {
  ok: boolean;
  value?: string;
  error?: { name: string; message: string; code: string | null };
  logs: string[];
  timedOut: boolean;
  truncated: boolean;
}

const BOOTSTRAP_SCRIPT = new vm.Script(
  `(function (host) {
  "use strict";
  const record = host.record;
  const atobImpl = host.atob;
  const btoaImpl = host.btoa;
  const messageOf = function (error) {
    try {
      if (error && typeof error === "object" && "message" in error) {
        return String(error.message);
      }
    } catch {
      // Fall through to a fixed message below.
    }
    return "host operation failed";
  };
  const logger = function (level) {
    return function (...args) {
      try {
        record(level, args);
      } catch (error) {
        throw new Error(messageOf(error));
      }
    };
  };
  const consoleObject = {
    log: logger("log"),
    info: logger("info"),
    warn: logger("warn"),
    error: logger("error"),
    debug: logger("debug"),
  };
  Object.defineProperty(globalThis, "console", {
    value: consoleObject,
    writable: true,
    configurable: true,
    enumerable: false,
  });
  Object.defineProperty(globalThis, "atob", {
    value: function (value) {
      try {
        return atobImpl(String(value));
      } catch (error) {
        throw new Error(messageOf(error));
      }
    },
    writable: true,
    configurable: true,
    enumerable: false,
  });
  Object.defineProperty(globalThis, "btoa", {
    value: function (value) {
      try {
        return btoaImpl(String(value));
      } catch (error) {
        throw new Error(messageOf(error));
      }
    },
    writable: true,
    configurable: true,
    enumerable: false,
  });
  delete globalThis.__cjVvHost;
})(globalThis.__cjVvHost);`,
  { filename: "cj-vv-bootstrap.js" }
);

/**
 * 在隔离的 vm context 中执行一段脚本，并返回可比较的执行指纹。
 *
 * 隔离边界：
 * - 只暴露标准 JS 内建与最小 `console` / `atob` / `btoa`；
 * - 没有 require / process / 网络 / 定时器；
 * - 使用 `vm` 的 timeout 防止死循环；
 * - 返回值、异常、console 输出都进入指纹，因此不仅能比较表达式结果，
 *   也能比较副作用顺序。
 *
 * 这是差分验证（原程序 vs 去混淆程序）的唯一执行入口。
 */
export function execute(code: string, options: ExecuteOptions = {}) {
  const timeoutMs = options.timeoutMs ?? 1000;
  const filename = options.filename ?? "cj-vv-case.js";
  const maxDepth = options.maxDepth ?? 8;
  const maxEntries = options.maxEntries ?? 1000;

  const logs: string[] = [];
  let truncated = false;

  const record = (level: string, args: readonly unknown[]) => {
    const rendered: string[] = [];

    for (let index = 0; index < args.length; index++) {
      const described = describeValueDetailed(Reflect.get(args, index), {
        maxDepth,
        maxEntries,
      });

      if (described.truncated) {
        truncated = true;
      }

      rendered.push(described.text);
    }

    logs.push(`${level}: ${rendered.join(" ")}`);
  };

  // Use a null-prototype sandbox: a plain host object lets scripts escape via
  // `this.constructor.constructor("return process")()` (host Function realm).
  const context = vm.createContext(Object.create(null), {
    name: `cj-vv:${filename}`,
  });

  installSandboxGlobals(
    context,
    {
      record,
      atob: (value: string) =>
        Buffer.from(String(value), "base64").toString("binary"),
      btoa: (value: string) =>
        Buffer.from(String(value), "binary").toString("base64"),
    },
    timeoutMs
  );

  let result: ExecuteBody;

  try {
    const script = new vm.Script(code, { filename });

    const completion = script.runInContext(context, {
      timeout: timeoutMs,
      displayErrors: false,
    });

    const described = describeValueDetailed(completion, {
      maxDepth,
      maxEntries,
    });

    if (described.truncated) {
      truncated = true;
    }

    result = {
      ok: true,
      value: described.text,
      logs,
      timedOut: false,
      truncated,
    };
  } catch (error) {
    result = {
      ok: false,
      error: describeError(error),
      logs,
      timedOut: isTimeout(error),
      truncated,
    };
  }

  return {
    ...result,
    fingerprint: sha256(stableStringify(result)),
  };
}

function installSandboxGlobals(
  context: ReturnType<typeof vm.createContext>,
  hooks: {
    record: (level: string, args: readonly unknown[]) => void;
    atob: (value: string) => string;
    btoa: (value: string) => string;
  },
  timeoutMs: number
) {
  context.__cjVvHost = hooks;

  try {
    BOOTSTRAP_SCRIPT.runInContext(context, {
      timeout: timeoutMs,
      displayErrors: false,
    });
  } finally {
    delete context.__cjVvHost;
  }
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function isTimeout(error: unknown) {
  return errorCode(error) === "ERR_SCRIPT_EXECUTION_TIMEOUT";
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function errorCode(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error
    ? Reflect.get(error, "code")
    : undefined;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function errorField(error: unknown, field: string) {
  return typeof error === "object" && error !== null && field in error
    ? String(Reflect.get(error, field))
    : undefined;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function describeError(error: unknown) {
  const code = errorCode(error);

  return {
    name: errorField(error, "name") ?? "Error",
    message: sanitizeMessage(errorField(error, "message") ?? String(error)),
    code: typeof code === "string" ? code : null,
  };
}

/** 去掉堆栈位置信息，避免同样的语义错误因行列号变化而被判为不同。 */
function sanitizeMessage(message: string) {
  return String(message)
    .replaceAll(/\(<anonymous>:\d+:\d+\)/g, "(<anonymous>)")
    .replaceAll(/cj-vv-case\.js:\d+:\d+/g, "cj-vv-case.js")
    .replaceAll(/\n\s+at .*/g, "");
}
