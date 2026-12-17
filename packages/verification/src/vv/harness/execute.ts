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

const MAX_VALUE_BYTES = 64 * 1024;
const MAX_LOG_BYTES = 16 * 1024;
const MAX_TOTAL_LOG_BYTES = 256 * 1024;
const MAX_ERROR_BYTES = 16 * 1024;
const MAX_BASE64_INPUT_BYTES = 64 * 1024;
const MAX_BASE64_OUTPUT_BYTES = 128 * 1024;
const TRUNCATION_MARKER = "…[truncated]";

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

  if (!Number.isInteger(maxDepth) || maxDepth < 0) {
    throw new RangeError("maxDepth must be a non-negative integer");
  }

  if (!Number.isInteger(maxEntries) || maxEntries < 0) {
    throw new RangeError("maxEntries must be a non-negative integer");
  }

  const logs: string[] = [];
  let logBytes = 0;
  let truncated = false;
  let logsTruncated = false;

  const markLogsTruncated = () => {
    truncated = true;
    logsTruncated = true;
  };

  const record = (level: string, args: readonly unknown[]) => {
    if (logs.length >= maxLogs || logBytes >= MAX_TOTAL_LOG_BYTES) {
      markLogsTruncated();

      return;
    }

    const rendered: string[] = [];

    for (let index = 0; index < args.length; index++) {
      const described = describeValueDetailed(Reflect.get(args, index), {
        maxDepth,
        maxEntries,
      });
      const limited = capText(described.text, MAX_VALUE_BYTES);

      if (described.truncated || limited.truncated) {
        truncated = true;
      }

      rendered.push(limited.text);
    }

    const rawLine = `${level}: ${rendered.join(" ")}`;
    const line = capText(rawLine, MAX_LOG_BYTES);

    if (line.truncated) {
      markLogsTruncated();
    }

    const remaining = MAX_TOTAL_LOG_BYTES - logBytes;

    if (Buffer.byteLength(line.text, "utf-8") > remaining) {
      if (remaining > 0) {
        const partial = capText(line.text, remaining);

        logs.push(partial.text);
        logBytes += Buffer.byteLength(partial.text, "utf-8");
      }

      markLogsTruncated();

      return;
    }

    logs.push(line.text);
    logBytes += Buffer.byteLength(line.text, "utf-8");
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
    const limited = capText(described.text, MAX_VALUE_BYTES);

    if (described.truncated || limited.truncated) {
      truncated = true;
    }

    result = {
      ok: true,
      value: limited.text,
      logs,
      timedOut: false,
      truncated,
      logsTruncated,
    };
  } catch (error) {
    const describedError = describeError(error, filename);
    const name = capText(describedError.name, MAX_ERROR_BYTES);
    const message = capText(describedError.message, MAX_ERROR_BYTES);
    const code =
      describedError.code === null
        ? null
        : capText(describedError.code, MAX_ERROR_BYTES);

    if (name.truncated || message.truncated || code?.truncated) {
      truncated = true;
    }

    result = {
      ok: false,
      error: {
        name: name.text,
        message: message.text,
        code: code === null ? null : code.text,
      },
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

/**
 * 去掉已知堆栈帧的位置信息，避免同样的语义错误因行列号变化而被判为不同。
 *
 * 只清理栈帧行、括号内文件位置、显式传入的文件名位置以及 `at <文件>:行:列`
 * 这类栈帧格式；消息正文中任意 `token:1:2` 之类内容保持不变。
 */
function sanitizeMessage(message: string, filename: string) {
  const lines = String(message).split(/\r?\n/);
  let sanitized = lines.filter((line) => !isStackFrameLine(line)).join("\n");

  sanitized = sanitized.replaceAll(
    /\(<anonymous>:\d+:\d+(?::\d+)?\)/g,
    "(<anonymous>)"
  );
  sanitized = sanitized.replaceAll(
    /\(([^\s()]+?):\d+:\d+(?::\d+)?\)/g,
    (match, location: string) =>
      isLocationToken(location) ? "(<location>)" : match
  );

  if (filename.length > 0) {
    sanitized = sanitized.replaceAll(
      new RegExp(`${escapeRegExp(filename)}:\\d+:\\d+(?::\\d+)?`, "g"),
      "<location>"
    );
  }

  return sanitized.replaceAll(
    /\bat\s+([^\s()]+?):\d+:\d+(?::\d+)?/g,
    (match, location: string) =>
      isLocationToken(location) ? "at <location>" : match
  );
}

function isStackFrameLine(line: string) {
  const trimmed = line.trimStart();

  if (!trimmed.startsWith("at ") || !/:\d+:\d+(?::\d+)?\)?$/.test(trimmed)) {
    return false;
  }

  return (
    /\([^()]*:\d+:\d+(?::\d+)?\)$/.test(trimmed) ||
    /(?:^|\s|<)(?:[^\s()]*[./\\][^\s()]*|<anonymous>):\d+:/.test(trimmed)
  );
}

function isLocationToken(token: string) {
  return (
    token.includes("/") ||
    token.includes("\\") ||
    /\.[A-Za-z][A-Za-z0-9]*$/.test(token)
  );
}

function escapeRegExp(text: string) {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function capText(text: string, maxBytes: number) {
  if (Buffer.byteLength(text, "utf-8") <= maxBytes) {
    return { text, truncated: false };
  }

  const markerBytes = Buffer.byteLength(TRUNCATION_MARKER, "utf-8");
  const budget = Math.max(0, maxBytes - markerBytes);
  let bytes = 0;
  let end = 0;

  for (const character of text) {
    const size = Buffer.byteLength(character, "utf-8");

    if (bytes + size > budget) {
      break;
    }

    bytes += size;
    end += character.length;
  }

  return {
    text: `${text.slice(0, end)}${TRUNCATION_MARKER}`,
    truncated: true,
  };
}

function invalidCharacter(message: string) {
  const error = new Error(message);

  error.name = "InvalidCharacterError";

  return error;
}

/** 与 Web 平台一致的宽松 base64 解码；非法字符 / 填充 / 超限失败关闭。 */
function decodeBase64(value: string) {
  const input = String(value);

  if (input.length > MAX_BASE64_INPUT_BYTES) {
    throw invalidCharacter("The string to be decoded is too long.");
  }

  let cleaned = input.replaceAll(/[\t\n\f\r ]/g, "");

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
  const decoded = Buffer.from(padded, "base64");

  if (decoded.length > MAX_BASE64_OUTPUT_BYTES) {
    throw invalidCharacter("The decoded output is too long.");
  }

  return decoded.toString("binary");
}

/** 与 Web 平台一致的 base64 编码；拒绝超出字节范围（> 0xff）或超长的码元。 */
function encodeBase64(value: string) {
  const input = String(value);

  if (input.length > MAX_BASE64_INPUT_BYTES) {
    throw invalidCharacter("The string to be encoded is too long.");
  }

  const bytes = new Uint8Array(input.length);

  for (let index = 0; index < input.length; index++) {
    const code = input.charCodeAt(index);

    if (code > 0xff) {
      throw invalidCharacter("Invalid character");
    }

    bytes[index] = code;
  }

  const encoded = Buffer.from(bytes).toString("base64");

  if (encoded.length > MAX_BASE64_OUTPUT_BYTES) {
    throw invalidCharacter("The encoded output is too long.");
  }

  return encoded;
}
