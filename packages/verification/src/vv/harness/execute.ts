import vm from "node:vm";

import { describeValueDetailed, sha256, stableStringify } from "./stable.js";

interface ExecuteOptions {
  timeoutMs?: number;
  filename?: string;
  maxDepth?: number;
  maxEntries?: number;
  maxLogs?: number;
}

interface ExecuteBody {
  ok: boolean;
  value?: string;
  error?: { name: string; message: string; code: string | null };
  logs: string[];
  timedOut: boolean;
  truncated: boolean;
  logsTruncated: boolean;
}

const BOOTSTRAP_SCRIPT = new vm.Script(
  `(function (host) {
  "use strict";
  const record = host.record;
  const atobImpl = host.atob;
  const btoaImpl = host.btoa;
  const makeError = function (error, fallback) {
    let message = fallback;
    let name = "Error";
    try {
      if (error && typeof error === "object") {
        if ("message" in error) {
          message = String(error.message);
        }
        if ("name" in error && typeof error.name === "string" && error.name) {
          name = error.name;
        }
      }
    } catch {
      // Fall through to the fallback message and name below.
    }
    const wrapped = new Error(message);
    wrapped.name = name;
    return wrapped;
  };
  const logger = function (level) {
    return function (...args) {
      try {
        record(level, args);
      } catch (error) {
        throw makeError(error, "host operation failed");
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
        throw makeError(error, "host operation failed");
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
        throw makeError(error, "host operation failed");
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
  const maxLogs = options.maxLogs ?? 1000;

  if (!Number.isInteger(maxLogs) || maxLogs < 0) {
    throw new RangeError("maxLogs must be a non-negative integer");
  }

  const logs: string[] = [];
  let truncated = false;
  let logsTruncated = false;

  const record = (level: string, args: readonly unknown[]) => {
    if (logs.length >= maxLogs) {
      truncated = true;
      logsTruncated = true;

      return;
    }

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
      atob: (value: string) => decodeBase64(value),
      btoa: (value: string) => encodeBase64(value),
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
      logsTruncated,
    };
  } catch (error) {
    result = {
      ok: false,
      error: describeError(error, filename),
      logs,
      timedOut: isTimeout(error),
      truncated,
      logsTruncated,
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
  let value: unknown;

  try {
    value =
      typeof error === "object" && error !== null && "code" in error
        ? Reflect.get(error, "code")
        : undefined;
  } catch {
    value = undefined;
  }

  return value;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function errorField(error: unknown, field: string) {
  let value: string | undefined;

  try {
    value =
      typeof error === "object" && error !== null && field in error
        ? String(Reflect.get(error, field))
        : undefined;
  } catch {
    value = undefined;
  }

  return value;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function describeError(error: unknown, filename: string) {
  const code = errorCode(error);

  return {
    name: errorField(error, "name") ?? "Error",
    message: sanitizeMessage(
      errorField(error, "message") ?? safeString(error),
      filename
    ),
    code: typeof code === "string" ? code : null,
  };
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function safeString(error: unknown) {
  try {
    return String(error);
  } catch {
    return "unprintable error";
  }
}

/** 去掉堆栈位置信息，避免同样的语义错误因行列号变化而被判为不同。 */
function sanitizeMessage(message: string, filename: string) {
  let sanitized = String(message)
    .replaceAll(/\r?\n\s+at .*/g, "")
    .replaceAll(/\(<anonymous>:\d+:\d+(?::\d+)?\)/g, "(<anonymous>)")
    .replaceAll(/\bat\s+[^\n]*?:\d+:\d+(?::\d+)?/g, "at <location>");

  if (filename.length > 0) {
    sanitized = sanitized.replaceAll(
      new RegExp(`${escapeRegExp(filename)}:\\d+:\\d+(?::\\d+)?`, "g"),
      "<location>"
    );
  }

  return sanitized.replaceAll(
    /(^|[\s(<"'`])([^\s()<>"'`]+):\d+:\d+(?::\d+)?/g,
    (_match, prefix: string) => `${prefix}<location>`
  );
}

function escapeRegExp(text: string) {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function invalidCharacter(message: string) {
  const error = new Error(message);

  error.name = "InvalidCharacterError";

  return error;
}

/** 与 Web 平台一致的宽松 base64 解码；非法字符 / 填充失败关闭。 */
function decodeBase64(value: string) {
  let cleaned = String(value).replaceAll(/[\t\n\f\r ]/g, "");

  if (cleaned.length % 4 === 0) {
    cleaned = cleaned.replace(/={1,2}$/, "");
  }

  if (cleaned.length % 4 === 1) {
    throw invalidCharacter(
      "The string to be decoded is not correctly encoded."
    );
  }

  if (!/^[A-Za-z0-9+/]*$/.test(cleaned)) {
    throw invalidCharacter("Invalid character");
  }

  const padded = cleaned + "=".repeat((4 - (cleaned.length % 4)) % 4);

  return Buffer.from(padded, "base64").toString("binary");
}

/** 与 Web 平台一致的 base64 编码；拒绝超出字节范围（> 0xff）的码元。 */
function encodeBase64(value: string) {
  const input = String(value);
  const bytes = new Uint8Array(input.length);

  for (let index = 0; index < input.length; index++) {
    const code = input.charCodeAt(index);

    if (code > 0xff) {
      throw invalidCharacter("Invalid character");
    }

    bytes[index] = code;
  }

  return Buffer.from(bytes).toString("base64");
}
