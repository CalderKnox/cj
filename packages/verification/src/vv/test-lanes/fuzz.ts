import { truncate } from "../harness/stable.js";
import type { LaneFinding } from "../lanes.js";
import {
  resolveSeedMatrix,
  saveFailureArtifact,
  shrinkProgram,
} from "./failure-evidence.js";
import type { FailureArtifact } from "./failure-evidence.js";
import { generatePrograms } from "./generators.js";
import type { TestLane, TestLaneContext } from "./helpers.js";
import { compareBehavior } from "./helpers.js";

interface FuzzFailure {
  readonly seed: number;
  readonly caseIndex: number;
  readonly kind: string;
  readonly message: string;
  readonly original: string;
  readonly shrinking: (candidate: string) => Promise<boolean>;
}

/** 模糊测试：seeded 随机程序 + 去混淆 + 差分执行。 */
export const fuzzLane = {
  id: "test/fuzz",
  label: "模糊测试",
  category: "test",
  async run(ctx: TestLaneContext) {
    const { cases, seed, seedMatrix } = ctx.config.test.fuzz;
    const configuredCases = cases;
    const validCases =
      typeof configuredCases === "number" &&
      Number.isFinite(configuredCases) &&
      Number.isInteger(configuredCases) &&
      configuredCases >= 1;
    const validSeed =
      typeof seed === "number" &&
      Number.isFinite(seed) &&
      Number.isInteger(seed) &&
      seed >= 0;
    const matrix = resolveSeedMatrix(seed, seedMatrix);
    const validSeeds =
      validSeed &&
      matrix.invalidIndex < 0 &&
      !matrix.duplicate &&
      matrix.seeds.length > 0;
    const findings: LaneFinding[] = [];
    let matched = 0;
    let mismatched = 0;
    let transformErrors = 0;
    let parseErrors = 0;

    if (!validCases) {
      findings.push({
        severity: "error",
        code: "fuzz-invalid-cases",
        message: `fuzz.cases 必须是正整数: ${String(configuredCases)}`,
      });
    }

    if (!validSeed) {
      findings.push({
        severity: "error",
        code: "fuzz-invalid-seed",
        message: `fuzz.seed 必须是有限非负整数: ${String(seed)}`,
      });
    }

    if (validSeed && matrix.invalidIndex >= 0) {
      findings.push({
        severity: "error",
        code: "fuzz-invalid-seed-matrix",
        message: `fuzz.seedMatrix[${matrix.invalidIndex}] 必须是有限非负整数: ${String(matrix.seeds[matrix.invalidIndex])}`,
      });
    }

    if (validSeed && matrix.duplicate) {
      findings.push({
        severity: "error",
        code: "fuzz-duplicate-seed",
        message: "fuzz.seedMatrix 不能包含重复 seed",
      });
    }

    const seeds = validSeeds ? matrix.seeds : [];
    const programs = validCases
      ? seeds.map((entrySeed) =>
          generatePrograms({ count: configuredCases, seed: entrySeed })
        )
      : [];
    const totalPrograms = programs.reduce(
      (sum, entries) => sum + entries.length,
      0
    );

    if (
      validCases &&
      validSeeds &&
      totalPrograms !== seeds.length * configuredCases
    ) {
      findings.push({
        severity: "error",
        code: "fuzz-program-count-mismatch",
        message: `生成程序数 ${totalPrograms} 与配置 ${seeds.length}×${configuredCases} 不一致`,
      });
    }

    if (validCases && validSeeds && totalPrograms === 0) {
      findings.push({
        severity: "error",
        code: "fuzz-no-programs",
        message: "模糊测试没有生成任何程序",
      });
    }

    let executed = 0;
    let failures = 0;
    const skipped = 0;

    for (const [seedIndex, entrySeed] of seeds.entries()) {
      const entries = programs[seedIndex] ?? [];

      for (const [index, code] of entries.entries()) {
        executed++;
        const caseId = `fuzz/${entrySeed}/${index}`;
        const fresh = await ctx.transforms.fresh(
          { id: caseId, code, options: {} },
          code
        );

        if (!fresh.ok) {
          transformErrors++;
          failures++;
          await recordFuzzFailure(ctx, findings, {
            seed: entrySeed,
            caseIndex: index,
            kind: "fuzz-transform-error",
            message: fresh.error?.message ?? "transform failed",
            original: code,
            shrinking: async (candidate) => {
              const parsed = ctx.analyze(candidate, {});

              if (!parsed.parse.ok) {
                return false;
              }

              const next = await ctx.transforms.fresh(
                { id: "fuzz/shrink", code: candidate, options: {} },
                candidate
              );

              return !next.ok;
            },
          });
          continue;
        }

        const parsed = ctx.analyze(fresh.output, {});

        if (!parsed.parse.ok) {
          parseErrors++;
          failures++;
          await recordFuzzFailure(ctx, findings, {
            seed: entrySeed,
            caseIndex: index,
            kind: "fuzz-parse-error",
            message: parsed.parse.error.message,
            original: code,
            shrinking: async (candidate) => {
              const next = await ctx.transforms.fresh(
                { id: "fuzz/shrink", code: candidate, options: {} },
                candidate
              );

              if (!next.ok) {
                return false;
              }

              return !ctx.analyze(next.output, {}).parse.ok;
            },
          });
          continue;
        }

        const comparison = compareBehavior(
          ctx,
          code,
          fresh.output,
          `fuzz-${entrySeed}-${index}.js`
        );

        if (comparison.comparable && comparison.matched) {
          matched++;
          continue;
        }

        mismatched++;
        failures++;
        await recordFuzzFailure(ctx, findings, {
          seed: entrySeed,
          caseIndex: index,
          kind: comparison.comparable ? "fuzz-mismatch" : "fuzz-truncated",
          message: "随机程序在去混淆后行为不一致",
          original: code,
          shrinking: async (candidate) => {
            const next = await ctx.transforms.fresh(
              { id: "fuzz/shrink", code: candidate, options: {} },
              candidate
            );

            if (!next.ok || !ctx.analyze(next.output, {}).parse.ok) {
              return false;
            }

            const nextComparison = compareBehavior(
              ctx,
              candidate,
              next.output,
              "fuzz-shrink.js"
            );

            return nextComparison.comparable && !nextComparison.matched;
          },
        });
      }
    }

    const expectedCases =
      validCases && validSeeds ? seeds.length * configuredCases : 0;
    const coverageOk =
      validCases &&
      validSeeds &&
      expectedCases > 0 &&
      totalPrograms === expectedCases &&
      executed === expectedCases;

    return {
      status:
        findings.length > 0 ||
        mismatched > 0 ||
        transformErrors > 0 ||
        parseErrors > 0 ||
        !coverageOk
          ? "fail"
          : "pass",
      summary: {
        seed,
        seeds: [...seeds],
        seedMatrix: [...seeds],
        programs: totalPrograms,
        configuredCases,
        cases: executed,
        executed,
        skipped,
        matched,
        mismatched,
        transformErrors,
        parseErrors,
        failures,
        coverageOk,
      },
      findings,
    };
  },
} satisfies TestLane;

async function recordFuzzFailure(
  ctx: TestLaneContext,
  findings: LaneFinding[],
  failure: FuzzFailure
) {
  const shrunken = await shrinkProgram(failure.original, failure.shrinking);
  const minimalCorpus = [shrunken.minimal];
  const artifact: FailureArtifact = {
    schemaVersion: 1,
    family: "fuzz",
    seed: failure.seed,
    caseIndex: failure.caseIndex,
    kind: failure.kind,
    message: failure.message,
    original: failure.original,
    minimalCorpus,
    shrinkPath: shrunken.shrinkPath,
    shrinks: shrunken.shrinks,
  };
  let evidencePath: string | null = null;

  if (typeof ctx.cwd === "string" && ctx.cwd.length > 0) {
    try {
      evidencePath = saveFailureArtifact({
        cwd: ctx.cwd,
        artifact,
      }).relativePath;
    } catch (error) {
      findings.push({
        severity: "error",
        code: "fuzz-failure-evidence",
        message: `无法保存 fuzz 失败证据: ${error instanceof Error ? error.message : String(error)}`,
        evidence: {
          seed: failure.seed,
          caseIndex: failure.caseIndex,
          kind: failure.kind,
        },
      });
    }
  }

  const evidence = {
    seed: failure.seed,
    caseIndex: failure.caseIndex,
    shrinkPath: shrunken.shrinkPath,
    minimalCorpus: minimalCorpus.map((entry) => truncate(entry, 1000)),
    evidencePath,
  };

  if (failure.kind === "fuzz-mismatch") {
    findings.push({
      severity: "error",
      code: failure.kind,
      file: `fuzz/${failure.seed}/${failure.caseIndex}`,
      message: failure.message,
      evidence: {
        ...evidence,
        code: truncate(failure.original, 2000),
      },
    });
    return;
  }

  if (failure.kind === "fuzz-truncated") {
    findings.push({
      severity: "error",
      code: failure.kind,
      file: `fuzz/${failure.seed}/${failure.caseIndex}`,
      message: failure.message,
      evidence: {
        ...evidence,
        code: truncate(failure.original, 2000),
      },
    });
    return;
  }

  findings.push({
    severity: "error",
    code: failure.kind,
    file: `fuzz/${failure.seed}/${failure.caseIndex}`,
    message: failure.message,
    evidence: {
      ...evidence,
      code: truncate(failure.original, 1500),
    },
  });
}
