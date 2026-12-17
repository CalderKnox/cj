import vm from "node:vm";

const DEFAULT_TIMEOUT_MS = 1000;

type FixtureTimeout = number | { readonly timeoutMs?: number };

function resolveTimeout(options?: FixtureTimeout) {
  const timeoutMs =
    typeof options === "number"
      ? options
      : (options?.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError("timeoutMs must be a positive integer");
  }

  return timeoutMs;
}

/** 归一生成源码中的空白，供文本断言使用。 */
export function normalize(code: string) {
  return code.replaceAll(/\s+/g, " ").trim();
}

/** 在独立上下文执行可信夹具并记录结果或异常类型。 */
export function execute(code: string, timeout?: FixtureTimeout) {
  return executeWithGlobals(code, {}, timeout);
}

/** 在独立上下文执行可信夹具并记录结果或异常类型。 */
export function executeWithGlobals(
  code: string,
  globals: vm.Context = {},
  timeout?: FixtureTimeout
) {
  const timeoutMs = resolveTimeout(timeout);

  try {
    return {
      ok: true,
      value: vm.runInNewContext(code, globals, { timeout: timeoutMs }),
    };
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
  } catch (error) {
    return { ok: false, error: errorDetails(error).name };
  }
}

/** 限时执行可信脚本夹具。 */
export function run(code: string, timeout?: FixtureTimeout) {
  return vm.runInNewContext(code, {}, { timeout: resolveTimeout(timeout) });
}

/** 记录限时执行的结果或异常名称和消息。 */
export function runOutcome(code: string, timeout?: FixtureTimeout) {
  const timeoutMs = resolveTimeout(timeout);

  try {
    return { ok: true, value: run(code, timeoutMs) };
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
  } catch (error) {
    const details = errorDetails(error);

    return { ok: false, error: `${details.name}:${details.message}` };
  }
}

/** 记录脚本正常或异常完成值。 */
export function observe(code: string, timeout?: FixtureTimeout) {
  const timeoutMs = resolveTimeout(timeout);

  try {
    return {
      status: "normal",
      value: vm.runInNewContext(code, {}, { timeout: timeoutMs }),
    };
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
  } catch (error) {
    return {
      status: "throw",
      value: errorDetails(error).message,
    };
  }
}

/** 在同一上下文中执行夹具并读取指定表达式。 */
export function evaluateExpression(
  code: string,
  expression: string,
  timeout?: FixtureTimeout
) {
  return run(`(() => { ${code}; return (${expression}); })()`, timeout);
}

/** 执行可信脚本并收集 console.log 输出。 */
export function captureLogs(code: string, timeout?: FixtureTimeout) {
  const lines: string[] = [];
  const sandbox = {
    console: {
      log(...args: unknown[]) {
        lines.push(args.map(String).join(" "));
      },
    },
  };

  vm.runInNewContext(code, sandbox, { timeout: resolveTimeout(timeout) });

  return lines;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function errorDetails(error: unknown) {
  if (typeof error === "object" && error !== null) {
    let name: string | undefined;
    let message: string | undefined;

    try {
      if ("name" in error) {
        const value: unknown = Reflect.get(error, "name");

        if (typeof value === "string" && value.length > 0) {
          name = value;
        }
      }

      if ("message" in error) {
        const value: unknown = Reflect.get(error, "message");

        if (typeof value === "string") {
          message = value;
        }
      }
    } catch {
      name = undefined;
      message = undefined;
    }

    return {
      name: name ?? "Error",
      message: message ?? safeString(error),
    };
  }

  if (typeof error === "string") {
    return { name: "Error", message: error };
  }

  return { name: "Error", message: safeString(error) };
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function safeString(value: unknown) {
  try {
    return String(value);
  } catch {
    return "[unprintable]";
  }
}
