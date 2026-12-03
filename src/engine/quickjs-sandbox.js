import { createQuickJSVM, loadQuickJSWasm } from "../utils/quickjs-wasi.js";

const DEFAULT_LIMITS = {
  timeoutMs: 1000,
  memoryLimitBytes: 8 * 1024 * 1024,
  maxStackSizeBytes: 512 * 1024,
  maxStringLength: 10_000,
  maxSourceLength: 50_000,
  // 前导重放需要容纳较大的字符串表（sojson 约 100 KB）。
  maxReplaySourceLength: 262_144,
  maxReplayExecutions: 48,
  maxReplayTotalBytes: 8 * 1024 * 1024,
  // verified clean 会强制为 true：普通解码器也在两个全新 VM 中各执行一次。
  doubleRunDirect: false,
};

export { loadQuickJSWasm };

/**
 * 创建一个受资源限制的 QuickJS 沙箱。
 *
 * `quickjs-wasi` 的 VM 创建是异步的，而 Babel pass 是同步的；因此执行被
 * 拆成两步：
 *
 * 1. `prepare(sources)`：异步为每个候选源码创建独立 VM 并执行；
 * 2. `prepareReplays(sources)`：同一源码在两个全新 VM 中各执行一次，只有
 *    两次结果完全一致（`Object.is`）才接受；任一失败 / 超时 / 非原始值 /
 *    结果不一致都缓存为拒绝；
 * 3. `evaluate(source)`：同步读取预计算结果。
 *
 * 每次执行都使用独立的 VM，只暴露标准 JS 内建对象以及最小化的
 * atob / btoa；没有网络、文件、定时器、process 等宿主能力。
 *
 * @param {object} [options]
 * @returns {Promise<{
 *   limits: object,
 *   prepare(sources: Iterable<string>): Promise<void>,
 *   prepareReplays(sources: Iterable<string>): Promise<void>,
 *   evaluate(source: string): { ok: boolean, value?: unknown, error?: object },
 * }>}
 */
export async function createQuickJSSandbox(options = {}) {
  const limits = { ...DEFAULT_LIMITS, ...options };
  const cache = new Map();
  let replayExecutions = 0;
  let replayBytes = 0;
  const stats = {
    direct: { sources: 0, executions: 0, bytes: 0, failed: 0 },
    replay: { sources: 0, executions: 0, bytes: 0, failed: 0, refused: 0 },
    doubleRun: { checked: 0, agreed: 0, mismatched: 0, failed: 0 },
  };

  return {
    limits,

    /** 执行证据快照：源码数 / 执行次数 / 字节数 / 双跑一致性 / 预算。 */
    stats() {
      return {
        direct: { ...stats.direct },
        replay: { ...stats.replay },
        doubleRun: { ...stats.doubleRun },
        limits: {
          timeoutMs: limits.timeoutMs,
          memoryLimitBytes: limits.memoryLimitBytes,
          maxStackSizeBytes: limits.maxStackSizeBytes,
          maxStringLength: limits.maxStringLength,
          maxSourceLength: limits.maxSourceLength,
          maxReplaySourceLength: limits.maxReplaySourceLength,
          maxReplayExecutions: limits.maxReplayExecutions,
          maxReplayTotalBytes: limits.maxReplayTotalBytes,
          doubleRunDirect: limits.doubleRunDirect === true,
        },
      };
    },

    async prepare(sources) {
      for (const source of new Set(sources)) {
        if (cache.has(source)) {
          continue;
        }

        stats.direct.sources += 1;
        stats.direct.executions += 1;
        stats.direct.bytes += typeof source === "string" ? source.length : 0;

        const outcome = await evaluate(limits, source);

        if (!outcome.ok) {
          stats.direct.failed += 1;
          cache.set(source, outcome);
          continue;
        }

        if (limits.doubleRunDirect !== true) {
          cache.set(source, outcome);
          continue;
        }

        // verified clean：普通解码器也要在两个全新 VM 中各执行一次。
        stats.direct.executions += 1;
        stats.direct.bytes += typeof source === "string" ? source.length : 0;

        const second = await evaluate(limits, source);

        stats.doubleRun.checked += 1;

        if (second.ok && Object.is(second.value, outcome.value)) {
          stats.doubleRun.agreed += 1;
          cache.set(source, outcome);
        } else {
          if (second.ok) {
            stats.doubleRun.mismatched += 1;
          } else {
            stats.doubleRun.failed += 1;
          }

          cache.set(source, failure("nondeterministic direct decoder"));
        }
      }
    },

    async prepareReplays(sources) {
      for (const source of new Set(sources)) {
        if (cache.has(source)) {
          continue;
        }

        stats.replay.sources += 1;

        const budget = replayBudget(
          limits,
          source,
          replayExecutions,
          replayBytes
        );

        if (!budget.ok) {
          stats.replay.refused += 1;
          cache.set(source, failure(budget.message));
          continue;
        }

        const first = await evaluate(
          limits,
          source,
          limits.maxReplaySourceLength
        );

        replayExecutions += 1;
        replayBytes += source.length;
        stats.replay.executions += 1;
        stats.replay.bytes += source.length;

        if (!first.ok) {
          stats.replay.failed += 1;
          cache.set(source, first);
          continue;
        }

        const second = await evaluate(
          limits,
          source,
          limits.maxReplaySourceLength
        );

        replayExecutions += 1;
        replayBytes += source.length;
        stats.replay.executions += 1;
        stats.replay.bytes += source.length;
        stats.doubleRun.checked += 1;

        if (second.ok && Object.is(second.value, first.value)) {
          stats.doubleRun.agreed += 1;
          cache.set(source, first);
        } else {
          if (second.ok) {
            stats.doubleRun.mismatched += 1;
          } else {
            stats.doubleRun.failed += 1;
          }

          cache.set(source, failure("nondeterministic replay"));
        }
      }
    },

    evaluate(source) {
      return cache.get(source) ?? failure("sandbox result not prepared");
    },
  };
}

function replayBudget(limits, source, executions, bytes) {
  if (typeof source !== "string") {
    return { ok: false, message: "invalid source" };
  }

  if (source.length > limits.maxReplaySourceLength) {
    return { ok: false, message: "replay source too large" };
  }

  if (executions + 2 > limits.maxReplayExecutions) {
    return { ok: false, message: "replay execution budget exceeded" };
  }

  if (bytes + source.length * 2 > limits.maxReplayTotalBytes) {
    return { ok: false, message: "replay byte budget exceeded" };
  }

  return { ok: true, message: null };
}

async function evaluate(
  limits,
  source,
  maxSourceLength = limits.maxSourceLength
) {
  if (typeof source !== "string") {
    return failure("invalid source");
  }

  if (source.length > maxSourceLength) {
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
