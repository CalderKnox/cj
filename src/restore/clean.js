import { lintCleanOutput, summarizeLint } from "../utils/output-lint.js";
import { restoreProgram } from "./restore.js";

/** 底线：封闭运行时验证至少要重放两次才能声明稳定性。 */
const MIN_REPLAYS = 2;

/**
 * 一站式的 fail-closed bundle 清理入口。
 *
 * 与直接调用 `restoreProgram()` 的差别：
 * - 调用方**无法**关闭底线：永远 `strict: true` / `verify: true`，
 *   `replays` 至少为 2；
 * - 等价验证通过后还要通过差分 oxlint 门禁（正确性规则 + 输入差分预算）；
 *   任何新引入诊断或 oxlint 不可用都回退原始输入。
 *
 * 被强制修正的选项不会静默丢弃：记录在 `audit.clean.overrides` 中。
 * 其余选项原样透传给 `restoreProgram()`，并保留其全部 fail-closed 语义。
 * lint 结果写入 `audit.clean.lint`。
 *
 * @param {string} code
 * @param {{
 *   sourceType?: "script" | "module" | "unambiguous",
 *   transforms?: object,
 *   maxPasses?: number,
 *   maxRounds?: number,
 *   runtime?: "quickjs",
 *   profile?: string,
 *   seed?: number | string,
 *   clock?: object,
 *   limits?: object,
 *   filename?: string,
 *   strict?: boolean,
 *   verify?: boolean,
 *   replays?: number,
 * }} [options]
 * @returns {Promise<{
 *   code: string,
 *   changed: boolean,
 *   audit: object,
 * }>}
 */
export async function cleanBundle(code, options = {}) {
  if (typeof code !== "string") {
    throw new TypeError("cleanBundle() expects source code as a string");
  }

  const overrides = [];

  if (options.strict === false) {
    overrides.push({ option: "strict", requested: false, applied: true });
  }

  if (options.verify === false) {
    overrides.push({ option: "verify", requested: false, applied: true });
  }

  let replays = MIN_REPLAYS;

  if (options.replays !== undefined) {
    const requested = options.replays;

    if (Number.isInteger(requested) && requested >= MIN_REPLAYS) {
      replays = requested;
    }

    if (requested !== replays) {
      overrides.push({ option: "replays", requested, applied: replays });
    }
  }

  const result = await restoreProgram(code, {
    ...options,
    strict: true,
    verify: true,
    replays,
  });

  const clean = {
    profile: "strict",
    replays,
    verification: "required",
    strict: true,
    overrides,
  };

  if (result.audit.status !== "verified") {
    return {
      code: result.code,
      changed: result.changed,
      audit: { ...result.audit, mode: "clean", clean },
    };
  }

  const lint = lintCleanOutput(code, result.code);
  clean.lint = summarizeLint(lint);

  if (lint.status !== "pass") {
    const rejection =
      lint.status === "unavailable"
        ? {
            code: "output-lint-unavailable",
            check: "lint",
            message: lint.error?.message ?? "oxlint is unavailable",
          }
        : {
            code: "output-lint",
            check: "lint",
            message: `output has ${lint.introduced.length} introduced lint diagnostic(s)`,
          };

    return {
      code,
      changed: false,
      audit: {
        ...result.audit,
        status: "reverted",
        rejection,
        outputHash: result.audit.inputHash,
        guarantees: [],
        mode: "clean",
        clean,
      },
    };
  }

  return {
    code: result.code,
    changed: result.changed,
    audit: {
      ...result.audit,
      mode: "clean",
      clean,
    },
  };
}
