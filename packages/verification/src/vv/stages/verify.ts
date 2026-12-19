import { execute } from "../harness/execute.js";
import { stableStringify, truncate } from "../harness/stable.js";
import { emptyLaneRun, laneHasFailures, runLaneSet } from "../lanes.js";
import type { Lane } from "../lanes.js";
import { VALIDATE_LANES } from "../validate/index.js";
import { analyzeSource, fail, pass, skip, summarizeChecks } from "./helpers.js";
import type {
  CheckRecord,
  SemanticSummary,
  StageContext,
  TestCase,
  ValidationSummary,
  VerifyCaseRecord,
} from "./helpers.js";

/** 一次隔离执行的返回值。 */
type ExecutionResult = ReturnType<typeof execute>;

/**
 * 验证（Verification）
 *
 * 回答“是否正确地构建了系统”：
 * - 差分语义：原程序与去混淆程序在隔离 vm 中执行指纹一致；
 * - 幂等：deobfuscate(output) === output；
 * - 确定性：同一输入重复变换得到同一输出；
 * - 输出可解析；
 * - directive prologue 结构不变；
 * - 对声明式“有意改变语义”的 case，校验其预期新行为（validation）。
 *
 * 差分样本数不足 minDifferentialCases 时整个阶段失败，避免“没有验证也
 * 算通过”。
 */
export async function runVerify(ctx: StageContext) {
  const config = ctx.config.verify;
  const cases: VerifyCaseRecord[] = [];

  const semantic: SemanticSummary = {
    executed: 0,
    matched: 0,
    mismatched: 0,
    inconclusive: 0,
    declaredSkips: 0,
    nonSemanticSkips: 0,
    empty: 0,
  };

  const validation: ValidationSummary = { checked: 0, passed: 0, failed: 0 };

  for (const testCase of ctx.cases) {
    const checks: CheckRecord[] = [];
    const outcome = await ctx.transforms.get(testCase);

    if (!outcome.ok) {
      checks.push(fail("transform", { error: outcome.error }));
      cases.push({
        id: testCase.id,
        status: "fail",
        inputHash: outcome.inputHash,
        outputHash: null,
        durationMs: outcome.durationMs,
        checks,
      });
      continue;
    }

    const input = analyzeSource(ctx, testCase.code, testCase.options);
    const output = analyzeSource(ctx, outcome.output, testCase.options);

    if (config.parseOutput) {
      checks.push(
        output.parse.ok
          ? pass("parse-output")
          : fail("parse-output", { error: output.parse.error })
      );
    }

    if (config.directives) {
      if (!input.parse.ok || !output.parse.ok) {
        checks.push(skip("directives", "input-or-output-unparseable"));
      } else {
        const before = stableStringify(input.directives);
        const after = stableStringify(output.directives);
        checks.push(
          before === after
            ? pass("directives")
            : fail("directives", {
                before: directiveValue(input.directives),
                after: directiveValue(output.directives),
              })
        );
      }
    }

    if (config.deterministic) {
      const fresh = await ctx.transforms.fresh(testCase);

      if (fresh.ok) {
        checks.push(
          fresh.outputHash === outcome.outputHash
            ? pass("deterministic")
            : fail("deterministic", {
                firstHash: outcome.outputHash,
                secondHash: fresh.outputHash,
              })
        );
      } else {
        checks.push(fail("deterministic", { error: fresh.error }));
      }
    }

    if (config.idempotent) {
      const second = await ctx.transforms.fresh(testCase, outcome.output);

      if (second.ok) {
        checks.push(
          second.output === outcome.output
            ? pass("idempotent")
            : fail("idempotent", {
                firstHash: outcome.outputHash,
                secondHash: second.outputHash,
                outputPreview: truncate(outcome.output, 2000),
                secondPreview: truncate(second.output, 2000),
              })
        );
      } else {
        checks.push(fail("idempotent", { error: second.error }));
      }
    }

    const execOptions = executionOptions(ctx.config.execute, testCase);
    const runnable = testCase.capabilities?.differential !== false;
    const expectedDivergence =
      testCase.capabilities?.expectedDivergence === true;

    if (config.differential && runnable) {
      const original = execute(testCase.code, execOptions);
      const transformed = execute(outcome.output, execOptions);
      const comparison = comparisonOf(original, transformed);
      const comparable = comparison.comparable;

      if (
        comparable &&
        original.ok &&
        transformed.ok &&
        original.value === "undefined" &&
        transformed.value === "undefined" &&
        original.logs.length === 0 &&
        transformed.logs.length === 0
      ) {
        semantic.empty++;
      }

      const matched =
        comparable && original.fingerprint === transformed.fingerprint;

      semantic.executed++;

      if (!comparable) {
        semantic.inconclusive++;
      } else if (matched) {
        semantic.matched++;
      } else {
        semantic.mismatched++;
      }

      checks.push(
        comparable
          ? matched
            ? pass("differential")
            : fail("differential", {
                original: snapshot(original),
                transformed: snapshot(transformed),
                inputHash: outcome.inputHash,
                outputHash: outcome.outputHash,
              })
          : fail("differential", {
              reason: comparison.reason,
              original: snapshot(original),
              transformed: snapshot(transformed),
              inputHash: outcome.inputHash,
              outputHash: outcome.outputHash,
            })
      );
    } else if (config.differential && expectedDivergence) {
      const original = execute(testCase.code, execOptions);
      const transformed = execute(outcome.output, execOptions);
      const comparison = comparisonOf(original, transformed);
      const comparable = comparison.comparable;

      semantic.executed++;

      if (!comparable) {
        semantic.inconclusive++;
        checks.push(
          fail("differential", {
            reason: comparison.reason,
            expectedDivergence: true,
            original: snapshot(original),
            transformed: snapshot(transformed),
            inputHash: outcome.inputHash,
            outputHash: outcome.outputHash,
          })
        );
      } else if (original.fingerprint === transformed.fingerprint) {
        semantic.mismatched++;
        checks.push(
          fail("differential", {
            reason: "expected-divergence-not-observed",
            original: snapshot(original),
            transformed: snapshot(transformed),
            inputHash: outcome.inputHash,
            outputHash: outcome.outputHash,
          })
        );
      } else {
        semantic.matched++;
        checks.push(
          pass("differential", {
            expectedDivergence: true,
            original: snapshot(original),
            transformed: snapshot(transformed),
          })
        );
      }
    } else if (config.differential) {
      if (testCase.kind === "semantic") {
        semantic.declaredSkips++;
      } else {
        semantic.nonSemanticSkips = (semantic.nonSemanticSkips ?? 0) + 1;
      }
      checks.push(
        skip(
          "differential",
          testCase.capabilities?.differentialReason ?? "declared-not-executable"
        )
      );
    }

    if (testCase.expected) {
      const transformed = execute(outcome.output, execOptions);
      const expectedValue = testCase.expected.value;

      const matched =
        !transformed.truncated &&
        expectedValue !== undefined &&
        transformed.value === expectedValue;

      validation.checked++;

      if (matched) {
        validation.passed++;
      } else {
        validation.failed++;
      }

      const value = transformed.value;
      const behavior =
        value === undefined
          ? pass("expected-behavior", {})
          : pass("expected-behavior", { value });

      checks.push(
        matched
          ? behavior
          : fail("expected-behavior", {
              expected: expectedValue ?? null,
              actual: snapshot(transformed),
            })
      );
    }

    cases.push({
      id: testCase.id,
      status: checks.some((record) => record.status === "fail")
        ? "fail"
        : "pass",
      inputHash: outcome.inputHash,
      outputHash: outcome.outputHash,
      durationMs: outcome.durationMs,
      checks,
    });
  }

  const checkSummary = summarizeChecks(cases);
  const failed = cases.filter((testCase) => testCase.status === "fail").length;
  const minDifferentialCases = config.minDifferentialCases;
  const validMinimum =
    Number.isInteger(minDifferentialCases) && minDifferentialCases > 0;
  const coverageOk = validMinimum && semantic.executed >= minDifferentialCases;

  const validateEnabled = ctx.config.validate?.enabled !== false;
  const validateLanes = ctx.config.validate?.lanes ?? [];
  const validateRun = validateEnabled
    ? await runLaneSet(
        // SAFETY: validate lanes share the same run context; their inferred
        // literal result types widen severity to string, which defeats the
        // generic Lane check without changing runtime behavior.
        VALIDATE_LANES as readonly Lane<StageContext>[],
        ctx,
        {
          enabled: validateLanes,
        }
      )
    : emptyLaneRun();

  const validateOk =
    !validateEnabled ||
    (validateLanes.length > 0 && !laneHasFailures(validateRun.summary));

  return {
    status: failed > 0 || !coverageOk || !validateOk ? "fail" : "pass",
    cases,
    semantic,
    validation,
    validations: validateRun.lanes,
    coverage: {
      executed: semantic.executed,
      required: minDifferentialCases,
      validMinimum,
      ok: coverageOk,
    },
    differential: {
      planned: cases.length,
      executed: semantic.executed,
      skipped: semantic.declaredSkips + (semantic.nonSemanticSkips ?? 0),
      empty: semantic.empty,
      coverage: {
        executed: semantic.executed,
        required: minDifferentialCases,
        validMinimum,
        ok: coverageOk,
      },
    },
    summary: {
      total: cases.length,
      passed: cases.length - failed,
      failed,
      skipped: semantic.declaredSkips + (semantic.nonSemanticSkips ?? 0),
      checks: checkSummary.totals,
      checksByName: checkSummary.byName,
      validations: {
        ...validateRun.summary,
        enabled: validateEnabled,
        configured: validateLanes.length,
        missingLanes: validateRun.missing,
      },
    },
  };
}

/** 把可空 directive 记录转换成可写入证据的普通对象。 */
function directiveValue(
  directives: readonly { kind: string; values: string[] }[] | null
) {
  return directives === null
    ? null
    : directives.map((entry) => ({ kind: entry.kind, values: entry.values }));
}

function executionOptions(
  executeConfig: StageContext["config"]["execute"],
  testCase: TestCase
) {
  return {
    timeoutMs: executeConfig.timeoutMs,
    maxDepth: executeConfig.maxDepth,
    maxEntries: executeConfig.maxEntries,
    filename: `${testCase.id.replaceAll(/[^\w.-]+/g, "_")}.js`,
  };
}

function comparisonOf(original: ExecutionResult, transformed: ExecutionResult) {
  const timedOut = original.timedOut || transformed.timedOut;
  const truncated = original.truncated || transformed.truncated;

  return {
    comparable: !timedOut && !truncated,
    reason: timedOut
      ? "comparison-timeout"
      : truncated
        ? "comparison-truncated"
        : null,
  };
}

function snapshot(result: ExecutionResult) {
  return {
    ok: result.ok,
    timedOut: result.timedOut,
    truncated: result.truncated,
    value: result.ok ? truncate(result.value, 2000) : null,
    error: result.error ?? null,
    logs: result.logs.slice(0, 20).map((entry) => truncate(entry, 500)),
  };
}
