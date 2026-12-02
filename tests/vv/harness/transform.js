import { performance } from "node:perf_hooks";

import { sha256, stableStringify } from "./stable.js";

/**
 * 去混淆调用缓存。
 *
 * 六个阶段会反复需要同一份变换结果（detect 分析输出、verify 做差分、
 * evaluate 算指标、confirm 重放），这里按“case id + options”缓存 Promise，
 * 保证一次运行内只真正执行一次；`fresh()` 则刻意绕过缓存，用于确定性与
 * 可复现性检查。
 *
 * @param {{ deobfuscateAsync: (code: string, options: object) => Promise<string> }} deps
 */
export function createTransformCache({ deobfuscateAsync }) {
  const cache = new Map();

  async function run(code, options, testCase) {
    const started = performance.now();

    try {
      const output = await deobfuscateAsync(code, options);

      return {
        ok: true,
        output,
        outputHash: sha256(output),
        inputHash: sha256(code),
        durationMs: roundMs(performance.now() - started),
      };
    } catch (error) {
      return {
        ok: false,
        error: {
          name: error?.name ?? "Error",
          message: error?.message ?? String(error),
        },
        inputHash: sha256(code),
        durationMs: roundMs(performance.now() - started),
        caseId: testCase?.id ?? null,
      };
    }
  }

  return {
    /** 取缓存结果；同一个 case 的 options 视为不可变。 */
    get(testCase) {
      const key = `${testCase.id}\u0000${stableStringify(testCase.options ?? {})}`;

      if (!cache.has(key)) {
        cache.set(key, run(testCase.code, testCase.options ?? {}, testCase));
      }

      return cache.get(key);
    },

    /** 绕过缓存重新执行，用于确定性与确认阶段的重放。 */
    fresh(testCase, code = testCase.code) {
      return run(code, testCase.options ?? {}, testCase);
    },
  };
}

function roundMs(value) {
  return Math.round(value * 1000) / 1000;
}
