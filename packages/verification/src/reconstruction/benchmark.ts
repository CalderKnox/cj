import type { PluginObject } from "@babel/core";
import { transformSync } from "@cj/core/utils/babel.js";
import { verifyEquivalence } from "@cj/engine/equivalence.js";
import { cleanBundle } from "@cj/restore/clean.js";
import type { DecisionLog } from "@cj/restore/model/decision.js";
import { createStats } from "@cj/restore/model/stats.js";
import type { TransformStats } from "@cj/restore/model/stats.js";
import { rebuildBundle } from "@cj/restore/rebuild.js";
import { restoreProgram } from "@cj/restore/restore.js";
import { asyncAwaitPass } from "@cj/restore/transformer/async/await.js";
import { browserifyUnpackPass } from "@cj/restore/transformer/bundler/browserify.js";
import { webpackPass } from "@cj/restore/transformer/bundler/webpack.js";
import { classReconstructionPass } from "@cj/restore/transformer/class/class.js";
import { indirectJumpPass } from "@cj/restore/transformer/control-flow/indirect-jump-pass.js";
import { indirectCallPass } from "@cj/restore/transformer/inline/indirect-call-pass.js";
import { es6SyntaxPass } from "@cj/restore/transformer/syntax/es6.js";
import { typeScriptHelpersPass } from "@cj/restore/transformer/typescript/helpers.js";
import type { Context } from "z3-solver";

import { sha256, stableStringify } from "../vv/harness/stable.js";
import type {
  CaseProvenance,
  ExpectedDecision,
  ReconstructionCase,
} from "./cases/contract.js";
import { generateModuleCases } from "./cases/index.js";
import { checkCertificate, reconstructExpression } from "./certificate.js";
import type { Certificate } from "./certificate.js";
import {
  CORE_SUBSET,
  normalizeExpression,
  parseCoreExpression,
} from "./expression-core.js";
import { measureReconstruction } from "./fidelity.js";
import {
  generateCorpus,
  generateCffCase,
  generateCffLoopCase,
  generateIndirectCallCase,
  generateIndirectJumpCase,
  generateNativeSourceCase,
  INDIRECT_CALL_VARIANTS,
  INDIRECT_JUMP_VARIANTS,
} from "./generator.js";
import { compareOracles } from "./oracle.js";
import { RESTORE_FAMILIES } from "./restore-families.js";

type OracleComparison = Awaited<ReturnType<typeof compareOracles>>;
type MeasureResult = ReturnType<typeof measureReconstruction>;
type RebuildOutcome = ReturnType<typeof rebuildBundle>;

/** 程序级 evaluator 可接受的最小 case 形状。 */
interface ProgramLikeCase {
  id: string;
  original: string;
  obfuscated: string;
  config: unknown;
  provenance: CaseProvenance;
  variant?: string;
}

/** 三个 oracle 的适用方向；不适用方向不进入 oracle 通过率分母。 */
interface OracleApplicability {
  obfuscation: boolean;
  reconstruction: boolean;
}

/** benchmark 的单个 case 结果（按类别可选字段）。 */
export interface BenchmarkCase {
  id: string;
  kind: string;
  variant?: string;
  tier?: string;
  verdict?: "accept" | "refuse";
  original: string;
  obfuscated: string;
  canonical: string | null;
  reconstructed: string | null;
  canonicalExact: boolean;
  rawExact: boolean;
  obfuscationOracle: boolean | null;
  reconstructionOracle: boolean | null;
  oracleApplicable?: OracleApplicability;
  certificateChainValid?: boolean;
  oracle: {
    obfuscation: OracleComparison | null;
    reconstruction: OracleComparison | null;
    originalCanonical?: OracleComparison | null;
    obfuscatedReconstructed?: OracleComparison | null;
  };
  programCanonicalForm?: string | null;
  programCanonical?: string | null;
  programReconstructed?: string | null;
  programCanonicalExact?: boolean;
  programEvidence?: {
    canonicalStatus: string;
    reconstructedStatus: string;
    canonicalHash: string;
    reconstructedHash: string;
    replays: number;
  };
  indirectPassEvidence?: boolean;
  passAcceptDecisions?: number;
  passDisabledAcceptDecisions?: number;
  passEvidence?: boolean;
  passOutputDiffers?: boolean;
  refuseDecisionMatched?: boolean | null;
  passDecisions?: number | null;
  passOutputUnchanged?: boolean | null;
  expected?: ExpectedDecision;
  certificates: number;
  certificatesVerified: number;
  fidelity: {
    canonical: MeasureResult | null;
    raw: MeasureResult | null;
  };
  provenance: CaseProvenance;
  capability?: boolean;
  capabilityOpen?: boolean;
  capabilityMetricPassed?: boolean;
  pipelineAcceptDecisions?: number;
  pipelineRefuseMatched?: boolean;
  pipelineAcceptMatched?: boolean;
  pipelineDecisions?: number;
  productionRefuseOk?: boolean;
  passBehaviorPreserved?: boolean;
  passThrew?: boolean;
  equivalenceStatus?: string | null;
  canonicalEqual?: boolean | null;
}

/** 能力模块的 benchmark 声明。 */
interface CapabilitySpec {
  pass: string;
  transform: string;
  acceptMetric: string;
  refuseMetric: string;
  canonicalExact: boolean;
  open: boolean;
  create: (stats: TransformStats, sourceHash?: string) => PluginObject;
}

/** 单个能力指标的聚合结果。 */
export interface CapabilityMetric {
  moduleId: string;
  verdict: string;
  passed: number;
  total: number;
  rate: number;
  threshold: number;
  open: boolean;
}

/** `runBenchmark()` 选项。 */
interface BenchmarkOptions {
  context?: Context;
  count?: number;
  seed?: number;
  tier?: "proven" | "tested";
  includeCff?: boolean;
  includeNativeSource?: boolean;
  includeAliasTable?: boolean;
  includeFactoryTable?: boolean;
  includeNestedTable?: boolean;
  includeSliceTable?: boolean;
  includeArrayMethodTable?: boolean;
  includeJsonLiteral?: boolean;
  includeNumericBuiltin?: boolean;
  includeObjectGlobal?: boolean;
  includeSplitString?: boolean;
  includeArrayProjection?: boolean;
  includeSequenceSplit?: boolean;
  includeIndirectCall?: boolean;
  includeIndirectJump?: boolean;
  includeWebpack?: boolean;
  includeBrowserify?: boolean;
  includeEs6Syntax?: boolean;
  includeAsyncAwait?: boolean;
  includeClass?: boolean;
  includeTypeScriptHelpers?: boolean;
  bound?: number;
  maxRounds?: number;
  thresholds?: Record<string, number>;
}

/** 各能力模块的启用开关。 */
interface CapabilityIncludes {
  [moduleId: string]: boolean;
}

/** evaluator 的共享选项。 */
interface EvaluateOptions {
  context: Context;
  bound: number;
  maxRounds: number;
}

/**
 * 重建基准（inverse-problem benchmark）。
 *
 * 每个 expression case 依次验证：
 * 1. 混淆前后语义一致（独立 oracle：V8 / QuickJS / reference）；
 * 2. 原始表达式与混淆表达式各自进入**证明规范形**（proof normal form）；
 * 3. 两个规范形相同 ⇒ canonical exact recovery；
 * 4. 每一步重写证书都能被独立校验器重证明；
 * 5. 规范形与重建结果在三个 oracle 上一致。
 *
 * 主指标是 `canonicalExactRate`（对证明规范形的精确恢复），不是残留代理；
 * `rawExactRate` 只作为“是否连原始冗余也恢复”的次要信息。
 */
export const DEFAULT_THRESHOLDS = Object.freeze({
  canonicalExactRate: 0.95,
  oraclePassRate: 1,
  certificatePassRate: 1,
  programCanonicalExactRate: 1,
  nativeSourceCanonicalExactRate: 1,
  aliasTableCanonicalExactRate: 1,
  factoryTableCanonicalExactRate: 1,
  nestedTableCanonicalExactRate: 1,
  sliceTableCanonicalExactRate: 1,
  arrayMethodTableCanonicalExactRate: 1,
  jsonLiteralCanonicalExactRate: 1,
  numericBuiltinCanonicalExactRate: 1,
  objectGlobalCanonicalExactRate: 1,
  splitStringCanonicalExactRate: 1,
  arrayProjectionCanonicalExactRate: 1,
  sequenceSplitCanonicalExactRate: 1,
  indirectCallCanonicalExactRate: 1,
  indirectJumpCanonicalExactRate: 1,
  indirectCallRefuseDecisionRate: 1,
  indirectJumpRefuseDecisionRate: 1,
  webpackUnpackCanonicalExactRate: 1,
  webpackUnpackRefuseDecisionRate: 1,
  browserifyUnpackCanonicalExactRate: 1,
  browserifyUnpackRefuseDecisionRate: 1,
  es6SyntaxCanonicalExactRate: 1,
  es6SyntaxRefuseDecisionRate: 1,
  asyncAwaitCanonicalExactRate: 1,
  asyncAwaitRefuseDecisionRate: 1,
  classCanonicalExactRate: 1,
  classRefuseDecisionRate: 1,
  typescriptHelpersCanonicalExactRate: 1,
  typescriptHelpersRefuseDecisionRate: 1,
});

/**
 * Phase 3 capability 语料模块的 benchmark 声明（P3-C 接口的集成侧）。
 *
 * 每个模块声明：
 * - `pass` / `transform`：生产流水线中的裁决名与开关；
 * - `acceptMetric` / `refuseMetric`：指标名（与模块的 `benchmark` 字段一致）；
 * - `canonicalExact`：accept 是否要求 `restoreProgram(original)` 与
 *   `restoreProgram(obfuscated)` 逐字节相同。仅当 `original` 是真正的目标
 *   规范形时启用；bundler / async / TS 的 `original` 只是语义参考，无法
 *   与恢复出的内部绑定 / `__cjAsyncValue` 脚手架收敛，因此改用 O1
 *   （closed-runtime verified）+ O3（pass accept 证据）；
 * - `open`：沿用模块声明的 `status: "open"`，报告指标但不参与总状态门禁。
 */
const CAPABILITY_MODULES: Readonly<Record<string, CapabilitySpec>> =
  Object.freeze({
    webpack: {
      pass: "webpack",
      transform: "webpack",
      acceptMetric: "webpackUnpackCanonicalExactRate",
      refuseMetric: "webpackUnpackRefuseDecisionRate",
      canonicalExact: false,
      open: false,
      create: (stats, sourceHash) => webpackPass({ stats, sourceHash }),
    },
    browserify: {
      pass: "browserify",
      transform: "browserify",
      acceptMetric: "browserifyUnpackCanonicalExactRate",
      refuseMetric: "browserifyUnpackRefuseDecisionRate",
      canonicalExact: false,
      open: false,
      create: (stats) => browserifyUnpackPass(stats),
    },
    "es6-syntax": {
      pass: "es6Syntax",
      transform: "es6Syntax",
      acceptMetric: "es6SyntaxCanonicalExactRate",
      refuseMetric: "es6SyntaxRefuseDecisionRate",
      canonicalExact: false,
      open: false,
      create: (stats) => es6SyntaxPass({ stats }),
    },
    "async-await": {
      pass: "asyncAwait",
      transform: "asyncAwait",
      acceptMetric: "asyncAwaitCanonicalExactRate",
      refuseMetric: "asyncAwaitRefuseDecisionRate",
      canonicalExact: false,
      open: true,
      create: (stats) => asyncAwaitPass({ stats }),
    },
    class: {
      pass: "classReconstruction",
      transform: "classReconstruction",
      acceptMetric: "classCanonicalExactRate",
      refuseMetric: "classRefuseDecisionRate",
      canonicalExact: true,
      open: true,
      create: (stats) => classReconstructionPass({ stats }),
    },
    "typescript-helpers": {
      pass: "typescriptHelpers",
      transform: "typescriptHelpers",
      acceptMetric: "typescriptHelpersCanonicalExactRate",
      refuseMetric: "typescriptHelpersRefuseDecisionRate",
      canonicalExact: false,
      open: true,
      create: (stats, sourceHash) =>
        typeScriptHelpersPass({ stats, sourceHash }),
    },
  });

const CAPABILITY_MODULE_IDS = Object.freeze(Object.keys(CAPABILITY_MODULES));

/** 合并默认阈值并校验调用方覆盖：拒绝未知键、非有限值与 (0, 1] 外的值。 */
function validateThresholds(overrides?: Record<string, number>) {
  const entries: [string, number][] = Object.entries(DEFAULT_THRESHOLDS);

  if (overrides === undefined) {
    return Object.fromEntries(entries);
  }

  if (
    typeof overrides !== "object" ||
    overrides === null ||
    Array.isArray(overrides)
  ) {
    throw new Error("runBenchmark() thresholds must be an object");
  }

  for (const [key, value] of Object.entries(overrides)) {
    if (!Object.hasOwn(DEFAULT_THRESHOLDS, key)) {
      throw new Error(`runBenchmark() unknown threshold ${key}`);
    }

    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      value <= 0 ||
      value > 1
    ) {
      throw new Error(
        `runBenchmark() threshold ${key} must be a finite number in (0, 1]`
      );
    }

    entries.push([key, value]);
  }

  return Object.fromEntries(entries);
}

function requirePositiveSafeInteger(value: number, label: string) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`runBenchmark() ${label} must be a positive safe integer`);
  }

  return value;
}

function requireSafeInteger(value: number, label: string) {
  if (!Number.isSafeInteger(value)) {
    throw new Error(`runBenchmark() ${label} must be a safe integer`);
  }

  return value;
}

/** 运行重建基准并返回完整报告。 */
export async function runBenchmark(options: BenchmarkOptions = {}) {
  const context = options.context;

  if (!context) {
    throw new Error("runBenchmark() requires a z3 context");
  }

  const count = requirePositiveSafeInteger(options.count ?? 10, "count");
  const seed = requireSafeInteger(options.seed ?? 1, "seed");
  const tier = options.tier ?? "proven";
  const includeCff = options.includeCff ?? false;
  const includeNativeSource = options.includeNativeSource ?? false;

  if (tier !== "proven" && tier !== "tested") {
    throw new Error("runBenchmark() tier must be proven or tested");
  }

  const includeIndirectCall = options.includeIndirectCall ?? false;
  const includeIndirectJump = options.includeIndirectJump ?? false;
  const capabilityIncludes: CapabilityIncludes = {
    webpack: options.includeWebpack ?? false,
    browserify: options.includeBrowserify ?? false,
    "es6-syntax": options.includeEs6Syntax ?? false,
    "async-await": options.includeAsyncAwait ?? false,
    class: options.includeClass ?? false,
    "typescript-helpers": options.includeTypeScriptHelpers ?? false,
  };
  const bound = requirePositiveSafeInteger(options.bound ?? 1_048_576, "bound");
  const maxRounds = requirePositiveSafeInteger(
    options.maxRounds ?? 64,
    "maxRounds"
  );
  const thresholds = validateThresholds(options.thresholds);
  const expectedProgramKinds: string[] = [];

  const corpus = generateCorpus({ count, seed, tier });
  const cases: BenchmarkCase[] = [];

  for (const testCase of corpus.cases) {
    cases.push(
      await evaluateExpressionCase(testCase, { context, bound, maxRounds })
    );
  }

  const programCount = Math.max(1, Math.floor(count / 5));

  if (includeCff) {
    expectedProgramKinds.push("cff");

    for (let index = 0; index < programCount; index++) {
      for (const generate of [generateCffCase, generateCffLoopCase]) {
        const testCase: ProgramLikeCase = generate({ seed, index });
        cases.push(
          await evaluateProgramCase(
            testCase,
            "cff",
            testCase.variant ?? "linear"
          )
        );
      }
    }
  }

  if (includeNativeSource) {
    expectedProgramKinds.push("native-source");

    for (let index = 0; index < programCount; index++) {
      cases.push(
        await evaluateProgramCase(
          generateNativeSourceCase({ seed, index }),
          "native-source",
          "native-source-char"
        )
      );
    }
  }

  const restoreIncludes: Record<string, boolean> = {};

  for (const family of Object.values(RESTORE_FAMILIES)) {
    const enabled = options[family.enabled] ?? false;
    restoreIncludes[family.enabled] = enabled;

    if (!enabled) {
      continue;
    }

    expectedProgramKinds.push(family.kind);

    for (let index = 0; index < programCount; index++) {
      const testCase = family.generate({ seed, index });
      cases.push(
        await evaluateProgramCase(testCase, family.kind, family.variant)
      );
    }
  }

  if (includeIndirectCall) {
    expectedProgramKinds.push("indirect-call");

    for (let index = 0; index < INDIRECT_CALL_VARIANTS.length; index++) {
      const testCase = generateIndirectCallCase({ seed, index });

      cases.push(await evaluateIndirectCase(testCase, "indirect-call"));
    }
  }

  if (includeIndirectJump) {
    expectedProgramKinds.push("indirect-jump");

    for (let index = 0; index < INDIRECT_JUMP_VARIANTS.length; index++) {
      const testCase = generateIndirectJumpCase({ seed, index });

      cases.push(await evaluateIndirectCase(testCase, "indirect-jump"));
    }
  }

  for (const moduleId of CAPABILITY_MODULE_IDS) {
    if (!capabilityIncludes[moduleId]) {
      continue;
    }

    const spec = CAPABILITY_MODULES[moduleId];

    if (!spec) {
      continue;
    }

    const moduleCases = generateModuleCases(moduleId, { seed });

    for (const testCase of moduleCases) {
      cases.push(await evaluateCapabilityCase(moduleId, testCase, spec));
    }
  }

  const summary = summarize(
    cases,
    thresholds,
    capabilityIncludes,
    expectedProgramKinds
  );
  const corpusHash = sha256(
    stableStringify(
      cases.map((entry) => ({
        id: entry.id,
        originalHash: entry.provenance.originalHash,
        obfuscatedHash: entry.provenance.obfuscatedHash,
        configHash: entry.provenance.configHash,
      }))
    )
  );

  return {
    schemaVersion: 1,
    engine: "cj-reconstruction-benchmark-v0",
    subset: CORE_SUBSET.id,
    corpusHash,
    configHash: sha256(
      stableStringify({
        count,
        seed,
        tier,
        includeCff,
        includeNativeSource,
        ...restoreIncludes,
        includeIndirectCall,
        includeIndirectJump,
        ...capabilityIncludes,
        bound,
        maxRounds,
        thresholds,
      })
    ),
    cases,
    summary,
  };
}

/** `runBenchmark()` 的报告形状。 */
export type BenchmarkReport = Awaited<ReturnType<typeof runBenchmark>>;

async function evaluateExpressionCase(
  testCase: ReturnType<typeof generateCorpus>["cases"][number],
  options: EvaluateOptions
) {
  const { context, bound, maxRounds } = options;
  const provenance = verifiedProvenance(testCase);

  const obfuscationOracle = await compareOracles(
    testCase.original,
    testCase.obfuscated,
    { kind: "expression", env: testCase.env }
  );

  const canonical = await reconstructExpression(testCase.original, {
    context,
    bound,
    maxRounds,
  });
  const reconstructed = await reconstructExpression(testCase.obfuscated, {
    context,
    bound,
    maxRounds,
  });

  const reconstructionOracle = await compareOracles(
    canonical.code,
    reconstructed.code,
    { kind: "expression", env: testCase.env }
  );
  const originalCanonicalOracle = await compareOracles(
    testCase.original,
    canonical.code,
    { kind: "expression", env: testCase.env }
  );
  const obfuscatedReconstructedOracle = await compareOracles(
    testCase.obfuscated,
    reconstructed.code,
    { kind: "expression", env: testCase.env }
  );
  const canonicalChainValid = certificateChainValid(
    testCase.original,
    canonical.code,
    canonical.certificates
  );
  const reconstructedChainValid = certificateChainValid(
    testCase.obfuscated,
    reconstructed.code,
    reconstructed.certificates
  );
  const certificateChainValidResult =
    canonicalChainValid && reconstructedChainValid;

  const certificates = [
    ...canonical.certificates,
    ...reconstructed.certificates,
  ];
  const certificateChecks = await Promise.all(
    certificates.map((certificate) =>
      checkCertificate(certificate, { context, bound })
    )
  );
  const verifiedCertificates = certificateChecks.filter(
    (check) => check.ok
  ).length;

  const canonicalFidelity = measureReconstruction(
    canonical.code,
    reconstructed.code
  );
  const rawFidelity = measureReconstruction(
    testCase.original,
    reconstructed.code
  );
  const chainOk =
    reconstructionOracle.ok &&
    originalCanonicalOracle.ok &&
    obfuscatedReconstructedOracle.ok &&
    certificateChainValidResult;

  const result: BenchmarkCase = {
    id: testCase.id,
    kind: "expression",
    tier: testCase.tier,
    original: testCase.original,
    obfuscated: testCase.obfuscated,
    canonical: canonical.code,
    reconstructed: reconstructed.code,
    canonicalExact:
      chainOk && sameNormalizedSafe(canonical.code, reconstructed.code),
    rawExact: rawFidelity.exact,
    obfuscationOracle: obfuscationOracle.ok,
    reconstructionOracle: chainOk,
    oracleApplicable: { obfuscation: true, reconstruction: true },
    certificateChainValid: certificateChainValidResult,
    oracle: {
      obfuscation: obfuscationOracle,
      reconstruction: reconstructionOracle,
      originalCanonical: originalCanonicalOracle,
      obfuscatedReconstructed: obfuscatedReconstructedOracle,
    },
    certificates: certificates.length,
    certificatesVerified: certificateChainValidResult
      ? verifiedCertificates
      : 0,
    fidelity: {
      canonical: canonicalFidelity,
      raw: rawFidelity,
    },
    provenance,
  };

  return result;
}

async function measureProgramPair(testCase: ProgramLikeCase, kind: string) {
  const oracle = await compareOracles(testCase.original, testCase.obfuscated, {
    kind: "program",
  });
  const fidelity = measureReconstruction(
    testCase.original,
    testCase.obfuscated,
    { kind: "program" }
  );
  // 原生源码字符依赖沙箱，其他程序族使用严格还原。
  const canonicalize =
    kind === "native-source"
      ? (source: string) => cleanBundle(source, { sandbox: true, replays: 2 })
      : (source: string) => restoreProgram(source, { replays: 2 });
  const canonicalForm = await canonicalize(testCase.original);
  const reconstructedForm = await canonicalize(testCase.obfuscated);
  const canonicalHash = sha256(canonicalForm.code);
  const reconstructedHash = sha256(reconstructedForm.code);
  const bothVerified =
    canonicalForm.audit.status === "verified" &&
    reconstructedForm.audit.status === "verified" &&
    canonicalForm.audit.inputHash === sha256(testCase.original) &&
    reconstructedForm.audit.inputHash === sha256(testCase.obfuscated) &&
    canonicalForm.audit.outputHash === canonicalHash &&
    reconstructedForm.audit.outputHash === reconstructedHash;
  const programCanonicalExact =
    bothVerified && canonicalForm.code === reconstructedForm.code;
  const programOracle = programCanonicalExact
    ? await compareOracles(canonicalForm.code, reconstructedForm.code, {
        kind: "program",
      })
    : null;

  return {
    rawExact: fidelity.exact,
    obfuscationOracle: oracle.ok,
    reconstructionOracle: Boolean(programCanonicalExact && programOracle?.ok),
    oracleApplicable: { obfuscation: true, reconstruction: true },
    oracle: { obfuscation: oracle, reconstruction: programOracle },
    programCanonicalForm:
      kind === "native-source"
        ? ("closed-runtime-sandbox" as const)
        : ("closed-runtime-verified" as const),
    programCanonical: canonicalForm.code,
    programReconstructed: reconstructedForm.code,
    programCanonicalExact,
    programEvidence: {
      canonicalStatus: canonicalForm.audit.status,
      reconstructedStatus: reconstructedForm.audit.status,
      canonicalHash,
      reconstructedHash,
      replays: 2,
    },
    fidelity: { canonical: null, raw: fidelity },
  };
}

async function evaluateProgramCase(
  testCase: ProgramLikeCase,
  kind: string,
  variant: string
) {
  const { fidelity, ...measurement } = await measureProgramPair(testCase, kind);
  const result: BenchmarkCase = {
    id: testCase.id,
    kind,
    variant,
    tier: "tested",
    original: testCase.original,
    obfuscated: testCase.obfuscated,
    canonical: null,
    reconstructed: null,
    canonicalExact: false,
    ...measurement,
    certificates: 0,
    certificatesVerified: 0,
    fidelity,
    provenance: verifiedProvenance(testCase),
  };

  return result;
}

type IndirectKind = "indirect-call" | "indirect-jump";

/**
 * Phase 2 间接调用 / 间接跳转 case（P2-G 接入）。
 *
 * 两类证据分开计量：
 * - `accept`：original 与 obfuscated 都经 `restoreProgram` 得到 `verified`
 *   且逐字节相同（与 CFF / table 类别的程序级规范形同口径）；
 * - `refuse`：在 pass 级直接运行对应 resolver pass（P2-E / P2-F），必须
 *   记录一条 `reject` 且 `check` / `code` 命中语料期望，同时输出保持原样。
 *   这验证“每个拒绝形态都有裁决”，不把未命中的候选静默算作通过。
 *
 * `refuse` 不进入 canonical 分母；`accept` 不进入 refuse 分母。
 */
async function evaluateIndirectCase(
  testCase: ReturnType<typeof generateIndirectCallCase>,
  kind: IndirectKind
) {
  if (testCase.verdict === "refuse") {
    return evaluateIndirectRefuseCase(testCase, kind);
  }

  return evaluateIndirectAcceptCase(testCase, kind);
}

/**
 * H1 非空洞证据：生产 `rebuildBundle()` 流水线必须记录至少一条对应
 * `indirectCall` / `indirectJump` accept，且关闭该 transform 的同一输入
 * 必须没有任何 accept。canonical 相等可能是既有 pass 收敛的副作用，不能
 * 单独证明间接 pass 生效。
 */
function indirectPassEvidence(code: string, kind: IndirectKind) {
  const pass = kind === "indirect-call" ? "indirectCall" : "indirectJump";
  const enabled = rebuildBundle(code, { adjudication: "full" });
  const disabled = rebuildBundle(code, {
    adjudication: "full",
    transforms: { [pass]: false },
  });
  const enabledAccepts = countPassDecisions(enabled, pass, "accept");
  const disabledAccepts = countPassDecisions(disabled, pass, "accept");
  const enabledAcceptEvidence = countPassDecisions(
    enabled,
    pass,
    "accept",
    true
  );
  const inputHash = sha256(code);
  const enabledAuditOk =
    enabled.audit.status === "verified" &&
    enabled.audit.inputHash === inputHash &&
    enabled.audit.outputHash === sha256(enabled.code);
  const disabledAuditOk =
    disabled.audit.status === "verified" &&
    disabled.audit.inputHash === inputHash &&
    disabled.audit.outputHash === sha256(disabled.code);
  const outputDiffers = enabled.code !== disabled.code;

  return {
    pass,
    enabledAccepts,
    disabledAccepts,
    applied:
      enabledAcceptEvidence > 0 &&
      enabledAccepts > 0 &&
      disabledAccepts === 0 &&
      enabledAuditOk &&
      disabledAuditOk,
    outputDiffers,
  };
}

async function evaluateIndirectAcceptCase(
  testCase: ReturnType<typeof generateIndirectCallCase>,
  kind: IndirectKind
) {
  const provenance = verifiedProvenance(testCase);
  const { fidelity, programEvidence, ...measurement } =
    await measureProgramPair(testCase, kind);

  // H1：canonical 相等本身可能是空洞的——现有 literal-table / inline /
  // scalar pass 也可能把间接调用形态收敛成同一输出。这里额外要求生产
  // 流水线真的记录 `indirectCall` / `indirectJump` accept，并用关闭该
  // transform 的同一输入作为对照：对照组必须没有任何 accept 裁决。
  const passEvidence = indirectPassEvidence(testCase.obfuscated, kind);

  const result: BenchmarkCase = {
    id: testCase.id,
    kind,
    variant: testCase.variant,
    tier: "tested",
    verdict: "accept",
    original: testCase.original,
    obfuscated: testCase.obfuscated,
    canonical: null,
    reconstructed: null,
    canonicalExact: false,
    ...measurement,
    indirectPassEvidence: passEvidence.applied,
    passAcceptDecisions: passEvidence.enabledAccepts,
    passDisabledAcceptDecisions: passEvidence.disabledAccepts,
    passEvidence: passEvidence.applied,
    passOutputDiffers: passEvidence.outputDiffers,
    programEvidence,
    refuseDecisionMatched: null,
    passDecisions: null,
    passOutputUnchanged: null,
    expected: testCase.config.expected,
    certificates: 0,
    certificatesVerified: 0,
    fidelity,
    provenance,
  };

  return result;
}

async function evaluateIndirectRefuseCase(
  testCase: ReturnType<typeof generateIndirectCallCase>,
  kind: IndirectKind
) {
  const provenance = verifiedProvenance(testCase);
  const oracle = await compareOracles(testCase.original, testCase.obfuscated, {
    kind: "program",
  });
  const binding =
    kind === "indirect-call"
      ? { pass: "indirectCall", create: indirectCallPass }
      : { pass: "indirectJump", create: indirectJumpPass };
  const stats = createStats();
  const output = transformSync(testCase.obfuscated, {
    filename: `${testCase.id}.js`,
    sourceType: "script",
    plugins: [
      asPluginItem(
        binding.create({
          stats,
          sourceHash: provenance.obfuscatedHash,
        })
      ),
    ],
  });
  const baseline = transformSync(testCase.obfuscated, {
    filename: `${testCase.id}.js`,
    sourceType: "script",
    plugins: [],
  });
  const entries = stats.decisions.entries.filter(
    (entry) => entry.pass === binding.pass
  );
  const expected = testCase.config.expected;
  const refuseDecisionMatched = entries.some(
    (entry) =>
      entry.verdict === "reject" &&
      entry.check === expected.check &&
      entry.code === expected.code
  );

  const result: BenchmarkCase = {
    id: testCase.id,
    kind,
    variant: testCase.variant,
    tier: "tested",
    verdict: "refuse",
    original: testCase.original,
    obfuscated: testCase.obfuscated,
    canonical: null,
    reconstructed: null,
    canonicalExact: false,
    rawExact: false,
    // refuse 不要求重建：obfuscation oracle 实际运行，reconstruction oracle
    // 不适用（null），不参与 oraclePassRate 分母。
    obfuscationOracle: oracle.ok,
    reconstructionOracle: null,
    oracleApplicable: { obfuscation: true, reconstruction: false },
    oracle: { obfuscation: oracle, reconstruction: null },
    programCanonicalForm: null,
    programCanonical: null,
    programReconstructed: null,
    programCanonicalExact: false,
    refuseDecisionMatched,
    passDecisions: entries.length,
    passOutputUnchanged: sameOutputCode(output, baseline),
    expected,
    certificates: 0,
    certificatesVerified: 0,
    fidelity: { canonical: null, raw: null },
    provenance,
  };

  return result;
}

function countPassDecisions(
  result: RebuildOutcome,
  pass: string,
  verdict: string,
  requireEvidence = false
) {
  return decisionEntries(result).filter(
    (entry) =>
      entry.pass === pass &&
      entry.verdict === verdict &&
      (!requireEvidence ||
        (typeof entry.evidence === "object" &&
          entry.evidence !== null &&
          typeof entry.evidenceHash === "string" &&
          entry.evidenceHash.length > 0))
  ).length;
}

/**
 * Phase 3 capability case 评估（P3-C benchmark 声明的 evaluator）。
 *
 * accept 证据 = 生产流水线记录 pass accept + 关闭该 transform 的对照记录 0 条
 * accept + closed-runtime `verified`；`canonicalExact` 模块再要求
 * `restoreProgram(original)` 与 `restoreProgram(obfuscated)` 逐字节相同。
 * refuse 在 pass 级单独运行，要求期望的 `check` / `code` reject 且输出与
 * 未运行 pass 的基线逐字节相同（避免前置 pass 改写形态造成假拒绝）。
 */
async function evaluateCapabilityCase(
  moduleId: string,
  testCase: ReconstructionCase,
  spec: CapabilitySpec
) {
  if (testCase.verdict === "refuse") {
    return evaluateCapabilityRefuseCase(moduleId, testCase, spec);
  }

  return evaluateCapabilityAcceptCase(moduleId, testCase, spec);
}

async function evaluateCapabilityAcceptCase(
  moduleId: string,
  testCase: ReconstructionCase,
  spec: CapabilitySpec
) {
  const provenance = verifiedProvenance(testCase);
  const enabled = rebuildBundle(testCase.obfuscated, { adjudication: "full" });
  const disabled = rebuildBundle(testCase.obfuscated, {
    adjudication: "full",
    transforms: { [spec.transform]: false },
  });
  const pipelineAccepts = countPassDecisions(enabled, spec.pass, "accept");
  const disabledAccepts = countPassDecisions(disabled, spec.pass, "accept");

  // pass 级证据：直接运行能力 pass，避免 buildPlugins 的前置折叠把目标
  // 形态先行化简（例如模板串 / 属性简写），使“能力本身能否恢复”被掩盖。
  // 生产流水线仍需 static verified，且关闭 transform 后不得出现 accept。
  const passStats = createStats();
  let passThrew = false;

  try {
    transformSync(testCase.obfuscated, {
      filename: `${testCase.id}.js`,
      sourceType: sourceTypeOf(testCase.config.sourceType),
      plugins: [
        asPluginItem(spec.create(passStats, provenance.obfuscatedHash)),
      ],
    });
  } catch {
    passThrew = true;
  }

  const passAccepts = passThrew
    ? 0
    : passStats.decisions.entries.filter(
        (entry) => entry.pass === spec.pass && entry.verdict === "accept"
      ).length;
  const bundleOk = enabled.audit.status === "verified";
  // H1/H2：必须同时满足
  // - pass 本身能恢复该形态（solo accept）；
  // - 生产 `rebuildBundle()` 记录的同一 pass accept > 0（不是“未注册也通过”）；
  // - 关闭该 transform 的生产对照不再记录 accept。
  const passEvidence =
    !passThrew &&
    passAccepts > 0 &&
    pipelineAccepts > 0 &&
    disabledAccepts === 0;

  let equivalenceStatus: string | null = "skipped";
  let canonicalEqual: boolean | null = null;

  if (bundleOk && passEvidence) {
    const obfuscatedForm = await restoreProgram(testCase.obfuscated, {
      replays: 2,
    });

    equivalenceStatus = obfuscatedForm.audit.status;

    if (spec.canonicalExact && equivalenceStatus === "verified") {
      const originalForm = await restoreProgram(testCase.original, {
        replays: 2,
      });

      canonicalEqual =
        originalForm.audit.status === "verified" &&
        originalForm.code === obfuscatedForm.code;
    }
  }

  const verified = equivalenceStatus === "verified";
  const capabilityMetricPassed =
    bundleOk &&
    passEvidence &&
    verified &&
    (!spec.canonicalExact || canonicalEqual === true);

  const result: BenchmarkCase = {
    id: testCase.id,
    kind: moduleId,
    variant: testCase.variant,
    tier: "tested",
    verdict: "accept",
    capability: true,
    capabilityOpen: spec.open,
    original: testCase.original,
    obfuscated: testCase.obfuscated,
    canonical: null,
    reconstructed: null,
    canonicalExact: spec.canonicalExact ? canonicalEqual === true : false,
    rawExact: false,
    obfuscationOracle: null,
    reconstructionOracle: null,
    oracleApplicable: { obfuscation: false, reconstruction: false },
    oracle: { obfuscation: null, reconstruction: null },
    programCanonicalForm: "closed-runtime-verified",
    programCanonical: null,
    programReconstructed: null,
    programCanonicalExact: canonicalEqual === true,
    capabilityMetricPassed,
    passEvidence,
    passAcceptDecisions: passAccepts,
    pipelineAcceptDecisions: pipelineAccepts,
    passDisabledAcceptDecisions: disabledAccepts,
    passThrew,
    equivalenceStatus,
    canonicalEqual,
    expected: testCase.config.expected,
    certificates: 0,
    certificatesVerified: 0,
    fidelity: { canonical: null, raw: null },
    provenance,
  };

  return result;
}

async function evaluateCapabilityRefuseCase(
  moduleId: string,
  testCase: ReconstructionCase,
  spec: CapabilitySpec
) {
  const provenance = verifiedProvenance(testCase);
  const stats = createStats();
  const sourceType = sourceTypeOf(testCase.config.sourceType);
  const options = { filename: `${testCase.id}.js`, sourceType };
  let output: ReturnType<typeof transformSync> = null;
  let baseline: ReturnType<typeof transformSync> = null;
  let passThrew = false;

  try {
    output = transformSync(testCase.obfuscated, {
      ...options,
      plugins: [asPluginItem(spec.create(stats, provenance.obfuscatedHash))],
    });
    baseline = transformSync(testCase.obfuscated, { ...options, plugins: [] });
  } catch {
    passThrew = true;
  }

  const entries = stats.decisions.entries.filter(
    (entry) => entry.pass === spec.pass
  );
  const expected = testCase.config.expected;
  const refuseDecisionMatched = entries.some(
    (entry) =>
      entry.verdict === "reject" &&
      entry.check === expected.check &&
      entry.code === expected.code
  );
  const passOutputUnchanged = sameOutputCode(output, baseline, passThrew);

  // 生产拒绝证据（where applicable）：若生产流水线中该 pass 看到了候选，
  // 它不得 accept；若记录 reject，语料期望的 check/code 或同一 fail-closed
  // 路径下更具体的 reject 都算通过（精确 check/code 已由 pass 级证据断言）。
  // 若前置 pass 已消费目标形态（pipelineDecisions === 0），由 pass 级证据
  // 单独保证拒绝路径，不把“未到达”误算成通过或失败。
  let pipelineRefuseMatched = false;
  let pipelineAcceptMatched = false;
  let pipelineDecisions = 0;
  let productionRefuseOk = true;

  try {
    const production = rebuildBundle(testCase.obfuscated, {
      adjudication: "full",
    });
    const pipelineEntries = decisionEntries(production).filter(
      (entry) => entry.pass === spec.pass
    );

    pipelineDecisions = pipelineEntries.length;
    pipelineRefuseMatched = pipelineEntries.some(
      (entry) =>
        entry.verdict === "reject" &&
        entry.check === expected.check &&
        entry.code === expected.code
    );
    pipelineAcceptMatched = pipelineEntries.some(
      (entry) => entry.verdict === "accept"
    );
    // 生产证据：
    // - pass 没看到候选（被前置 pass 消费）→ 不适用；
    // - 生产记录了其它 accept → 原始形态已被合法归一化，精确 reject 由
    //   pass 级证据断言；
    // - 生产只看到 reject → 必须命中语料期望的 check/code。
    productionRefuseOk =
      pipelineDecisions === 0 || pipelineAcceptMatched || pipelineRefuseMatched;
  } catch {
    productionRefuseOk = false;
  }

  // 目标候选必须被拒绝；但多类别 pass（ES6+）可能同时合法改写同一程序里的
  // 其它类别。此时用 closed-runtime 等价证明“拒绝目标形态后行为仍未改变”，
  // 而不是要求整段代码逐字节不变。模块源码无法执行，只接受原样输出。
  let behaviorEquivalent = passOutputUnchanged;
  let equivalenceStatus: string | null = passOutputUnchanged
    ? "identical"
    : null;

  if (
    !passOutputUnchanged &&
    !passThrew &&
    sourceType !== "module" &&
    output?.code
  ) {
    const equivalence = await verifyEquivalence(
      testCase.obfuscated,
      output.code,
      { replays: 2 }
    );

    equivalenceStatus = equivalence.status;
    behaviorEquivalent = equivalence.status === "equivalent";
  }

  const capabilityMetricPassed =
    refuseDecisionMatched && behaviorEquivalent && productionRefuseOk;

  const result: BenchmarkCase = {
    id: testCase.id,
    kind: moduleId,
    variant: testCase.variant,
    tier: "tested",
    verdict: "refuse",
    capability: true,
    capabilityOpen: spec.open,
    original: testCase.original,
    obfuscated: testCase.obfuscated,
    canonical: null,
    reconstructed: null,
    canonicalExact: false,
    rawExact: false,
    obfuscationOracle: null,
    reconstructionOracle: null,
    oracleApplicable: { obfuscation: false, reconstruction: false },
    oracle: { obfuscation: null, reconstruction: null },
    programCanonicalForm: null,
    programCanonical: null,
    programReconstructed: null,
    programCanonicalExact: false,
    capabilityMetricPassed,
    refuseDecisionMatched,
    pipelineRefuseMatched,
    pipelineAcceptMatched,
    pipelineDecisions,
    productionRefuseOk,
    passDecisions: entries.length,
    passOutputUnchanged,
    passBehaviorPreserved: behaviorEquivalent,
    equivalenceStatus,
    passThrew,
    expected,
    certificates: 0,
    certificatesVerified: 0,
    fidelity: { canonical: null, raw: null },
    provenance,
  };

  return result;
}

/**
 * 把 capability case 聚合为模块声明的 metric / threshold。
 */
function summarizeCapabilities(
  cases: readonly BenchmarkCase[],
  thresholds: Record<string, number>,
  capabilityIncludes: Record<string, boolean>
) {
  const metrics: Record<string, CapabilityMetric> = {};

  for (const moduleId of CAPABILITY_MODULE_IDS) {
    if (!capabilityIncludes[moduleId]) {
      continue;
    }

    const spec = CAPABILITY_MODULES[moduleId];

    if (!spec) {
      continue;
    }

    const moduleCases = cases.filter(
      (entry) => entry.capability && entry.kind === moduleId
    );
    const accepts = moduleCases.filter((entry) => entry.verdict === "accept");
    const refusals = moduleCases.filter((entry) => entry.verdict === "refuse");
    const acceptPassed = accepts.filter(
      (entry) => entry.capabilityMetricPassed
    ).length;
    const refusePassed = refusals.filter(
      (entry) => entry.capabilityMetricPassed
    ).length;

    metrics[spec.acceptMetric] = {
      moduleId,
      verdict: "accept",
      passed: acceptPassed,
      total: accepts.length,
      rate: rate(acceptPassed, accepts.length),
      threshold: thresholds[spec.acceptMetric] ?? 1,
      open: spec.open,
    };
    metrics[spec.refuseMetric] = {
      moduleId,
      verdict: "refuse",
      passed: refusePassed,
      total: refusals.length,
      rate: rate(refusePassed, refusals.length),
      threshold: thresholds[spec.refuseMetric] ?? 1,
      open: spec.open,
    };
  }

  return metrics;
}

/** 读取阈值：显式覆盖优先，否则退回 `DEFAULT_THRESHOLDS`。 */
function thresholdOf(
  thresholds: Record<string, number>,
  key: keyof typeof DEFAULT_THRESHOLDS
) {
  return thresholds[key] ?? DEFAULT_THRESHOLDS[key];
}

function programMetric(cases: readonly BenchmarkCase[], kind: string) {
  const group = cases.filter((entry) => entry.kind === kind);
  const total = group.length;
  const exact = group.filter((entry) => entry.programCanonicalExact).length;

  return {
    total,
    exact,
    rate: rate(exact, total),
    confidence: wilsonInterval(exact, total),
  };
}

function indirectMetrics(cases: readonly BenchmarkCase[], kind: IndirectKind) {
  const group = cases.filter((entry) => entry.kind === kind);
  const accepts = group.filter((entry) => entry.verdict === "accept");
  const refusals = group.filter((entry) => entry.verdict === "refuse");
  const exact = accepts.filter(
    (entry) => entry.programCanonicalExact && entry.indirectPassEvidence
  ).length;
  const evidence = accepts.filter((entry) => entry.indirectPassEvidence).length;
  const refused = refusals.filter(
    (entry) => entry.refuseDecisionMatched && entry.passOutputUnchanged
  ).length;
  return {
    total: group.length,
    accepted: accepts.length,
    refused: refusals.length,
    exact,
    evidence,
    matched: refused,
    exactRate: rate(exact, accepts.length),
    evidenceRate: rate(evidence, accepts.length),
    refusalRate: rate(refused, refusals.length),
    exactConfidence: wilsonInterval(exact, accepts.length),
    refusalConfidence: wilsonInterval(refused, refusals.length),
  };
}

function summarize(
  cases: readonly BenchmarkCase[],
  thresholds: Record<string, number>,
  capabilityIncludes: Record<string, boolean> = {},
  expectedProgramKinds: readonly string[] = []
) {
  const enabledKinds = new Set(expectedProgramKinds);
  const expressionCases = cases.filter((entry) => entry.kind === "expression");
  const program = programMetric(cases, "cff");
  const nativeSource = programMetric(cases, "native-source");
  const aliasTable = programMetric(cases, RESTORE_FAMILIES.aliasTable.kind);
  const factoryTable = programMetric(cases, RESTORE_FAMILIES.factoryTable.kind);
  const nestedTable = programMetric(cases, RESTORE_FAMILIES.nestedTable.kind);
  const sliceTable = programMetric(cases, RESTORE_FAMILIES.sliceTable.kind);
  const arrayMethodTable = programMetric(
    cases,
    RESTORE_FAMILIES.arrayMethodTable.kind
  );
  const jsonLiteral = programMetric(cases, RESTORE_FAMILIES.jsonLiteral.kind);
  const numericBuiltin = programMetric(
    cases,
    RESTORE_FAMILIES.numericBuiltin.kind
  );
  const objectGlobal = programMetric(cases, RESTORE_FAMILIES.objectGlobal.kind);
  const splitString = programMetric(cases, RESTORE_FAMILIES.splitString.kind);
  const arrayProjection = programMetric(
    cases,
    RESTORE_FAMILIES.arrayProjection.kind
  );
  const sequenceSplit = programMetric(
    cases,
    RESTORE_FAMILIES.sequenceSplit.kind
  );
  const call = indirectMetrics(cases, "indirect-call");
  const jump = indirectMetrics(cases, "indirect-jump");
  const canonicalExact = expressionCases.filter(
    (entry) => entry.canonicalExact
  ).length;
  const rawExact = expressionCases.filter((entry) => entry.rawExact).length;
  const oracleCases = cases.filter(oracleIsApplicable);
  const oraclePass = oracleCases.filter(oraclePasses).length;
  const certificateTotal = cases.reduce(
    (total, entry) => total + entry.certificates,
    0
  );
  const certificateVerified = cases.reduce(
    (total, entry) => total + entry.certificatesVerified,
    0
  );

  const canonicalRate = rate(canonicalExact, expressionCases.length);
  const oracleRate = rate(oraclePass, oracleCases.length);
  const certificateRate =
    certificateTotal === 0 ? 0 : rate(certificateVerified, certificateTotal);

  // Phase 3 capability 指标：模块声明的 metric / threshold / evaluator。
  // `open` 指标只报告，不参与总状态门禁。
  const capabilityMetrics = summarizeCapabilities(
    cases,
    thresholds,
    capabilityIncludes
  );
  const capabilityFlat: Record<string, number> = {};

  for (const [metric, entry] of Object.entries(capabilityMetrics)) {
    capabilityFlat[metric.replace(/Rate$/, "")] = entry.passed;
    capabilityFlat[metric] = entry.rate;
  }

  const programMetrics = [
    [program, "programCanonicalExactRate", "cff"],
    [nativeSource, "nativeSourceCanonicalExactRate", "native-source"],
    [
      aliasTable,
      "aliasTableCanonicalExactRate",
      RESTORE_FAMILIES.aliasTable.kind,
    ],
    [
      factoryTable,
      "factoryTableCanonicalExactRate",
      RESTORE_FAMILIES.factoryTable.kind,
    ],
    [
      nestedTable,
      "nestedTableCanonicalExactRate",
      RESTORE_FAMILIES.nestedTable.kind,
    ],
    [
      sliceTable,
      "sliceTableCanonicalExactRate",
      RESTORE_FAMILIES.sliceTable.kind,
    ],
    [
      arrayMethodTable,
      "arrayMethodTableCanonicalExactRate",
      RESTORE_FAMILIES.arrayMethodTable.kind,
    ],
    [
      jsonLiteral,
      "jsonLiteralCanonicalExactRate",
      RESTORE_FAMILIES.jsonLiteral.kind,
    ],
    [
      numericBuiltin,
      "numericBuiltinCanonicalExactRate",
      RESTORE_FAMILIES.numericBuiltin.kind,
    ],
    [
      objectGlobal,
      "objectGlobalCanonicalExactRate",
      RESTORE_FAMILIES.objectGlobal.kind,
    ],
    [
      splitString,
      "splitStringCanonicalExactRate",
      RESTORE_FAMILIES.splitString.kind,
    ],
    [
      arrayProjection,
      "arrayProjectionCanonicalExactRate",
      RESTORE_FAMILIES.arrayProjection.kind,
    ],
    [
      sequenceSplit,
      "sequenceSplitCanonicalExactRate",
      RESTORE_FAMILIES.sequenceSplit.kind,
    ],
  ] as const;

  const expectedCountsOk =
    expressionCases.length > 0 &&
    expectedProgramKinds.every((kind) =>
      cases.some((entry) => entry.kind === kind)
    ) &&
    (!enabledKinds.has("indirect-call") ||
      (call.accepted > 0 && call.refused > 0)) &&
    (!enabledKinds.has("indirect-jump") ||
      (jump.accepted > 0 && jump.refused > 0));

  const capabilityStatusOk = Object.values(capabilityMetrics).every(
    (entry) => entry.total > 0 && (entry.open || entry.rate >= entry.threshold)
  );

  return {
    cases: cases.length,
    expressionCases: expressionCases.length,
    cffCases: program.total,
    nativeSourceCases: nativeSource.total,
    aliasTableCases: aliasTable.total,
    factoryTableCases: factoryTable.total,
    nestedTableCases: nestedTable.total,
    sliceTableCases: sliceTable.total,
    arrayMethodTableCases: arrayMethodTable.total,
    jsonLiteralCases: jsonLiteral.total,
    numericBuiltinCases: numericBuiltin.total,
    objectGlobalCases: objectGlobal.total,
    splitStringCases: splitString.total,
    arrayProjectionCases: arrayProjection.total,
    sequenceSplitCases: sequenceSplit.total,
    indirectCallCases: call.total,
    indirectCallAcceptCases: call.accepted,
    indirectCallRefuseCases: call.refused,
    indirectJumpCases: jump.total,
    indirectJumpAcceptCases: jump.accepted,
    indirectJumpRefuseCases: jump.refused,
    canonicalExact,
    canonicalExactRate: canonicalRate,
    programCanonicalExact: program.exact,
    programCanonicalExactRate: program.rate,
    nativeSourceCanonicalExact: nativeSource.exact,
    nativeSourceCanonicalExactRate: nativeSource.rate,
    aliasTableCanonicalExact: aliasTable.exact,
    aliasTableCanonicalExactRate: aliasTable.rate,
    factoryTableCanonicalExact: factoryTable.exact,
    factoryTableCanonicalExactRate: factoryTable.rate,
    nestedTableCanonicalExact: nestedTable.exact,
    nestedTableCanonicalExactRate: nestedTable.rate,
    sliceTableCanonicalExact: sliceTable.exact,
    sliceTableCanonicalExactRate: sliceTable.rate,
    arrayMethodTableCanonicalExact: arrayMethodTable.exact,
    arrayMethodTableCanonicalExactRate: arrayMethodTable.rate,
    jsonLiteralCanonicalExact: jsonLiteral.exact,
    jsonLiteralCanonicalExactRate: jsonLiteral.rate,
    numericBuiltinCanonicalExact: numericBuiltin.exact,
    numericBuiltinCanonicalExactRate: numericBuiltin.rate,
    objectGlobalCanonicalExact: objectGlobal.exact,
    objectGlobalCanonicalExactRate: objectGlobal.rate,
    splitStringCanonicalExact: splitString.exact,
    splitStringCanonicalExactRate: splitString.rate,
    arrayProjectionCanonicalExact: arrayProjection.exact,
    arrayProjectionCanonicalExactRate: arrayProjection.rate,
    sequenceSplitCanonicalExact: sequenceSplit.exact,
    sequenceSplitCanonicalExactRate: sequenceSplit.rate,
    indirectCallCanonicalExact: call.exact,
    indirectCallCanonicalExactRate: call.exactRate,
    indirectJumpCanonicalExact: jump.exact,
    indirectJumpCanonicalExactRate: jump.exactRate,
    indirectCallRefuseDecision: call.matched,
    indirectCallRefuseDecisionRate: call.refusalRate,
    indirectJumpRefuseDecision: jump.matched,
    indirectJumpRefuseDecisionRate: jump.refusalRate,
    indirectCallPassEvidence: call.evidence,
    indirectCallPassEvidenceRate: call.evidenceRate,
    indirectJumpPassEvidence: jump.evidence,
    indirectJumpPassEvidenceRate: jump.evidenceRate,
    capabilities: capabilityMetrics,
    ...capabilityFlat,
    rawExact,
    rawExactRate: rate(rawExact, expressionCases.length),
    oraclePass,
    oracleApplicableCases: oracleCases.length,
    oraclePassRate: oracleRate,
    certificates: certificateTotal,
    certificatesVerified: certificateVerified,
    certificatePassRate: certificateRate,
    confidence: {
      canonicalExact: wilsonInterval(canonicalExact, expressionCases.length),
      programCanonicalExact: program.confidence,
      nativeSourceCanonicalExact: nativeSource.confidence,
      aliasTableCanonicalExact: aliasTable.confidence,
      factoryTableCanonicalExact: factoryTable.confidence,
      nestedTableCanonicalExact: nestedTable.confidence,
      sliceTableCanonicalExact: sliceTable.confidence,
      arrayMethodTableCanonicalExact: arrayMethodTable.confidence,
      jsonLiteralCanonicalExact: jsonLiteral.confidence,
      numericBuiltinCanonicalExact: numericBuiltin.confidence,
      objectGlobalCanonicalExact: objectGlobal.confidence,
      splitStringCanonicalExact: splitString.confidence,
      arrayProjectionCanonicalExact: arrayProjection.confidence,
      sequenceSplitCanonicalExact: sequenceSplit.confidence,
      indirectCallCanonicalExact: call.exactConfidence,
      indirectJumpCanonicalExact: jump.exactConfidence,
      indirectCallRefuseDecision: call.refusalConfidence,
      indirectJumpRefuseDecision: jump.refusalConfidence,
      oraclePass: wilsonInterval(oraclePass, oracleCases.length),
    },
    thresholds,
    status:
      expectedCountsOk &&
      oracleCases.length > 0 &&
      canonicalRate >= thresholdOf(thresholds, "canonicalExactRate") &&
      oracleRate >= thresholdOf(thresholds, "oraclePassRate") &&
      certificateTotal > 0 &&
      certificateRate >= thresholdOf(thresholds, "certificatePassRate") &&
      programMetrics.every(([metric, threshold, kind]) =>
        enabledKinds.has(kind)
          ? metric.total > 0 &&
            metric.rate >= thresholdOf(thresholds, threshold)
          : metric.total === 0 ||
            metric.rate >= thresholdOf(thresholds, threshold)
      ) &&
      (call.accepted === 0 ||
        call.exactRate >=
          thresholdOf(thresholds, "indirectCallCanonicalExactRate")) &&
      (jump.accepted === 0 ||
        jump.exactRate >=
          thresholdOf(thresholds, "indirectJumpCanonicalExactRate")) &&
      (call.refused === 0 ||
        call.refusalRate >=
          thresholdOf(thresholds, "indirectCallRefuseDecisionRate")) &&
      (jump.refused === 0 ||
        jump.refusalRate >=
          thresholdOf(thresholds, "indirectJumpRefuseDecisionRate")) &&
      capabilityStatusOk
        ? "pass"
        : "open",
  };
}

/** benchmark 汇总形状。 */
export type BenchmarkSummary = ReturnType<typeof summarize>;

/** Babel 变换结果中与“输出未改变”比较相关的字段。 */
interface TransformOutput {
  code?: string | null;
}

/**
 * 两次 transformSync 输出是否逐字节相同。
 *
 * 任一侧没有产出代码、或 pass 执行抛错，都不能把“双方都缺失输出”当成
 * 未改变；否则拒绝路径会在 pass 崩溃时空洞通过。
 */
export function sameOutputCode(
  left: TransformOutput | null | undefined,
  right: TransformOutput | null | undefined,
  threw = false
) {
  if (
    threw ||
    typeof left?.code !== "string" ||
    typeof right?.code !== "string"
  ) {
    return false;
  }

  return left.code === right.code;
}

function normalizedKey(source: string) {
  try {
    return stableStringify(normalizeExpression(parseCoreExpression(source)));
  } catch {
    return null;
  }
}

function sameNormalizedSafe(left: string, right: string) {
  const leftKey = normalizedKey(left);
  const rightKey = normalizedKey(right);

  return leftKey !== null && leftKey === rightKey;
}

function certificateChainValid(
  start: string,
  output: string,
  certificates: readonly Certificate[]
) {
  const startKey = normalizedKey(start);
  const outputKey = normalizedKey(output);

  if (startKey === null || outputKey === null) {
    return false;
  }

  let current = startKey;

  for (const certificate of certificates) {
    const beforeKey = normalizedKey(certificate.before.source);
    const afterKey = normalizedKey(certificate.after.source);

    if (beforeKey === null || afterKey === null || beforeKey !== current) {
      return false;
    }

    current = afterKey;
  }

  return current === outputKey;
}

interface ProvenanceSourceCase {
  id: string;
  original: string;
  obfuscated: string;
  config: unknown;
  provenance: CaseProvenance;
}

function verifiedProvenance(testCase: ProvenanceSourceCase) {
  const originalHash = sha256(testCase.original);
  const obfuscatedHash = sha256(testCase.obfuscated);
  let configHash: string;

  try {
    configHash = sha256(stableStringify(testCase.config));
  } catch (error) {
    throw new Error(
      `benchmark case ${testCase.id} config is not serializable`,
      { cause: error }
    );
  }

  const provided = testCase.provenance;

  if (
    !provided ||
    typeof provided !== "object" ||
    provided.originalHash !== originalHash ||
    provided.obfuscatedHash !== obfuscatedHash ||
    provided.configHash !== configHash
  ) {
    throw new Error(`benchmark case ${testCase.id} provenance mismatch`);
  }

  return {
    originalHash,
    obfuscatedHash,
    configHash,
  };
}

function oracleIsApplicable(entry: BenchmarkCase) {
  const applicable = entry.oracleApplicable;
  const obfuscation = applicable?.obfuscation !== false;
  const reconstruction = applicable?.reconstruction !== false;

  if (!obfuscation && !reconstruction) {
    return false;
  }

  return (
    (!obfuscation || typeof entry.obfuscationOracle === "boolean") &&
    (!reconstruction || typeof entry.reconstructionOracle === "boolean")
  );
}

function oraclePasses(entry: BenchmarkCase) {
  const applicable = entry.oracleApplicable;
  const obfuscation = applicable?.obfuscation !== false;
  const reconstruction = applicable?.reconstruction !== false;

  return (
    (!obfuscation || entry.obfuscationOracle === true) &&
    (!reconstruction || entry.reconstructionOracle === true)
  );
}

function rate(successes: number, total: number) {
  return total === 0 ? 0 : successes / total;
}

/** Wilson 95% 置信区间；小样本下比正态近似可靠。 */
export function wilsonInterval(successes: number, total: number, z = 1.96) {
  if (
    !Number.isFinite(successes) ||
    !Number.isFinite(total) ||
    !Number.isFinite(z) ||
    z <= 0 ||
    total <= 0 ||
    successes < 0 ||
    successes > total
  ) {
    return { low: 0, high: 1, centre: 0 };
  }

  const p = successes / total;
  const denominator = 1 + (z * z) / total;
  const centre = (p + (z * z) / (2 * total)) / denominator;
  const margin =
    (z * Math.sqrt((p * (1 - p) + (z * z) / (4 * total)) / total)) /
    denominator;

  return {
    low: round(Math.max(0, centre - margin)),
    high: round(Math.min(1, centre + margin)),
    centre: round(centre),
  };
}

function round(value: number) {
  return Math.round(value * 10_000) / 10_000;
}

/**
 * Babel 8 的类型声明把插件对象排除在 `PluginItem` 之外，但运行时会接受
 * `{ name, visitor }` 对象；这里把插件适配回公开类型。
 */
function asPluginItem(plugin: PluginObject) {
  // SAFETY: Babel accepts plugin objects at runtime; the published
  // `PluginItem` union simply omits `PluginObject` in Babel 8.
  return () => plugin;
}

/** Babel 的 sourceType 可选值。 */
type SourceTypeOption = "module" | "commonjs" | "script" | "unambiguous";

/** 把配置中的 sourceType 收窄为 Babel 的可选值。 */
const sourceTypeOf: (value: string | undefined) => SourceTypeOption = (value) =>
  value === "module" || value === "commonjs" || value === "script"
    ? value
    : "unambiguous";

/** 读取 `rebuildBundle()` 通过 `Object.defineProperty` 附加的内存裁决日志。 */
function decisionLogOf(result: RebuildOutcome) {
  const log = Reflect.get(result, "decisionLog");

  return isDecisionLog(log) ? log : null;
}

function decisionEntries(result: RebuildOutcome) {
  return decisionLogOf(result)?.entries ?? [];
}

function isDecisionLog(value: unknown): value is DecisionLog {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray(Reflect.get(value, "entries"))
  );
}
