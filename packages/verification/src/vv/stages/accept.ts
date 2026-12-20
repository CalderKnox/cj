import { isProtectedCriterion, isValidIsoDateBoundary } from "../config.js";
import type { WaiverConfig } from "../config.js";
import {
  artifactWorktreeDigestIssues,
  collectBindingEnvironment,
  computeChain,
  computePayloadHash,
  evaluateGitBinding,
  evaluateWorktreeBinding,
  genesisHash,
  manifestBaselinePath,
  manifestConfigBindingIssues,
  validateStageEvidence,
} from "../evidence.js";
import type { ArtifactThreshold } from "../evidence.js";
import { evaluateWorktreeRevalidation } from "../harness/environment.js";
import { stageFile } from "../stage-order.js";
import type { StageName } from "../stage-order.js";
import { requiredRequirementIds } from "./confirm.js";
import type {
  AcceptanceCriterion,
  JsonValue,
  LaneSummary,
  SemanticSummary,
  SeverityCounts,
  StageContext,
  ThresholdSummary,
  ValidationSummary,
} from "./helpers.js";

/** 追加一条验收 criterion 的闭包签名。 */
type AddCriterion = (
  id: string,
  status: "pass" | "fail",
  detail?: JsonValue
) => void;

/** lane 覆盖矩阵的裁决结果。 */
interface LaneCriterion {
  status: "pass" | "fail";
  detail: JsonValue;
}

const REQUIRED = [
  "detect",
  "test",
  "verify",
  "evaluate",
  "confirm",
] as const satisfies readonly StageName[];

/**
 * 验收（Acceptance）
 *
 * 最终裁决：只消费六个阶段的证据，不重新做检测 / 验证。任何一项失败
 * 且没有有效豁免，就输出 REJECTED。退出码由 CLI 映射为 1。
 */
export async function runAccept(ctx: StageContext) {
  const missing = REQUIRED.filter((stage) => !ctx.artifacts[stage]);
  const criteria: AcceptanceCriterion[] = [];

  const add: AddCriterion = (id, status, detail) => {
    const record: AcceptanceCriterion = { id, status };

    if (detail !== undefined) {
      record.detail = detail;
    }

    criteria.push(record);
  };

  add(
    "evidence.complete",
    missing.length === 0 ? "pass" : "fail",
    evidenceValue(missing.length === 0 ? { stages: REQUIRED } : { missing })
  );

  const bindingFailures = bindingIssues(ctx);
  add(
    "evidence.binding",
    bindingFailures.length === 0 ? "pass" : "fail",
    bindingFailures.length === 0 ? undefined : { failures: bindingFailures }
  );

  const chain = computeChain(ctx.artifacts, {
    genesis: genesisHash({
      configHash: ctx.configHash,
      corpusHash: ctx.corpusHash,
      manifest: ctx.manifest ?? null,
    }),
    order: REQUIRED,
  });

  const recordedChain = ctx.artifacts.confirm?.evidence?.chainHash ?? null;

  const stepsMatch =
    chain.steps.length === REQUIRED.length &&
    REQUIRED.every((stage, index) => {
      const step = chain.steps[index];

      return (
        step?.stage === stage &&
        ctx.artifacts[stage]?.evidence?.chainHash === step.chainHash
      );
    });

  add(
    "evidence.chain",
    recordedChain === chain.chainHash && stepsMatch ? "pass" : "fail",
    {
      expected: recordedChain,
      actual: chain.chainHash,
      stepsMatch,
      expectedStages: [...REQUIRED],
      actualStages: chain.steps.map((step) => step.stage),
    }
  );

  const { detect } = ctx.artifacts;
  const detectFindings: Partial<SeverityCounts> =
    detect?.summary?.findings ?? {};
  const detectErrors = detectFindings.error ?? null;
  const detectWarnings = detectFindings.warn ?? null;

  const detectClean =
    detect?.status === "pass" &&
    detectErrors === 0 &&
    (!ctx.config.strict || detectWarnings === 0);

  add(
    "detect.clean",
    detectClean ? "pass" : "fail",
    evidenceValue(
      detect
        ? {
            status: detect.status,
            errors: detectErrors,
            warnings: detectWarnings,
            strict: Boolean(ctx.config.strict),
          }
        : { reason: "detect artifact missing" }
    )
  );

  const { test } = ctx.artifacts;

  const testExecuted = test?.summary?.executed;
  const testPending = test?.summary?.pending;
  const testTodo = test?.summary?.todo;
  const testTotal = test?.summary?.total;
  const testPassed = test?.summary?.passed;
  const testFailed = test?.summary?.failed;

  const testCountsValid =
    isNonNegativeInteger(testTotal) &&
    isNonNegativeInteger(testExecuted) &&
    isNonNegativeInteger(testPassed) &&
    isNonNegativeInteger(testFailed) &&
    isNonNegativeInteger(testPending) &&
    isNonNegativeInteger(testTodo) &&
    testPassed + testFailed === testExecuted &&
    testTotal === testExecuted + testPending + testTodo;

  const testMinTests = ctx.config.test.minTests;

  const testGreen =
    test?.status === "pass" &&
    testCountsValid &&
    testFailed === 0 &&
    testPending === 0 &&
    testTodo === 0 &&
    isNonNegativeInteger(testMinTests) &&
    testMinTests > 0 &&
    testExecuted >= testMinTests;

  add(
    "test.green",
    testGreen ? "pass" : "fail",
    evidenceValue(
      test
        ? {
            status: test.status,
            total: test.summary?.total ?? null,
            executed: test.summary?.executed ?? null,
            passed: test.summary?.passed ?? null,
            failed: test.summary?.failed ?? null,
            pending: test.summary?.pending ?? null,
            todo: test.summary?.todo ?? null,
            minTests: ctx.config.test.minTests,
          }
        : { reason: "test artifact missing" }
    )
  );

  const { verify } = ctx.artifacts;
  const semantic: Partial<SemanticSummary> = verify?.semantic ?? {};
  const validation: Partial<ValidationSummary> = verify?.validation ?? {};

  const minDifferentialCases = ctx.config.verify.minDifferentialCases;
  const semanticExecuted = semantic.executed;
  const semanticMatched = semantic.matched;
  const semanticMismatched = semantic.mismatched;
  const semanticInconclusive = semantic.inconclusive;
  const semanticDeclaredSkips = semantic.declaredSkips;
  const semanticNonSemanticSkips = semantic.nonSemanticSkips ?? 0;
  const semanticEmpty = semantic.empty;
  const semanticCountsValid = [
    semanticExecuted,
    semanticMatched,
    semanticMismatched,
    semanticInconclusive,
    semanticDeclaredSkips,
    semanticNonSemanticSkips,
    semanticEmpty,
  ].every(isNonNegativeInteger);
  const validationCountsValid = [
    validation.checked,
    validation.passed,
    validation.failed,
  ].every(isNonNegativeInteger);
  const coverageConsistent =
    verify?.coverage?.ok === true &&
    isNonNegativeInteger(verify.coverage.executed) &&
    verify.coverage.executed === semanticExecuted &&
    isNonNegativeInteger(verify.coverage.required) &&
    Number.isInteger(minDifferentialCases) &&
    minDifferentialCases > 0 &&
    verify.coverage.required === minDifferentialCases &&
    semanticCountsValid &&
    (semanticExecuted ?? 0) >= minDifferentialCases;

  const verifyOk =
    verify?.status === "pass" &&
    verify.summary?.failed === 0 &&
    Number.isInteger(minDifferentialCases) &&
    minDifferentialCases > 0 &&
    coverageConsistent &&
    semanticCountsValid &&
    (semanticExecuted ?? 0) > 0 &&
    (semanticEmpty ?? 0) === 0 &&
    (semanticDeclaredSkips ?? 0) === 0 &&
    semanticMatched === semanticExecuted &&
    semanticMismatched === 0 &&
    semanticInconclusive === 0 &&
    validationCountsValid &&
    validation.failed === 0 &&
    validation.passed === validation.checked;

  add(
    "verify.semantic",
    verifyOk ? "pass" : "fail",
    evidenceValue(
      verify
        ? {
            status: verify.status,
            executed: semanticExecuted ?? null,
            matched: semanticMatched ?? null,
            mismatched: semanticMismatched ?? null,
            inconclusive: semanticInconclusive ?? null,
            declaredSkips: semanticDeclaredSkips ?? null,
            nonSemanticSkips: semanticNonSemanticSkips ?? null,
            empty: semanticEmpty ?? null,
            validationFailed: validation.failed ?? null,
            validationPassed: validation.passed ?? null,
            validationChecked: validation.checked ?? null,
            coverage: verify.coverage ?? null,
            policy:
              "full semantic validation requires non-empty coverage, zero semantic.empty and zero declared differential skips",
          }
        : { reason: "verify artifact missing" }
    )
  );

  const { evaluate } = ctx.artifacts;
  const thresholdSummary: Partial<ThresholdSummary> =
    evaluate?.summary?.thresholds ?? {};
  const rawThresholds: unknown =
    evaluate === undefined ? undefined : Reflect.get(evaluate, "thresholds");
  const thresholdList = Array.isArray(rawThresholds) ? rawThresholds : null;
  const thresholdCounts = { pass: 0, fail: 0, skip: 0 };
  let thresholdEntriesValid = thresholdList !== null;

  for (const entry of thresholdList ?? []) {
    const status = isRecord(entry) ? Reflect.get(entry, "status") : undefined;

    if (status === "pass") {
      thresholdCounts.pass++;
    } else if (status === "fail") {
      thresholdCounts.fail++;
    } else if (status === "skip") {
      thresholdCounts.skip++;
    } else {
      thresholdEntriesValid = false;
    }
  }

  const rawThresholdSummary: unknown = evaluate?.summary?.thresholds;
  const thresholdSummaryRecord = isRecord(rawThresholdSummary)
    ? rawThresholdSummary
    : null;
  const thresholdPassed =
    thresholdSummaryRecord === null
      ? undefined
      : Reflect.get(thresholdSummaryRecord, "passed");
  const thresholdFailed =
    thresholdSummaryRecord === null
      ? undefined
      : Reflect.get(thresholdSummaryRecord, "failed");
  const thresholdSkipped =
    thresholdSummaryRecord === null
      ? undefined
      : Reflect.get(thresholdSummaryRecord, "skipped");
  const thresholdSummaryHasTotal =
    thresholdSummaryRecord !== null &&
    Object.hasOwn(thresholdSummaryRecord, "total");
  const thresholdExplicitTotal = thresholdSummaryHasTotal
    ? Reflect.get(thresholdSummaryRecord, "total")
    : undefined;
  const thresholdTotalConsistent =
    !thresholdSummaryHasTotal ||
    (isNonNegativeInteger(thresholdExplicitTotal) &&
      thresholdExplicitTotal ===
        thresholdCounts.pass + thresholdCounts.fail + thresholdCounts.skip);
  const thresholdCountsValid =
    thresholdEntriesValid &&
    isNonNegativeInteger(thresholdPassed) &&
    isNonNegativeInteger(thresholdFailed) &&
    isNonNegativeInteger(thresholdSkipped) &&
    thresholdPassed === thresholdCounts.pass &&
    thresholdFailed === thresholdCounts.fail &&
    thresholdSkipped === thresholdCounts.skip &&
    thresholdPassed + thresholdFailed + thresholdSkipped ===
      (thresholdList?.length ?? -1) &&
    thresholdTotalConsistent;

  const evaluateErrors = evaluate?.summary?.errors;
  const minEvaluateCases = ctx.config.evaluate.thresholds.minCases;
  const evaluateTotal = evaluate?.summary?.total;
  const minCasesValid = minCasesBindingValid(
    thresholdList,
    evaluateTotal,
    minEvaluateCases
  );

  const evaluateOk =
    evaluate?.status === "pass" &&
    isNonNegativeInteger(minEvaluateCases) &&
    minEvaluateCases > 0 &&
    thresholdCountsValid &&
    thresholdFailed === 0 &&
    thresholdSkipped === 0 &&
    isNonNegativeInteger(evaluateErrors) &&
    evaluateErrors === 0 &&
    minCasesValid;

  add(
    "evaluate.thresholds",
    evaluateOk ? "pass" : "fail",
    evidenceValue(
      evaluate
        ? {
            status: evaluate.status,
            total: evaluate.summary?.total ?? null,
            thresholds: thresholdSummary,
            errors: evaluate.summary?.errors ?? null,
            score: evaluate.summary?.score ?? null,
            minCases: minEvaluateCases,
          }
        : { reason: "evaluate artifact missing" }
    )
  );

  const { confirm } = ctx.artifacts;

  const confirmCheckSummary = confirm?.summary?.checks;
  const confirmChecksTotal = confirmCheckSummary?.total;
  const confirmChecksPassed = confirmCheckSummary?.passed;
  const confirmChecksFailed = confirmCheckSummary?.failed;
  const confirmCheckCountsValid =
    isNonNegativeInteger(confirmChecksTotal) &&
    isNonNegativeInteger(confirmChecksPassed) &&
    isNonNegativeInteger(confirmChecksFailed) &&
    confirmChecksPassed + confirmChecksFailed === confirmChecksTotal;

  const confirmOk =
    confirm?.status === "pass" &&
    confirmCheckCountsValid &&
    confirmChecksFailed === 0 &&
    confirm.summary?.requirements?.failed === 0 &&
    confirm.summary?.requirements?.notCovered === 0;

  add(
    "confirm.integrity",
    confirmOk ? "pass" : "fail",
    evidenceValue(
      confirm
        ? {
            status: confirm.status,
            checks: confirm.summary?.checks ?? null,
            requirements: confirm.summary?.requirements ?? null,
            replay: confirm.summary?.replay ?? null,
          }
        : { reason: "confirm artifact missing" }
    )
  );

  const requirementValue: unknown = confirm?.requirements;
  const rawRequirements: readonly unknown[] = Array.isArray(requirementValue)
    ? requirementValue
    : requirementValue === undefined
      ? []
      : [requirementValue];
  const requirementIds = new Set<string>();
  const duplicateRequirementIds: string[] = [];
  const nonPassingRequirementIds: string[] = [];
  const requirementStatusCounts = { pass: 0, fail: 0, notCovered: 0 };
  let malformedRequirementRows = 0;

  for (const raw of rawRequirements) {
    if (!isRecord(raw)) {
      malformedRequirementRows++;
      continue;
    }

    const id = Reflect.get(raw, "id");
    const status = Reflect.get(raw, "status");

    if (
      typeof id !== "string" ||
      id.length === 0 ||
      typeof status !== "string"
    ) {
      malformedRequirementRows++;
      continue;
    }

    if (requirementIds.has(id)) {
      duplicateRequirementIds.push(id);
    } else {
      requirementIds.add(id);
    }

    if (status === "pass") {
      requirementStatusCounts.pass++;
    } else {
      nonPassingRequirementIds.push(id);

      if (status === "fail") {
        requirementStatusCounts.fail++;
      } else if (status === "not-covered") {
        requirementStatusCounts.notCovered++;
      }
    }
  }

  const expectedRequirementIds = requiredRequirementIds(ctx);
  const missingRequirementIds = expectedRequirementIds.filter(
    (id) => !requirementIds.has(id)
  );
  const unexpectedRequirementIds = [...requirementIds].filter(
    (id) => !expectedRequirementIds.includes(id)
  );
  const requirementSummary = confirm?.summary?.requirements;
  const requirementSummaryTotal = requirementSummary?.total;
  const requirementSummaryPassed = requirementSummary?.passed;
  const requirementSummaryFailed = requirementSummary?.failed;
  const requirementSummaryNotCovered = requirementSummary?.notCovered;
  const requirementsSummaryValid =
    isNonNegativeInteger(requirementSummaryTotal) &&
    isNonNegativeInteger(requirementSummaryPassed) &&
    isNonNegativeInteger(requirementSummaryFailed) &&
    isNonNegativeInteger(requirementSummaryNotCovered) &&
    requirementSummaryTotal === rawRequirements.length &&
    requirementSummaryPassed === requirementStatusCounts.pass &&
    requirementSummaryFailed === requirementStatusCounts.fail &&
    requirementSummaryNotCovered === requirementStatusCounts.notCovered &&
    requirementSummaryTotal ===
      requirementSummaryPassed +
        requirementSummaryFailed +
        requirementSummaryNotCovered &&
    requirementStatusCounts.pass +
      requirementStatusCounts.fail +
      requirementStatusCounts.notCovered ===
      rawRequirements.length;

  const requirementsOk =
    rawRequirements.length > 0 &&
    malformedRequirementRows === 0 &&
    missingRequirementIds.length === 0 &&
    duplicateRequirementIds.length === 0 &&
    unexpectedRequirementIds.length === 0 &&
    nonPassingRequirementIds.length === 0 &&
    requirementsSummaryValid;

  add("requirements.traceability", requirementsOk ? "pass" : "fail", {
    total: rawRequirements.length,
    passed: requirementStatusCounts.pass,
    failed: requirementStatusCounts.fail,
    notCovered: requirementStatusCounts.notCovered,
    expected: expectedRequirementIds.length,
    missing: missingRequirementIds,
    duplicates: duplicateRequirementIds,
    unexpected: unexpectedRequirementIds,
    malformed: malformedRequirementRows,
    nonPassing: nonPassingRequirementIds,
    summaryValid: requirementsSummaryValid,
  });

  addLaneCriteria(add, ctx);
  addCleanCriteria(add, ctx);

  applyWaivers(criteria, ctx);

  const failed = criteria.filter((entry) => entry.status === "fail").length;
  const waived = criteria.filter((entry) => entry.status === "waived").length;
  const passed = criteria.filter((entry) => entry.status === "pass").length;

  const verdict =
    failed === 0 && missing.length === 0 ? "ACCEPTED" : "REJECTED";

  const acceptedAt = ctx.now().toISOString();

  return {
    status: verdict === "ACCEPTED" ? "pass" : "fail",
    verdict,
    criteria,
    summary: {
      total: criteria.length,
      passed,
      failed,
      waived,
      missing,
    },
    acceptedAt,
    approver: ctx.approver ?? null,
    note: ctx.note ?? null,
  };
}

/** 断言证据对象可被规范化序列化。 */
// oxlint-disable-next-line landmines/no-explicit-return-types -- helper narrows evidence for the shared builder
function evidenceValue<T>(value: T): JsonValue {
  // SAFETY: these evidence objects only contain JSON-safe values; undefined
  // fields are dropped by stableStringify exactly as before.
  return value as JsonValue;
}

/** 三类覆盖矩阵：13 check / 12 test / 11 validate lane 必须全部执行并通过。 */
function addLaneCriteria(add: AddCriterion, ctx: StageContext) {
  const checkLanes = ctx.config.check?.lanes ?? [];

  const check = laneCriterion(
    ctx.config.check?.enabled !== false,
    ctx.artifacts.detect?.summary?.checks,
    checkLanes.length
  );

  add("check.categories", check.status, check.detail);

  const testLanes = ctx.config.test?.lanes ?? [];

  const test = laneCriterion(
    true,
    ctx.artifacts.test?.summary?.lanes,
    testLanes.length
  );

  add("test.categories", test.status, test.detail);

  const validateLanes = ctx.config.validate?.lanes ?? [];

  const validate = laneCriterion(
    ctx.config.validate?.enabled !== false,
    ctx.artifacts.verify?.summary?.validations,
    validateLanes.length
  );

  add("validate.categories", validate.status, validate.detail);
}

/**
 * clean（一站式门禁）的显式验收条件。
 *
 * 这三条不重复执行验证，只把已有证据钉到 clean 的底线：
 * - 输出 lint 使用 pinned correctness profile 且通过；
 * - clean 的 ATDD 场景 lane 通过；
 * - 封闭运行时等价（validate/restore）通过。
 */
function addCleanCriteria(add: AddCriterion, ctx: StageContext) {
  const checkEnabled =
    ctx.config.check?.enabled !== false &&
    (ctx.config.check?.lanes?.length ?? 0) > 0;

  const outputLint = ctx.artifacts.detect?.checks?.find(
    (lane) => lane.id === "check/output-lint"
  );

  add(
    "clean.output-lint",
    checkEnabled
      ? outputLint?.status === "pass" &&
        (outputLint.summary?.skipped ?? 0) === 0
        ? "pass"
        : "fail"
      : "fail",
    checkEnabled
      ? outputLint
        ? {
            status: outputLint.status,
            profile: outputLint.summary?.profile ?? null,
          }
        : { reason: "check/output-lint lane missing" }
      : { enabled: false, reason: "check category disabled or empty" }
  );

  const testLanes = ctx.config.test?.lanes ?? [];
  const testEnabled = testLanes.length > 0;

  const acceptance = ctx.artifacts.test?.lanes?.find(
    (lane) => lane.id === "test/acceptance"
  );

  add(
    "clean.acceptance",
    testEnabled
      ? acceptance?.status === "pass" &&
        (acceptance.summary?.skipped ?? 0) === 0
        ? "pass"
        : "fail"
      : "fail",
    testEnabled
      ? acceptance
        ? { status: acceptance.status }
        : { reason: "test/acceptance lane missing" }
      : { enabled: false, reason: "test category has no lanes" }
  );

  const validateEnabled =
    ctx.config.validate?.enabled !== false &&
    (ctx.config.validate?.lanes?.length ?? 0) > 0;

  const restore = ctx.artifacts.verify?.validations?.find(
    (lane) => lane.id === "validate/restore"
  );

  add(
    "clean.equivalence",
    validateEnabled ? (restore?.status === "pass" ? "pass" : "fail") : "fail",
    validateEnabled
      ? restore
        ? { status: restore.status }
        : { reason: "validate/restore lane missing" }
      : { enabled: false, reason: "validate category disabled or empty" }
  );

  const cleanLane = ctx.artifacts.verify?.validations?.find(
    (lane) => lane.id === "validate/clean"
  );

  add(
    "clean.prepare-equivalence",
    validateEnabled ? (cleanLane?.status === "pass" ? "pass" : "fail") : "fail",
    validateEnabled
      ? cleanLane
        ? {
            status: cleanLane.status,
            verified: cleanLane.summary?.verified ?? 0,
            reverted: cleanLane.summary?.reverted ?? 0,
          }
        : { reason: "validate/clean lane missing" }
      : { enabled: false, reason: "validate category disabled or empty" }
  );
}

function minCasesBindingValid(
  thresholdList: readonly ArtifactThreshold[] | null,
  evaluateTotal: number | undefined,
  minCases: number
) {
  const entries =
    thresholdList?.filter(
      (entry) => isRecord(entry) && entry.id === "minCases"
    ) ?? [];
  const entry = entries.length === 1 ? entries[0] : undefined;

  if (!isRecord(entry)) {
    return false;
  }

  const actual = entry.actual;
  const limit = entry.limit;
  const actualIsCount =
    typeof actual === "number" && Number.isSafeInteger(actual) && actual >= 0;
  const limitIsCount =
    typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 0;

  return (
    Number.isSafeInteger(minCases) &&
    minCases > 0 &&
    typeof evaluateTotal === "number" &&
    Number.isSafeInteger(evaluateTotal) &&
    evaluateTotal >= minCases &&
    entries.length === 1 &&
    entry.status === "pass" &&
    entry.comparator === ">=" &&
    actualIsCount &&
    limitIsCount &&
    actual === evaluateTotal &&
    limit === minCases
  );
}

function laneCriterion(
  enabled: boolean,
  summary: LaneSummary | undefined,
  expected: number
) {
  if (!enabled) {
    const result: LaneCriterion = {
      status: "fail",
      detail: { enabled: false, reason: "category disabled" },
    };

    return result;
  }

  if (expected <= 0) {
    const result: LaneCriterion = {
      status: "fail",
      detail: {
        enabled: true,
        expected,
        reason: "no lanes configured",
      },
    };

    return result;
  }

  if (!summary) {
    const result: LaneCriterion = {
      status: "fail",
      detail: { reason: "lane summary missing", expected },
    };

    return result;
  }

  const ok =
    summary.failed === 0 &&
    summary.missing === 0 &&
    summary.skipped === 0 &&
    summary.passed === expected;

  const result: LaneCriterion = {
    status: ok ? "pass" : "fail",
    detail: {
      enabled: true,
      expected,
      passed: summary.passed,
      failed: summary.failed,
      skipped: summary.skipped,
      missing: summary.missing,
    },
  };

  return result;
}

function bindingIssues(ctx: StageContext) {
  const failures: JsonValue[] = [];

  failures.push(...artifactWorktreeDigestIssues(ctx.artifacts));

  for (const stage of REQUIRED) {
    const artifact = ctx.artifacts[stage];

    if (!artifact) {
      continue;
    }

    if (artifact.meta?.configHash !== ctx.configHash) {
      failures.push({ stage, field: "configHash", expected: ctx.configHash });
    }

    if (artifact.meta?.corpusHash !== ctx.corpusHash) {
      failures.push({ stage, field: "corpusHash", expected: ctx.corpusHash });
    }

    if (!artifact.evidence) {
      failures.push({ stage, field: "evidence", expected: true });
      continue;
    }

    try {
      validateStageEvidence(artifact, stage, stageFile(stage), {
        checkPayload: false,
      });
    } catch (error) {
      failures.push({
        stage,
        field: "evidence",
        code: "invalid-stage-evidence",
        error: error instanceof Error ? error.message : String(error),
      });
    }

    const actualPayload = computePayloadHash(artifact);

    if (artifact.evidence.payloadHash !== actualPayload) {
      failures.push({
        stage,
        field: "payloadHash",
        expected: actualPayload,
        actual: artifact.evidence.payloadHash,
      });
    }
  }

  if (ctx.manifest) {
    failures.push(
      ...manifestConfigBindingIssues(
        ctx.manifest,
        ctx.configHash,
        ctx.corpusHash
      )
    );

    const currentEnvironment = collectBindingEnvironment(
      ctx.cwd,
      manifestBaselinePath(ctx.manifest)
    );

    failures.push(
      ...evaluateGitBinding(ctx.manifest, currentEnvironment.git).issues,
      ...evaluateWorktreeBinding(ctx.manifest, currentEnvironment.worktree)
        .issues,
      ...evaluateWorktreeRevalidation(
        ctx.manifest.environment?.worktree,
        currentEnvironment.worktree
      )
    );
  } else {
    failures.push({ stage: "manifest", field: "present", expected: true });
  }

  return failures;
}

/**
 * 应用配置中的验收豁免。只对失败的 criterion 生效；过期或无效日期的
 * 豁免不会生效，并在 criterion 上留下原因。
 */
function applyWaivers(criteria: AcceptanceCriterion[], ctx: StageContext) {
  if (!ctx.config.acceptance.allowWaivers) {
    return;
  }

  const waivers = new Map<string, WaiverConfig>();

  for (const waiver of ctx.config.acceptance.waivers) {
    waivers.set(waiver.criterion, waiver);
  }

  const now = ctx.now().getTime();

  for (const criterion of criteria) {
    if (criterion.status !== "fail") {
      continue;
    }

    const waiver = waivers.get(criterion.id);

    if (!waiver) {
      continue;
    }

    if (
      isProtectedCriterion(criterion.id) ||
      criterion.id === "verify.semantic"
    ) {
      criterion.waiverInvalid = true;
      criterion.waiver = waiver;
      continue;
    }

    if (waiver.expires != null && !isValidIsoDateBoundary(waiver.expires)) {
      criterion.waiverInvalid = true;
      criterion.waiver = waiver;
      continue;
    }

    const expires = waiver.expires == null ? null : Date.parse(waiver.expires);

    if (expires != null && expires <= now) {
      criterion.waiverExpired = true;
      criterion.waiver = waiver;
      continue;
    }

    criterion.originalStatus = "fail";
    criterion.status = "waived";
    criterion.waiver = waiver;
  }
}

export { REQUIRED as REQUIRED_STAGES };

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- count validation rejects untrusted evidence values
function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type -- evidence validation rejects untrusted stage values
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
