import { createQuickJSVM, loadQuickJSWasm } from "../utils/quickjs-wasi.js";

const DEFAULT_LIMITS = {
  timeoutMs: 1000,
  memoryLimitBytes: 8 * 1024 * 1024,
  maxStackSizeBytes: 512 * 1024,
  maxStringLength: 10_000,
  maxSourceLength: 50_000,
};

export { loadQuickJSWasm };

/**
 * 创建一个受资源限制的 QuickJS 沙箱。
 *
 * `quickjs-wasi` 的 VM 创建是异步的，而 Babel pass 是同步的；因此执行被
 * 拆成两步：
 *
 * 1. `prepare(sources)`：异步为每个候选源码创建独立 VM 并执行；
 * 2. `evaluate(source)`：同步读取预计算结果。
 *
 * 每次执行都使用独立的 VM，只暴露标准 JS 内建对象以及最小化的
 * atob / btoa；没有网络、文件、定时器、process 等宿主能力。
 *
 * @param {object} [options]
 * @returns {Promise<{
 *   limits: object,
 *   prepare(sources: Iterable<string>): Promise<void>,
 *   evaluate(source: string): { ok: boolean, value?: unknown, error?: object },
 * }>}
 */
export async function createQuickJSSandbox(options = {}) {
  const limits = { ...DEFAULT_LIMITS, ...options };
  const cache = new Map();

  return {
    limits,

    async prepare(sources) {
      for (const source of new Set(sources)) {
        if (cache.has(source)) {
          continue;
        }

        cache.set(source, await evaluate(limits, source));
      }
    },

    evaluate(source) {
      return cache.get(source) ?? failure("sandbox result not prepared");
    },
  };
}

async function evaluate(limits, source) {
  if (typeof source !== "string") {
    return failure("invalid source");
  }

  if (source.length > limits.maxSourceLength) {
    return failure("source too large");
  }

  const state = { deadline: Number.POSITIVE_INFINITY };
  let vm = null;

  try {
    vm = await createQuickJSVM({
      memoryLimit: limits.memoryLimitBytes,
      maxStackSize: limits.maxStackSizeBytes,
      interruptHandler: () => Date.now() >= state.deadline,
    });

    state.deadline = Date.now() + limits.timeoutMs;
    installBase64Globals(vm);

    const result = vm.evalCode(source, "cj-sandbox.js");
    const value = safeDump(vm, result);
    result.dispose();

    if (!isPrimitive(value)) {
      return failure("non-primitive result");
    }

    if (typeof value === "string" && value.length > limits.maxStringLength) {
      return failure("string result too long");
    }

    return { ok: true, value };
  } catch (error) {
    const message = error?.message ?? String(error);

    try {
      error?.dispose?.();
    } catch (disposeError) {
      void disposeError;
    }

    return failure(message);
  } finally {
    state.deadline = Number.POSITIVE_INFINITY;
    vm?.dispose();
  }
}

/** QuickJS 默认没有 atob/btoa；用宿主的实现补上。 */
function installBase64Globals(vm) {
  for (const name of ["atob", "btoa"]) {
    const handle = vm.newFunction(name, (inputHandle) => {
      const input = inputHandle.toString();

      try {
        const output =
          name === "atob" ? globalThis.atob(input) : globalThis.btoa(input);

        return vm.newString(output);
      } catch (error) {
        throw new Error(error?.message ?? `${name} failed`, { cause: error });
      }
    });

    vm.setProp(vm.global, name, handle);
    handle.dispose();
  }
}

function safeDump(vm, handle) {
  try {
    return vm.dump(handle);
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
