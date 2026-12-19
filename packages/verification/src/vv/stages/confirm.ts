import {
  artifactFileName,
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
import type {
  EnvironmentGit,
  EnvironmentWorktree,
} from "../harness/environment.js";
import { evaluateWorktreeRevalidation } from "../harness/environment.js";
import { compareText, sha256, stableStringify } from "../harness/stable.js";
import { STAGE_ORDER } from "../stage-order.js";
import type { StageName } from "../stage-order.js";
import { fail, pass, analyzeSource } from "./helpers.js";
import type {
  CheckRecord,
  JsonValue,
  LaneSummary,
  ReplaySample,
  RequirementRow,
  StageArtifact,
  StageContext,
  VerifyCaseRecord,
} from "./helpers.js";

/** lane 需求检查的输入。 */
interface LaneRequirementInput {
  id: string;
  text: string;
  enabled: boolean;
  summary: LaneSummary | undefined;
  configured: readonly string[];
}

/** confirm 产物中记录的一步链哈希。 */
interface ChainArtifactRef {
  stage: StageName;
  payloadHash: string;
  chainHash: string;
}

/**
 * 确认（Confirmation）
 *
 * 回答“证据是否可信、可复现、确实对应本次配置与语料”：
 * 1. 上游阶段齐全，且都通过；
 * 2. manifest、payload hash、链式 hash 完整且未被篡改；
 * 3. 每个产物都绑定当前 configHash / corpusHash；
 * 4. 语料输入 hash 与 verify 记录一致；
 * 5. 抽样重放变换，得到与 verify 相同的输出 hash；
 * 6. 需求 → 检查项的可追溯矩阵全部覆盖且通过；
 * 7. git 状态可用于定位证据对应的代码版本；
 * 8. 工作树内容 hash 与 manifest 一致（运行中或事后源码漂移即失败）。
 */
export async function runConfirm(ctx: StageContext) {
  const config = ctx.config.confirm;
  // SAFETY: requireUpstream is the configured upstream stage list; its values
  // are the V&V stage names consumed by computeChain / artifacts.
  const required = config.requireUpstream as readonly StageName[];
  const checks: CheckRecord[] = [];

  const missing = required.filter((stage) => !ctx.artifacts[stage]);
  checks.push(
    missing.length === 0
      ? pass("evidence-complete", { stages: [...required] })
      : fail("evidence-complete", { missing }),
    ctx.manifest
      ? pass("manifest-present")
      : fail("manifest-present", { reason: "run-manifest.json is required" })
  );

  const payloadFailures: JsonValue[] = [];

  for (const stage of STAGE_ORDER) {
    const artifact = ctx.artifacts[stage];

    if (!artifact) {
      continue;
    }

    if (!artifact.evidence) {
      payloadFailures.push({ stage, code: "missing-evidence" });
      continue;
    }

    try {
      validateStageEvidence(artifact, stage, artifactFileName(stage), {
        checkPayload: false,
      });
    } catch (error) {
      payloadFailures.push({
        stage,
        code: "invalid-stage-evidence",
        message: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    const recomputed = computePayloadHash(artifact);

    if (recomputed !== artifact.evidence.payloadHash) {
      payloadFailures.push({
        stage,
        code: "payload-hash-mismatch",
        expected: artifact.evidence.payloadHash,
        actual: recomputed,
      });
    }
  }

  checks.push(
    payloadFailures.length === 0
      ? pass("payload-integrity", {
          stages: STAGE_ORDER.filter((stage) => ctx.artifacts[stage]),
        })
      : fail("payload-integrity", { failures: payloadFailures })
  );

  const genesis = genesisHash({
    configHash: ctx.configHash,
    corpusHash: ctx.corpusHash,
    manifest: ctx.manifest ?? null,
  });
  const chain = computeChain(ctx.artifacts, { genesis, order: required });
  const lastStage = required.at(-1);
  const recordedChain = lastStage
    ? (ctx.artifacts[lastStage]?.evidence?.chainHash ?? null)
    : null;

  const chainStepsMatch = chain.steps.every(
    (step) => ctx.artifacts[step.stage]?.evidence?.chainHash === step.chainHash
  );

  checks.push(
    recordedChain === chain.chainHash && chainStepsMatch
      ? pass("chain-integrity", { chainHash: chain.chainHash })
      : fail("chain-integrity", {
          expected: recordedChain,
          actual: chain.chainHash,
          stepsMatch: chainStepsMatch,
        })
  );

  const bindingFailures: JsonValue[] = [];

  for (const stage of required) {
    const artifact = ctx.artifacts[stage];

    if (!artifact) {
      continue;
    }

    if (artifact.meta?.configHash !== ctx.configHash) {
      bindingFailures.push({
        stage,
        field: "configHash",
        expected: ctx.configHash,
        actual: artifact.meta?.configHash ?? null,
      });
    }

    if (artifact.meta?.corpusHash !== ctx.corpusHash) {
      bindingFailures.push({
        stage,
        field: "corpusHash",
        expected: ctx.corpusHash,
        actual: artifact.meta?.corpusHash ?? null,
      });
    }
  }

  if (ctx.manifest) {
    bindingFailures.push(
      ...manifestConfigBindingIssues(
        ctx.manifest,
        ctx.configHash,
        ctx.corpusHash
      )
    );
  }

  bindingFailures.push(...artifactWorktreeDigestIssues(ctx.artifacts));

  checks.push(
    bindingFailures.length === 0
      ? pass("artifact-binding")
      : fail("artifact-binding", { failures: bindingFailures })
  );

  const { verify } = ctx.artifacts;

  const currentCases = new Map(
    ctx.cases.map((testCase) => [testCase.id, testCase])
  );

  const corpusFailures: JsonValue[] = [];
  const verifiedIds = new Set<string>();

  for (const verifiedCase of verify?.cases ?? []) {
    verifiedIds.add(verifiedCase.id);

    const testCase = currentCases.get(verifiedCase.id);

    if (!testCase) {
      corpusFailures.push({ id: verifiedCase.id, code: "case-missing" });
      continue;
    }

    const actual = analyzeSource(ctx, testCase.code, testCase.options).hash;

    if (actual !== verifiedCase.inputHash) {
      corpusFailures.push({
        id: verifiedCase.id,
        code: "input-hash-mismatch",
        expected: verifiedCase.inputHash,
        actual,
      });
    }
  }

  for (const testCase of ctx.cases) {
    if (!verifiedIds.has(testCase.id)) {
      corpusFailures.push({ id: testCase.id, code: "case-not-verified" });
    }
  }

  checks.push(
    corpusFailures.length === 0 && verify
      ? pass("corpus-binding", { cases: verify.cases?.length ?? 0 })
      : fail("corpus-binding", {
          failures: corpusFailures,
          reason: verify ? null : "verify artifact missing",
        })
  );

  const manifestCaseFailures: JsonValue[] = [];
  // SAFETY: buildManifest / validateManifestDocument guarantee this JSON shape;
  // direct in-memory fixtures may omit the optional field and are handled below.
  const manifestCases = (
    ctx.manifest ? Reflect.get(ctx.manifest, "cases") : undefined
  ) as
    | readonly {
        id: string;
        kind: string;
        inputHash: string;
        optionsHash: string;
        capabilities: unknown;
      }[]
    | undefined;

  if (Array.isArray(manifestCases)) {
    const expectedById = new Map(
      ctx.cases.map((testCase) => [testCase.id, testCase])
    );
    const seenIds = new Set<string>();

    for (const entry of manifestCases) {
      seenIds.add(entry.id);
      const testCase = expectedById.get(entry.id);

      if (!testCase) {
        manifestCaseFailures.push({ id: entry.id, code: "case-not-current" });
        continue;
      }

      const expectedKind = testCase.kind ?? "semantic";
      const expectedInputHash = sha256(testCase.code);
      const expectedOptionsHash = sha256(
        stableStringify(testCase.options ?? {})
      );
      const expectedCapabilities = stableStringify(testCase.capabilities ?? {});

      if (entry.kind !== expectedKind) {
        manifestCaseFailures.push({
          id: entry.id,
          field: "kind",
          code: "kind-mismatch",
          expected: expectedKind,
          actual: entry.kind,
        });
      }

      if (entry.inputHash !== expectedInputHash) {
        manifestCaseFailures.push({
          id: entry.id,
          field: "inputHash",
          code: "input-hash-mismatch",
          expected: expectedInputHash,
          actual: entry.inputHash,
        });
      }

      if (entry.optionsHash !== expectedOptionsHash) {
        manifestCaseFailures.push({
          id: entry.id,
          field: "optionsHash",
          code: "options-hash-mismatch",
          expected: expectedOptionsHash,
          actual: entry.optionsHash,
        });
      }

      if (stableStringify(entry.capabilities) !== expectedCapabilities) {
        manifestCaseFailures.push({
          id: entry.id,
          field: "capabilities",
          code: "capabilities-mismatch",
        });
      }
    }

    for (const testCase of ctx.cases) {
      if (!seenIds.has(testCase.id)) {
        manifestCaseFailures.push({
          id: testCase.id,
          code: "case-not-in-manifest",
        });
      }
    }
  } else {
    manifestCaseFailures.push({ code: "manifest-cases-missing" });
  }

  checks.push(
    manifestCaseFailures.length === 0
      ? pass("manifest-case-binding", { cases: manifestCases?.length ?? 0 })
      : fail("manifest-case-binding", { failures: manifestCaseFailures })
  );

  const upstreamFailures: JsonValue[] = [];

  for (const stage of required) {
    const artifact = ctx.artifacts[stage];

    if (artifact && artifact.status !== "pass") {
      upstreamFailures.push({ stage, status: artifact.status ?? null });
    }
  }

  checks.push(
    upstreamFailures.length === 0
      ? pass("upstream-status", { stages: [...required] })
      : fail("upstream-status", { failures: upstreamFailures })
  );

  const replay = await replaySamples(ctx, verify, config.replaySamples);
  checks.push(
    replay.total > 0 && replay.mismatched === 0
      ? pass("reproducible-replay", {
          total: replay.total,
          matched: replay.matched,
        })
      : fail("reproducible-replay", replay)
  );

  const currentEnvironment = collectBindingEnvironment(
    ctx.cwd,
    manifestBaselinePath(ctx.manifest)
  );
  const gitCheck = checkGit(ctx, currentEnvironment.git);
  checks.push(gitCheck, checkWorktree(ctx, currentEnvironment.worktree));

  const requirements = evaluateRequirements(ctx, checks);

  const requirementFailures = requirements.filter(
    (entry) => entry.status !== "pass"
  );

  checks.push(
    requirementFailures.length === 0
      ? pass("requirements-traceability", { total: requirements.length })
      : fail("requirements-traceability", { failures: requirementFailures })
  );

  const failed = checks.filter((entry) => entry.status === "fail").length;
  const chainArtifacts: ChainArtifactRef[] = [];

  for (const stage of required) {
    const evidence = ctx.artifacts[stage]?.evidence;

    if (evidence) {
      chainArtifacts.push({
        stage,
        payloadHash: evidence.payloadHash,
        chainHash: evidence.chainHash,
      });
    }
  }

  return {
    status: failed > 0 ? "fail" : "pass",
    checks,
    requirements,
    replay,
    summary: {
      checks: {
        total: checks.length,
        passed: checks.length - failed,
        failed,
      },
      requirements: {
        total: requirements.length,
        passed: requirements.filter((entry) => entry.status === "pass").length,
        failed: requirements.filter((entry) => entry.status === "fail").length,
        notCovered: requirements.filter(
          (entry) => entry.status === "not-covered"
        ).length,
      },
      replay: {
        total: replay.total,
        matched: replay.matched,
        mismatched: replay.mismatched,
      },
      manifest: ctx.manifest
        ? {
            runId: ctx.manifest.runId ?? null,
            startedAt: ctx.manifest.startedAt ?? null,
            command: ctx.manifest.command ?? null,
          }
        : null,
    },
    // 注意：不能用 `evidence` 作为字段名——runStage 会把 writer 生成的
    // payload / chain 元数据写入 artifact.evidence。这里保留确认阶段自己
    // 的详细链信息，供报告与审计使用。
    chain: {
      genesis,
      chainHash: chain.chainHash,
      steps: chain.steps,
      artifacts: chainArtifacts,
      algorithm: "sha256(previousChain + ':' + payloadHash)",
    },
  };
}

async function replaySamples(
  ctx: StageContext,
  verify: StageArtifact | undefined,
  sampleCount: number
) {
  const currentCases = new Map(
    ctx.cases.map((testCase) => [testCase.id, testCase])
  );

  const candidates = (verify?.cases ?? [])
    .filter((testCase) => testCase.outputHash && currentCases.has(testCase.id))
    .sort((left, right) => compareText(left.id, right.id));

  const sampled = pickEvenly(candidates, sampleCount);
  const samples: ReplaySample[] = [];

  for (const verifiedCase of sampled) {
    const testCase = currentCases.get(verifiedCase.id);

    if (!testCase) {
      continue;
    }

    const fresh = await ctx.transforms.fresh(testCase);
    const matched = fresh.ok && fresh.outputHash === verifiedCase.outputHash;
    samples.push({
      id: verifiedCase.id,
      status: matched ? "pass" : "fail",
      expectedOutputHash: verifiedCase.outputHash,
      actualOutputHash: fresh.ok ? fresh.outputHash : null,
      error: fresh.ok ? null : fresh.error,
    });
  }

  return {
    total: samples.length,
    matched: samples.filter((sample) => sample.status === "pass").length,
    mismatched: samples.filter((sample) => sample.status === "fail").length,
    samples,
  };
}

/**
 * 均匀抽样：优先覆盖“确实发生了变换”的 case，同时保留顺序稳定性，
 * 使同一语料每次抽取相同样本（证据可复现）。
 */
function pickEvenly(candidates: readonly VerifyCaseRecord[], count: number) {
  if (count <= 0 || candidates.length === 0) {
    return [];
  }

  if (candidates.length <= count) {
    return candidates;
  }

  const selected: VerifyCaseRecord[] = [];

  for (let index = 0; index < count; index++) {
    const position = Math.floor((index * candidates.length) / count);
    const candidate = candidates[position];

    if (candidate !== undefined) {
      selected.push(candidate);
    }
  }

  return selected;
}

const REQUIREMENTS = [
  {
    id: "VV-SEM-1",
    text: "去混淆输出与原程序运行时语义等价（声明式有意分歧除外）",
    check: "differential",
  },
  { id: "VV-IDEM-1", text: "去混淆是幂等的", check: "idempotent" },
  {
    id: "VV-DET-1",
    text: "相同输入重复变换得到相同输出",
    check: "deterministic",
  },
  { id: "VV-SYN-1", text: "输出始终可以重新解析", check: "parse-output" },
  { id: "VV-DIR-1", text: "directive prologue 语义不变", check: "directives" },
];

/** 所有配置下都必须存在的需求 ID。 */
export const REQUIRED_REQUIREMENT_IDS: readonly string[] = [
  ...REQUIREMENTS.map((entry) => entry.id),
  "VV-SAFE-1",
  "VV-EVID-1",
  "VV-CHECK-1",
  "VV-TEST-1",
  "VV-VALIDATE-1",
  "VV-CLEAN-1",
  "VV-CLEAN-2",
];

/** 启用 validate/optimization 时额外要求的优化需求定义。 */
export const OPTIMIZATION_REQUIREMENTS: readonly (readonly [
  string,
  string,
  string,
])[] = [
  ["HA-01", "分析快照与读取点身份可区分", "A01"],
  ["HA-02", "事实记录包含结论、依赖、覆盖与原因码", "A02"],
  ["HA-03", "过期、歧义、预算与矛盾结论 fail-closed", "A02"],
  ["HA-04", "--analyze 只读且动态反馈不改变输出裁决", "A03"],
  ["OP-01", "跨块汇合只提交单一常量读取", "A06"],
  ["OP-02", "传播解锁的分支删除复用既有守卫", "A08"],
  ["OP-03", "改写后事实失效并重新分析", "A09"],
  ["VV-01", "默认输出兼容、确定性与失败回退", "A10"],
  ["VV-02", "需求到测试、收益与成本证据可追溯", "COST"],
  ["A01", "快照、旧事实与同线读取点", "A01"],
  ["A02", "指纹、歧义、依赖、预算与矛盾拒绝", "A02"],
  ["A03", "CLI 只读分析零执行器调用", "A03"],
  ["A04", "真实 QuickJS 有界双向覆盖", "A04"],
  ["A05", "未插桩差分反例与不完整采集", "A05"],
  ["A06", "跨块同值常量折叠", "A06"],
  ["A07", "异值、TDZ、闭包写与有符号零拒绝", "A07"],
  ["A08", "死分支清理与提升 / 效果守卫", "A08"],
  ["A09", "确定性、幂等与非收敛回退", "A09"],
  ["A10", "冻结语料与严格 V&V", "A10"],
];

/** 返回当前配置下 confirm 必须产出的规范需求 ID 集合。 */
export function requiredRequirementIds(ctx: Pick<StageContext, "config">) {
  const ids: readonly string[] = optimizationRequirementsEnabled(ctx)
    ? [
        ...REQUIRED_REQUIREMENT_IDS,
        ...OPTIMIZATION_REQUIREMENTS.map(([id]) => id),
      ]
    : [...REQUIRED_REQUIREMENT_IDS];

  return ids;
}

function optimizationRequirementsEnabled(ctx: Pick<StageContext, "config">) {
  const validateEnabled =
    ctx.config.validate?.enabled !== false &&
    (ctx.config.validate?.lanes?.length ?? 0) > 0;

  return (
    validateEnabled &&
    (ctx.config.validate?.lanes ?? []).includes("validate/optimization")
  );
}

const SAFETY_CODES = new Set([
  "global-taint-drift",
  "prototype-taint-drift",
  "direct-eval-drift",
  "risky-construct-drift",
]);

function evaluateRequirements(ctx: StageContext, checks: CheckRecord[]) {
  const requirements: RequirementRow[] = [];

  const verifyChecksByName = ctx.artifacts.verify?.summary?.checksByName;

  for (const requirement of REQUIREMENTS) {
    const bucket =
      verifyChecksByName && Object.hasOwn(verifyChecksByName, requirement.check)
        ? verifyChecksByName[requirement.check]
        : undefined;

    if (!bucket) {
      requirements.push({
        id: requirement.id,
        text: requirement.text,
        status: "not-covered",
        evidence: { reason: "verify artifact or check missing" },
      });
      continue;
    }

    const executed = bucket.pass + bucket.fail;

    const status =
      bucket.fail > 0 ? "fail" : executed > 0 ? "pass" : "not-covered";

    requirements.push({
      id: requirement.id,
      text: requirement.text,
      status,
      evidence: {
        pass: bucket.pass,
        fail: bucket.fail,
        skip: bucket.skip,
      },
    });
  }

  const { detect } = ctx.artifacts;

  const safetyFindings = (detect?.findings ?? []).filter((entry) =>
    SAFETY_CODES.has(entry.code)
  );

  const safetyErrors = safetyFindings.filter(
    (entry) => entry.severity === "error"
  );

  requirements.push({
    id: "VV-SAFE-1",
    text: "不引入新的全局污染、eval、with 或危险构造",
    status: detect
      ? safetyErrors.length > 0
        ? "fail"
        : "pass"
      : "not-covered",
    evidence: {
      findings: safetyFindings.length,
      errors: safetyErrors.length,
    },
  });

  const evidenceChecks = [
    "evidence-complete",
    "manifest-present",
    "payload-integrity",
    "chain-integrity",
    "artifact-binding",
    "corpus-binding",
    "upstream-status",
    "reproducible-replay",
    "git-binding",
    "worktree-binding",
  ];

  const evidenceRecords: CheckRecord[] = [];

  for (const name of evidenceChecks) {
    const record = checks.find((entry) => entry.name === name);

    if (record) {
      evidenceRecords.push(record);
    }
  }

  const evidenceFailed = evidenceRecords.filter(
    (entry) => entry.status === "fail"
  ).length;

  requirements.push(
    {
      id: "VV-EVID-1",
      text: "证据完整、未被篡改、可复现并绑定当前配置与语料",
      status:
        evidenceRecords.length < evidenceChecks.length
          ? "not-covered"
          : evidenceFailed > 0
            ? "fail"
            : "pass",
      evidence: {
        checked: evidenceRecords.length,
        required: evidenceChecks.length,
        failed: evidenceFailed,
      },
    },
    laneRequirement({
      id: "VV-CHECK-1",
      text: "13 类代码质量检查全部执行并通过",
      enabled: ctx.config.check?.enabled !== false,
      summary: ctx.artifacts.detect?.summary?.checks,
      configured: ctx.config.check?.lanes ?? [],
    }),
    laneRequirement({
      id: "VV-TEST-1",
      text: "12 类测试全部执行并通过",
      enabled: true,
      summary: ctx.artifacts.test?.summary?.lanes,
      configured: ctx.config.test?.lanes ?? [],
    }),
    laneRequirement({
      id: "VV-VALIDATE-1",
      text: "全部验证驱动 lane 执行并通过",
      enabled: ctx.config.validate?.enabled !== false,
      summary: ctx.artifacts.verify?.summary?.validations,
      configured: ctx.config.validate?.lanes ?? [],
    })
  );

  const outputLint = (ctx.artifacts.detect?.checks ?? []).find(
    (lane) => lane.id === "check/output-lint"
  );

  const acceptance = (ctx.artifacts.test?.lanes ?? []).find(
    (lane) => lane.id === "test/acceptance"
  );

  const checkEnabled =
    ctx.config.check?.enabled !== false &&
    (ctx.config.check?.lanes?.length ?? 0) > 0;

  const testEnabled = (ctx.config.test?.lanes?.length ?? 0) > 0;
  const cleanEnabled = checkEnabled && testEnabled;
  const validateEnabled =
    ctx.config.validate?.enabled !== false &&
    (ctx.config.validate?.lanes?.length ?? 0) > 0;

  requirements.push({
    id: "VV-CLEAN-1",
    text: "clean 路径具备输出 lint 与 ATDD 验收证据",
    status: cleanEnabled
      ? !outputLint || !acceptance
        ? "not-covered"
        : outputLint.status === "pass" && acceptance.status === "pass"
          ? "pass"
          : "fail"
      : "not-covered",
    evidence: {
      enabled: cleanEnabled,
      outputLint: outputLint?.status ?? null,
      acceptance: acceptance?.status ?? null,
    },
  });

  const cleanLane = (ctx.artifacts.verify?.validations ?? []).find(
    (lane) => lane.id === "validate/clean"
  );

  requirements.push({
    id: "VV-CLEAN-2",
    text: "沙箱前导与一站式 clean 不变量由 validate/clean 验证",
    status: validateEnabled
      ? cleanLane?.status === "pass"
        ? "pass"
        : "fail"
      : "not-covered",
    evidence: {
      enabled: validateEnabled,
      status: cleanLane?.status ?? null,
      cases: cleanLane?.summary?.cases ?? null,
      verified: cleanLane?.summary?.verified ?? null,
      reverted: cleanLane?.summary?.reverted ?? null,
    },
  });

  const optimizationLane = (ctx.artifacts.verify?.validations ?? []).find(
    (lane) => lane.id === "validate/optimization"
  );
  const optimizationConfigured = optimizationRequirementsEnabled(ctx);
  const optimizationChecks = new Map(
    (optimizationLane?.checks ?? []).map((check) => [check.name, check])
  );

  if (optimizationConfigured) {
    for (const [id, text, checkName] of OPTIMIZATION_REQUIREMENTS) {
      const check = optimizationChecks.get(checkName);
      const status = optimizationLane
        ? check?.status === "pass" ||
          (checkName === "COST" && check?.status === "skip")
          ? "pass"
          : check?.status === "fail"
            ? "fail"
            : "not-covered"
        : "not-covered";

      requirements.push({
        id,
        text,
        status,
        evidence: {
          lane: "validate/optimization",
          check: checkName,
          status: check?.status ?? null,
          detail: check?.detail ?? null,
        },
      });
    }
  }

  return requirements;
}

function laneRequirement({
  id,
  text,
  enabled,
  summary,
  configured,
}: LaneRequirementInput) {
  if (!enabled) {
    const requirement: RequirementRow = {
      id,
      text,
      status: "not-covered",
      evidence: { enabled: false, reason: "disabled" },
    };

    return requirement;
  }

  const expected = configured.length;

  if (expected === 0) {
    const requirement: RequirementRow = {
      id,
      text,
      status: "fail",
      evidence: {
        enabled: true,
        expected: 0,
        reason: "no lanes configured",
      },
    };

    return requirement;
  }

  if (!summary) {
    const requirement: RequirementRow = {
      id,
      text,
      status: "not-covered",
      evidence: { reason: "stage artifact missing" },
    };

    return requirement;
  }

  const ok =
    summary.failed === 0 &&
    summary.missing === 0 &&
    summary.skipped === 0 &&
    summary.passed === expected;

  const requirement: RequirementRow = {
    id,
    text,
    status: ok ? "pass" : "fail",
    evidence: {
      expected,
      passed: summary.passed,
      failed: summary.failed,
      skipped: summary.skipped,
      missing: summary.missing,
    },
  };

  return requirement;
}

function checkGit(ctx: StageContext, currentGit: EnvironmentGit | undefined) {
  const result = evaluateGitBinding(ctx.manifest, currentGit);

  return result.ok
    ? pass("git-binding", result.detail)
    : fail("git-binding", result.detail);
}

/**
 * 内容绑定：manifest 记录的工作树 hash 必须等于确认时重新计算的值。
 * commit 相同但文件被改写时 `git-binding` 看不出来，这一项能。
 */
function checkWorktree(
  ctx: StageContext,
  currentWorktree: EnvironmentWorktree | undefined
) {
  const result = evaluateWorktreeBinding(ctx.manifest, currentWorktree);
  const revalidationIssues = evaluateWorktreeRevalidation(
    ctx.manifest?.environment?.worktree,
    currentWorktree
  );
  const failures: JsonValue[] = [...result.issues, ...revalidationIssues];

  if (failures.length === 0) {
    return pass("worktree-binding", result.detail);
  }

  const base =
    typeof result.detail === "object" &&
    result.detail !== null &&
    !Array.isArray(result.detail)
      ? result.detail
      : {};

  return fail("worktree-binding", { ...base, failures });
}
