import { truncate } from "../harness/stable.js";
import type { LaneFinding } from "../lanes.js";
import type { StageContext } from "../stages/helpers.js";
import { generatePrograms } from "../test-lanes/generators.js";
import { compareBehavior, executionSnapshot } from "../test-lanes/helpers.js";

/**
 * 概率统计驱动的统计验证：
 * - seeded 随机程序样本的差分通过率，用 Wilson 95% 置信区间下界裁决；
 * - 重复变换的输出 hash 稳定性。
 */
export const statisticalLane = {
  id: "validate/statistical",
  label: "统计验证",
  category: "validate",
  async run(ctx: StageContext) {
    const { samples, minPassRate, repetitions } =
      ctx.config.validate.statistical;

    const seed = (ctx.config.test.fuzz.seed ^ 0x9e_37_79_b9) >>> 0;
    const programs = generatePrograms({ count: samples, seed });
    const findings: LaneFinding[] = [];
    let passed = 0;
    let failed = 0;

    for (const [index, code] of programs.entries()) {
      const fresh = await ctx.transforms.fresh(
        { id: `statistical/${index}`, code, options: {} },
        code
      );

      if (!fresh.ok) {
        failed++;
        findings.push({
          severity: "error",
          code: "statistical-transform-error",
          file: `statistical/${index}`,
          message: fresh.error.message,
          evidence: { code: truncate(code, 1000) },
        });
        continue;
      }

      const comparison = compareBehavior(
        ctx,
        code,
        fresh.output,
        `statistical-${index}.js`
      );

      if (comparison.comparable && comparison.matched) {
        passed++;
      } else {
        failed++;
        findings.push({
          severity: "error",
          code: comparison.comparable
            ? "statistical-mismatch"
            : "statistical-truncated",
          file: `statistical/${index}`,
          message: "统计样本中出现行为不一致",
          evidence: {
            code: truncate(code, 1500),
            original: executionSnapshot(comparison.original),
            transformed: executionSnapshot(comparison.transformed),
          },
        });
      }
    }

    const passRate = samples > 0 ? passed / samples : 0;
    const lowerBound = wilsonLower(passed, samples, 1.96);
    const intervalOk = lowerBound >= minPassRate;
    const coverageOk = samples > 0 && programs.length === samples;
    const repetitionsOk = repetitions >= 2;

    if (!coverageOk) {
      findings.push({
        severity: "error",
        code: "statistical-insufficient-samples",
        message: `统计验证样本数 ${programs.length} 与配置 samples=${samples} 不一致`,
      });
    }

    if (!repetitionsOk) {
      findings.push({
        severity: "error",
        code: "statistical-insufficient-repetitions",
        message: `重复次数 ${repetitions} 低于最低要求 2`,
      });
    }

    const repeatCases = ctx.cases
      .filter(
        (testCase) =>
          testCase.capabilities?.differential !== false &&
          !testCase.options?.sandbox
      )
      .slice(0, 3);

    const unstable = [];

    if (repeatCases.length === 0) {
      findings.push({
        severity: "error",
        code: "statistical-no-repeat-cases",
        message: "统计验证没有可用于重复稳定性校验的用例",
      });
    }

    for (const testCase of repeatCases) {
      const hashes = new Set<string>();
      let repeatFailed = false;

      for (let index = 0; index < repetitions; index++) {
        const fresh = await ctx.transforms.fresh(testCase);

        if (!fresh.ok) {
          repeatFailed = true;
          findings.push({
            severity: "error",
            code: "statistical-repeat-error",
            file: testCase.id,
            message: `重复变换失败: ${fresh.error.message}`,
          });
          break;
        }

        hashes.add(fresh.outputHash);
      }

      if (repeatFailed || hashes.size !== 1) {
        unstable.push(testCase.id);
      }
    }

    for (const id of unstable) {
      findings.push({
        severity: "error",
        code: "statistical-unstable-output",
        file: id,
        message: `重复 ${repetitions} 次变换的输出 hash 不稳定`,
      });
    }

    return {
      status:
        failed > 0 ||
        !intervalOk ||
        !coverageOk ||
        !repetitionsOk ||
        repeatCases.length === 0 ||
        unstable.length > 0
          ? "fail"
          : "pass",
      summary: {
        seed,
        samples,
        passed,
        failed,
        passRate: roundRatio(passRate),
        lowerBound: roundRatio(lowerBound),
        minPassRate,
        intervalOk,
        coverageOk,
        repetitions,
        repetitionsOk,
        stableCases: repeatCases.length - unstable.length,
        unstableCases: unstable.length,
      },
      findings,
    };
  },
};

function wilsonLower(passed: number, total: number, z: number) {
  if (total === 0) {
    return 0;
  }

  const p = passed / total;
  const denominator = 1 + (z * z) / total;
  const centre = p + (z * z) / (2 * total);
  const margin = z * Math.sqrt((p * (1 - p) + (z * z) / (4 * total)) / total);

  return Math.max(0, (centre - margin) / denominator);
}

function roundRatio(value: number) {
  return Math.round(value * 10_000) / 10_000;
}
