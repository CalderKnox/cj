import type { WaiverConfig } from "../config.js";
import { computeChain, computePayloadHash, genesisHash } from "../evidence.js";
import type { StageName } from "../stage-order.js";
import type {
  AcceptanceCriterion,
  JsonValue,
  LaneSummary,
  RequirementRow,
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
    genesis: genesisHash(ctx),
    order: REQUIRED,
  });

  const recordedChain = ctx.artifacts.confirm?.evidence?.chainHash ?? null;

  const stepsMatch = chain.steps.every(
    (step) => ctx.artifacts[step.stage]?.evidence?.chainHash === step.chainHash
  );

  add(
    "evidence.chain",
    recordedChain === chain.chainHash && stepsMatch ? "pass" : "fail",
    {
      expected: recordedChain,
      actual: chain.chainHash,
      stepsMatch,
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

  const testExecuted =
    typeof test?.summary?.executed === "number"
      ? test.summary.executed
      : test?.summary?.total;

  const testGreen =
    test?.status === "pass" &&
    test.summary?.failed === 0 &&
    (testExecuted ?? 0) >= ctx.config.test.minTests;

  add(
    "test.green",
    testGreen ? "pass" : "fail",
    evidenceValue(
      test
        ? {
            status: test.status,
            total: test.summary?.total ?? null,
            failed: test.summary?.failed ?? null,
            minTests: ctx.config.test.minTests,
          }
        : { reason: "test artifact missing" }
    )
  );

  const { verify } = ctx.artifacts;
  const semantic: Partial<SemanticSummary> = verify?.semantic ?? {};
  const validation: Partial<ValidationSummary> = verify?.validation ?? {};

  const verifyOk =
    verify?.status === "pass" &&
    verify.summary?.failed === 0 &&
    (semantic.executed ?? 0) > 0 &&
    semantic.matched === semantic.executed &&
    semantic.mismatched === 0 &&
    semantic.inconclusive === 0 &&
    validation.failed === 0 &&
    validation.passed === validation.checked;

  add(
    "verify.semantic",
    verifyOk ? "pass" : "fail",
    evidenceValue(
      verify
        ? {
            status: verify.status,
            executed: semantic.executed ?? null,
            mismatched: semantic.mismatched ?? null,
            inconclusive: semantic.inconclusive ?? null,
            declaredSkips: semantic.declaredSkips ?? null,
            validationFailed: validation.failed ?? null,
            coverage: verify.coverage ?? null,
          }
        : { reason: "verify artifact missing" }
    )
  );

  const { evaluate } = ctx.artifacts;
  const thresholdSummary: Partial<ThresholdSummary> =
    evaluate?.summary?.thresholds ?? {};

  const evaluateOk =
    evaluate?.status === "pass" &&
    thresholdSummary.failed === 0 &&
    thresholdSummary.skipped === 0 &&
    (evaluate.summary?.errors ?? 0) === 0;

  add(
    "evaluate.thresholds",
    evaluateOk ? "pass" : "fail",
    evidenceValue(
      evaluate
        ? {
            status: evaluate.status,
            thresholds: thresholdSummary,
            errors: evaluate.summary?.errors ?? null,
            score: evaluate.summary?.score ?? null,
          }
        : { reason: "evaluate artifact missing" }
    )
  );

  const { confirm } = ctx.artifacts;

  const confirmOk =
    confirm?.status === "pass" &&
    confirm.summary?.checks?.failed === 0 &&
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

  const requirements: RequirementRow[] = confirm?.requirements ?? [];

  const requirementsOk =
    requirements.length > 0 &&
    requirements.every((entry) => entry.status === "pass");

  add("requirements.traceability", requirementsOk ? "pass" : "fail", {
    total: requirements.length,
    failed: requirements.filter((entry) => entry.status === "fail").length,
    notCovered: requirements.filter((entry) => entry.status === "not-covered")
      .length,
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
    testLanes.length > 0,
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
    checkEnabled ? (outputLint?.status === "pass" ? "pass" : "fail") : "pass",
    checkEnabled
      ? outputLint
        ? {
            status: outputLint.status,
            profile: outputLint.summary?.profile ?? null,
          }
        : { reason: "check/output-lint lane missing" }
      : { enabled: false }
  );

  const testEnabled = (ctx.config.test?.lanes?.length ?? 0) > 0;

  const acceptance = ctx.artifacts.test?.lanes?.find(
    (lane) => lane.id === "test/acceptance"
  );

  add(
    "clean.acceptance",
    testEnabled ? (acceptance?.status === "pass" ? "pass" : "fail") : "pass",
    testEnabled
      ? acceptance
        ? { status: acceptance.status }
        : { reason: "test/acceptance lane missing" }
      : { enabled: false }
  );

  const validateEnabled =
    ctx.config.validate?.enabled !== false &&
    (ctx.config.validate?.lanes?.length ?? 0) > 0;

  const restore = ctx.artifacts.verify?.validations?.find(
    (lane) => lane.id === "validate/restore"
  );

  add(
    "clean.equivalence",
    validateEnabled ? (restore?.status === "pass" ? "pass" : "fail") : "pass",
    validateEnabled
      ? restore
        ? { status: restore.status }
        : { reason: "validate/restore lane missing" }
      : { enabled: false }
  );

  const cleanLane = ctx.artifacts.verify?.validations?.find(
    (lane) => lane.id === "validate/clean"
  );

  add(
    "clean.prepare-equivalence",
    validateEnabled ? (cleanLane?.status === "pass" ? "pass" : "fail") : "pass",
    validateEnabled
      ? cleanLane
        ? {
            status: cleanLane.status,
            verified: cleanLane.summary?.verified ?? 0,
            reverted: cleanLane.summary?.reverted ?? 0,
          }
        : { reason: "validate/clean lane missing" }
      : { enabled: false }
  );
}

function laneCriterion(
  enabled: boolean,
  summary: LaneSummary | undefined,
  expected: number
) {
  if (!enabled) {
    const result: LaneCriterion = {
      status: "pass",
      detail: { enabled: false },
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
    summary.passed === expected;

  const result: LaneCriterion = {
    status: ok ? "pass" : "fail",
    detail: {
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

    if (artifact.evidence) {
      const actualPayload = computePayloadHash(artifact);

      if (artifact.evidence.payloadHash !== actualPayload) {
        failures.push({
          stage,
          field: "payloadHash",
          expected: actualPayload,
          actual: artifact.evidence.payloadHash,
        });
      }
    } else {
      failures.push({ stage, field: "evidence", expected: true });
    }
  }

  if (ctx.manifest) {
    if (ctx.manifest.configHash !== ctx.configHash) {
      failures.push({
        stage: "manifest",
        field: "configHash",
        expected: ctx.configHash,
      });
    }

    if (ctx.manifest.corpusHash !== ctx.corpusHash) {
      failures.push({
        stage: "manifest",
        field: "corpusHash",
        expected: ctx.corpusHash,
      });
    }

    // 证据必须绑定到同一份工作树内容：独立运行 `vv accept` 时，旧证据
    // 不能因为 hash 链自洽就被接受。
    const recordedContentHash =
      ctx.manifest.contentHash ??
      ctx.manifest.environment?.worktree?.hash ??
      null;
    const currentContentHash = ctx.environment?.worktree?.hash ?? null;

    if (recordedContentHash) {
      if (currentContentHash) {
        if (recordedContentHash !== currentContentHash) {
          failures.push({
            stage: "manifest",
            field: "contentHash",
            expected: recordedContentHash,
            actual: currentContentHash,
          });
        }
      } else {
        failures.push({
          stage: "manifest",
          field: "contentHash",
          expected: recordedContentHash,
          actual: null,
        });
      }
    }

    const recordedGit = ctx.manifest.environment?.git;
    const currentGit = ctx.environment?.git;

    if (recordedGit?.available) {
      if (currentGit?.available) {
        if ((recordedGit.commit ?? null) !== (currentGit.commit ?? null)) {
          failures.push({
            stage: "manifest",
            field: "gitCommit",
            expected: recordedGit.commit ?? null,
            actual: currentGit.commit ?? null,
          });
        }
      } else {
        failures.push({
          stage: "manifest",
          field: "gitCommit",
          expected: recordedGit.commit ?? null,
          actual: null,
        });
      }
    }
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

    const expires = waiver.expires == null ? null : Date.parse(waiver.expires);

    if (expires != null && !Number.isFinite(expires)) {
      criterion.waiverInvalid = true;
      criterion.waiver = waiver;
      continue;
    }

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
