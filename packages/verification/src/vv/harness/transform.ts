import { performance } from "node:perf_hooks";

import type { DeobfuscateOptions } from "@cj/restore/deobfuscate.js";

import { sha256, stableStringify } from "./stable.js";

/** 参与变换的最小 case 形状（完整语料 case 与 check lane 的 case 都满足）。 */
export interface TransformCase {
  readonly id: string;
  readonly code: string;
  readonly options?: DeobfuscateOptions | null;
}

/** 变换成功时的产物与指纹。 */
export interface TransformSuccess {
  ok: true;
  output: string;
  outputHash: string;
  inputHash: string;
  durationMs: number;
}

/** 变换失败时的错误信息与指纹。 */
export interface TransformFailure {
  ok: false;
  error: { name: string; message: string };
  inputHash: string;
  durationMs: number;
  caseId: string | null;
}

/** 单次变换的结果；用 `ok` 判别成功 / 失败。 */
export type TransformOutcome = TransformSuccess | TransformFailure;

/** 变换缓存契约；`fresh()` 刻意绕过缓存用于确定性检查。 */
export interface TransformProvider {
  get: (testCase: TransformCase) => Promise<TransformOutcome>;
  fresh: (testCase: TransformCase, code?: string) => Promise<TransformOutcome>;
}

/** 去混淆入口；V&V 只依赖这一个异步变换函数。 */
export interface TransformDependencies {
  deobfuscateAsync: (
    code: string,
    options?: DeobfuscateOptions
  ) => Promise<string>;
}

/**
 * 去混淆调用缓存。
 *
 * 六个阶段会反复需要同一份变换结果（detect 分析输出、verify 做差分、
 * evaluate 算指标、confirm 重放），这里按“case id + options”缓存 Promise，
 * 保证一次运行内只真正执行一次；`fresh()` 则刻意绕过缓存，用于确定性与
 * 可复现性检查。
 */
export function createTransformCache({
  deobfuscateAsync,
}: TransformDependencies) {
  const cache = new Map<string, Promise<TransformOutcome>>();

  async function run(
    code: string,
    options: DeobfuscateOptions,
    testCase: TransformCase
  ) {
    const started = performance.now();

    try {
      const output = await deobfuscateAsync(code, options);

      const success: TransformSuccess = {
        ok: true,
        output,
        outputHash: sha256(output),
        inputHash: sha256(code),
        durationMs: roundMs(performance.now() - started),
      };

      return success;
    } catch (error) {
      const failure: TransformFailure = {
        ok: false,
        error: {
          name: errorField(error, "name") ?? "Error",
          message: errorField(error, "message") ?? String(error),
        },
        inputHash: sha256(code),
        durationMs: roundMs(performance.now() - started),
        caseId: testCase?.id ?? null,
      };

      return failure;
    }
  }

  const provider: TransformProvider = {
    /** 取缓存结果；同一个 case 的 options 视为不可变。 */
    get(testCase) {
      const key = `${testCase.id}\u0000${stableStringify(testCase.options ?? {})}`;
      const cached = cache.get(key);

      if (cached) {
        return cached;
      }

      const pending = run(testCase.code, testCase.options ?? {}, testCase);
      cache.set(key, pending);

      return pending;
    },

    /** 绕过缓存重新执行，用于确定性与确认阶段的重放。 */
    fresh(testCase, code = testCase.code) {
      return run(code, testCase.options ?? {}, testCase);
    },
  };

  return provider;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function errorField(error: unknown, field: "name" | "message") {
  if (typeof error === "object" && error !== null && field in error) {
    const value: unknown = Reflect.get(error, field);

    return typeof value === "string" ? value : null;
  }

  return null;
}

function roundMs(value: number) {
  return Math.round(value * 1000) / 1000;
}
