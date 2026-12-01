import { getQuickJS } from "quickjs-emscripten";

const DEFAULT_LIMITS = {
  timeoutMs: 1000,
  memoryLimitBytes: 8 * 1024 * 1024,
  maxStackSizeBytes: 512 * 1024,
  maxStringLength: 10_000,
  maxSourceLength: 50_000,
};

let quickJSPromise = null;

/** 只加载一次 WASM 模块；后续所有执行都是同步的。 */
export function loadQuickJS() {
  quickJSPromise ??= getQuickJS();
  return quickJSPromise;
}

/**
 * 创建一个受资源限制的 QuickJS 沙箱。
 *
 * 每次 `evaluate()` 都使用独立的 Runtime / Context，只暴露标准 JS 内建
 * 对象以及最小化的 atob / btoa；没有网络、文件、定时器、process 等宿主
 * 能力。
 *
 * @param {object} [options]
 * @returns {Promise<{ evaluate(source: string): { ok: boolean, value?: unknown, error?: object } }>}
 */
export async function createQuickJSSandbox(options = {}) {
  const QuickJS = await loadQuickJS();
  const limits = { ...DEFAULT_LIMITS, ...options };
  const cache = new Map();

  return {
    limits,
    evaluate(source) {
      if (cache.has(source)) return cache.get(source);

      const outcome = evaluate(QuickJS, source, limits);
      if (cache.size < 500) cache.set(source, outcome);
      return outcome;
    },
  };
}

function evaluate(QuickJS, source, limits) {
  if (typeof source !== "string") {
    return failure("invalid source");
  }
  if (source.length > limits.maxSourceLength) {
    return failure("source too large");
  }

  const runtime = QuickJS.newRuntime();
  let context = null;

  try {
    runtime.setMemoryLimit(limits.memoryLimitBytes);
    runtime.setMaxStackSize(limits.maxStackSizeBytes);

    const deadline = Date.now() + limits.timeoutMs;
    runtime.setInterruptHandler(() => Date.now() >= deadline);

    context = runtime.newContext();
    installBase64Globals(context);

    const result = context.evalCode(source);

    if (result.error) {
      const error = safeDump(context, result.error);
      result.error.dispose();
      return { ok: false, error };
    }

    const value = safeDump(context, result.value);
    result.value.dispose();

    if (!isPrimitive(value)) {
      return failure("non-primitive result");
    }

    if (typeof value === "string" && value.length > limits.maxStringLength) {
      return failure("string result too long");
    }

    return { ok: true, value };
  } catch (error) {
    return failure(error?.message ?? String(error));
  } finally {
    context?.dispose();
    runtime.dispose();
  }
}

/** QuickJS 默认没有 atob/btoa；用宿主的实现补上。 */
function installBase64Globals(context) {
  for (const name of ["atob", "btoa"]) {
    const handle = context.newFunction(name, (inputHandle) => {
      const input = context.getString(inputHandle);

      try {
        const output = name === "atob" ? globalThis.atob(input) : globalThis.btoa(input);
        return context.newString(output);
      } catch (error) {
        throw new Error(error?.message ?? `${name} failed`);
      }
    });

    context.setProp(context.global, name, handle);
    handle.dispose();
  }
}

function safeDump(context, handle) {
  try {
    return context.dump(handle);
  } catch {
    return { name: "Error", message: "unable to dump value" };
  }
}

function isPrimitive(value) {
  return (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  );
}

function failure(message) {
  return { ok: false, error: { name: "SandboxError", message } };
}
