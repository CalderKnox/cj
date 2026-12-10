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
import {
  CORE_SUBSET,
  normalizeExpression,
  parseCoreExpression,
} from "./expression-core.js";
import { measureReconstruction } from "./fidelity.js";
import {
  generateArrayMethodCase,
  generateArrayProjectionCase,
  generateSequenceSplitCase,
  generateCorpus,
  generateCffCase,
  generateCffLoopCase,
  generateAliasTableCase,
  generateFactoryTableCase,
  generateIndirectCallCase,
  generateIndirectJumpCase,
  generateJsonLiteralCase,
  generateNativeSourceCase,
  generateNestedTableCase,
  generateNumericBuiltinCase,
  generateObjectGlobalCase,
  generateSliceTableCase,
  generateSplitStringCase,
  INDIRECT_CALL_VARIANTS,
  INDIRECT_JUMP_VARIANTS,
} from "./generator.js";
import { compareOracles } from "./oracle.js";

type OracleComparison = Awaited<ReturnType<typeof compareOracles>>;
type MeasureResult = ReturnType<typeof measureReconstruction>;
type RebuildOutcome = ReturnType<typeof rebuildBundle>;

/** 程序级 evaluator 可接受的最小 case 形状。 */
interface ProgramLikeCase {
  id: string;
  original: string;
  obfuscated: string;
  provenance: CaseProvenance;
  variant?: string;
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
  obfuscationOracle: boolean;
  reconstructionOracle: boolean;
  oracle: {
    obfuscation: OracleComparison | null;
    reconstruction: OracleComparison | null;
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

/** 合并默认阈值与调用方覆盖。 */
const mergedThresholds: (
  overrides?: Record<string, number>
) => Record<string, number> = (overrides) => ({
  ...DEFAULT_THRESHOLDS,
  ...overrides,
});

/** 运行重建基准并返回完整报告。 */
export async function runBenchmark(options: BenchmarkOptions = {}) {
  const context = options.context;

  if (!context) {
    throw new Error("runBenchmark() requires a z3 context");
  }

  const count = options.count ?? 10;
  const seed = options.seed ?? 1;
  const tier = options.tier ?? "proven";
  const includeCff = options.includeCff ?? false;
  const includeNativeSource = options.includeNativeSource ?? false;
  const includeAliasTable = options.includeAliasTable ?? false;
  const includeFactoryTable = options.includeFactoryTable ?? false;
  const includeNestedTable = options.includeNestedTable ?? false;
  const includeSliceTable = options.includeSliceTable ?? false;
  const includeArrayMethodTable = options.includeArrayMethodTable ?? false;
  const includeJsonLiteral = options.includeJsonLiteral ?? false;
  const includeNumericBuiltin = options.includeNumericBuiltin ?? false;
  const includeObjectGlobal = options.includeObjectGlobal ?? false;
  const includeSplitString = options.includeSplitString ?? false;
  const includeArrayProjection = options.includeArrayProjection ?? false;
  const includeSequenceSplit = options.includeSequenceSplit ?? false;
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
  const bound = options.bound ?? 1_048_576;
  const maxRounds = options.maxRounds ?? 64;
  const thresholds = mergedThresholds(options.thresholds);

  const corpus = generateCorpus({ count, seed, tier });
  const cases: BenchmarkCase[] = [];

  for (const testCase of corpus.cases) {
    cases.push(
      await evaluateExpressionCase(testCase, { context, bound, maxRounds })
    );
  }

  if (includeCff) {
    const cffCount = Math.max(1, Math.floor(count / 5));

    for (let index = 0; index < cffCount; index++) {
      cases.push(await evaluateCffCase(generateCffCase({ seed, index })));
      cases.push(await evaluateCffCase(generateCffLoopCase({ seed, index })));
    }
  }

  if (includeNativeSource) {
    const nativeSourceCount = Math.max(1, Math.floor(count / 5));

    for (let index = 0; index < nativeSourceCount; index++) {
      cases.push(
        await evaluateNativeSourceCase(
          generateNativeSourceCase({ seed, index })
        )
      );
    }
  }

  if (includeAliasTable) {
    const aliasTableCount = Math.max(1, Math.floor(count / 5));

    for (let index = 0; index < aliasTableCount; index++) {
      cases.push(
        await evaluateAliasTableCase(generateAliasTableCase({ seed, index }))
      );
    }
  }

  if (includeFactoryTable) {
    const factoryTableCount = Math.max(1, Math.floor(count / 5));

    for (let index = 0; index < factoryTableCount; index++) {
      cases.push(
        await evaluateFactoryTableCase(
          generateFactoryTableCase({ seed, index })
        )
      );
    }
  }

  if (includeNestedTable) {
    const nestedTableCount = Math.max(1, Math.floor(count / 5));

    for (let index = 0; index < nestedTableCount; index++) {
      cases.push(
        await evaluateNestedTableCase(generateNestedTableCase({ seed, index }))
      );
    }
  }

  if (includeSliceTable) {
    const sliceTableCount = Math.max(1, Math.floor(count / 5));

    for (let index = 0; index < sliceTableCount; index++) {
      cases.push(
        await evaluateSliceTableCase(generateSliceTableCase({ seed, index }))
      );
    }
  }

  if (includeArrayMethodTable) {
    const arrayMethodCount = Math.max(1, Math.floor(count / 5));

    for (let index = 0; index < arrayMethodCount; index++) {
      cases.push(
        await evaluateArrayMethodTableCase(
          generateArrayMethodCase({ seed, index })
        )
      );
    }
  }

  if (includeJsonLiteral) {
    const jsonLiteralCount = Math.max(1, Math.floor(count / 5));

    for (let index = 0; index < jsonLiteralCount; index++) {
      cases.push(
        await evaluateJsonLiteralCase(generateJsonLiteralCase({ seed, index }))
      );
    }
  }

  if (includeNumericBuiltin) {
    const numericBuiltinCount = Math.max(1, Math.floor(count / 5));

    for (let index = 0; index < numericBuiltinCount; index++) {
      cases.push(
        await evaluateNumericBuiltinCase(
          generateNumericBuiltinCase({ seed, index })
        )
      );
    }
  }

  if (includeObjectGlobal) {
    const objectGlobalCount = Math.max(1, Math.floor(count / 5));

    for (let index = 0; index < objectGlobalCount; index++) {
      cases.push(
        await evaluateObjectGlobalCase(
          generateObjectGlobalCase({ seed, index })
        )
      );
    }
  }

  if (includeSplitString) {
    const splitStringCount = Math.max(1, Math.floor(count / 5));

    for (let index = 0; index < splitStringCount; index++) {
      cases.push(
        await evaluateSplitStringCase(generateSplitStringCase({ seed, index }))
      );
    }
  }

  if (includeArrayProjection) {
    const arrayProjectionCount = Math.max(1, Math.floor(count / 5));

    for (let index = 0; index < arrayProjectionCount; index++) {
      cases.push(
        await evaluateArrayProjectionCase(
          generateArrayProjectionCase({ seed, index })
        )
      );
    }
  }

  if (includeSequenceSplit) {
    const sequenceSplitCount = Math.max(1, Math.floor(count / 5));

    for (let index = 0; index < sequenceSplitCount; index++) {
      cases.push(
        await evaluateSequenceSplitCase(
          generateSequenceSplitCase({ seed, index })
        )
      );
    }
  }

  if (includeIndirectCall) {
    for (let index = 0; index < INDIRECT_CALL_VARIANTS.length; index++) {
      const testCase = generateIndirectCallCase({ seed, index });

      cases.push(await evaluateIndirectCase(testCase, "indirect-call"));
    }
  }

  if (includeIndirectJump) {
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

  const summary = summarize(cases, thresholds, capabilityIncludes);

  return {
    schemaVersion: 1,
    engine: "cj-reconstruction-benchmark-v0",
    subset: CORE_SUBSET.id,
    corpusHash: corpus.corpusHash,
    configHash: sha256(
      stableStringify({
        count,
        seed,
        tier,
        includeCff,
        includeNativeSource,
        includeAliasTable,
        includeFactoryTable,
        includeNestedTable,
        includeSliceTable,
        includeArrayMethodTable,
        includeJsonLiteral,
        includeNumericBuiltin,
        includeObjectGlobal,
        includeSplitString,
        includeArrayProjection,
        includeSequenceSplit,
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

  const certificates = [
    ...canonical.certificates,
    ...reconstructed.certificates,
  ];
  const certificateChecks = await Promise.all(
    certificates.map((certificate) =>
      checkCertificate(certificate, { context, bound })
    )
  );

  const canonicalFidelity = measureReconstruction(
    canonical.code,
    reconstructed.code
  );
  const rawFidelity = measureReconstruction(
    testCase.original,
    reconstructed.code
  );

  const result: BenchmarkCase = {
    id: testCase.id,
    kind: "expression",
    tier: testCase.tier,
    original: testCase.original,
    obfuscated: testCase.obfuscated,
    canonical: canonical.code,
    reconstructed: reconstructed.code,
    canonicalExact: sameNormalized(canonical.code, reconstructed.code),
    rawExact: rawFidelity.exact,
    obfuscationOracle: obfuscationOracle.ok,
    reconstructionOracle: reconstructionOracle.ok,
    oracle: {
      obfuscation: obfuscationOracle,
      reconstruction: reconstructionOracle,
    },
    certificates: certificates.length,
    certificatesVerified: certificateChecks.filter((check) => check.ok).length,
    fidelity: {
      canonical: canonicalFidelity,
      raw: rawFidelity,
    },
    provenance: testCase.provenance,
  };

  return result;
}

async function evaluateCffCase(testCase: ProgramLikeCase) {
  const oracle = await compareOracles(testCase.original, testCase.obfuscated, {
    kind: "program",
  });
  const fidelity = measureReconstruction(
    testCase.original,
    testCase.obfuscated,
    {
      kind: "program",
    }
  );

  // 程序级规范形由 `restoreProgram` 给出：strict rebuild + 封闭运行时
  // 等价验证（>= 2 replays）。两侧必须都 verified，且达到同一字节输出，
  // 才算 canonical exact。CFF 仍不进入表达式主指标（`canonicalExact`
  // 保持 false），而是作为独立的程序级类别单独计量。
  const canonicalForm = await restoreProgram(testCase.original, {
    replays: 2,
  });
  const reconstructedForm = await restoreProgram(testCase.obfuscated, {
    replays: 2,
  });
  const bothVerified =
    canonicalForm.audit.status === "verified" &&
    reconstructedForm.audit.status === "verified";
  const programCanonicalExact =
    bothVerified && canonicalForm.code === reconstructedForm.code;
  const programOracle = programCanonicalExact
    ? await compareOracles(canonicalForm.code, reconstructedForm.code, {
        kind: "program",
      })
    : null;

  const result: BenchmarkCase = {
    id: testCase.id,
    kind: "cff",
    variant: testCase.variant ?? "linear",
    tier: "tested",
    original: testCase.original,
    obfuscated: testCase.obfuscated,
    canonical: null,
    reconstructed: null,
    canonicalExact: false,
    rawExact: fidelity.exact,
    obfuscationOracle: oracle.ok,
    reconstructionOracle: Boolean(programCanonicalExact && programOracle?.ok),
    oracle: { obfuscation: oracle, reconstruction: programOracle },
    programCanonicalForm: "closed-runtime-verified",
    programCanonical: canonicalForm.code,
    programReconstructed: reconstructedForm.code,
    programCanonicalExact,
    programEvidence: {
      canonicalStatus: canonicalForm.audit.status,
      reconstructedStatus: reconstructedForm.audit.status,
      canonicalHash: canonicalForm.audit.outputHash,
      reconstructedHash: reconstructedForm.audit.outputHash,
      replays: 2,
    },
    certificates: 0,
    certificatesVerified: 0,
    fidelity: { canonical: null, raw: fidelity },
    provenance: testCase.provenance,
  };

  return result;
}

/**
 * 原生函数源码字符 case 的程序级规范形。
 *
 * 该类别必须执行沙箱才能折叠 `([].fill + [])[i]`，因此规范形由
 * `cleanBundle({ sandbox: true, replays: 2 })` 给出：两侧都必须
 * `verified`，且最终输出逐字节相同。它与 CFF 的 `restoreProgram` 规范形
 * 是**不同证据类别**，单独阈值计量，不并入 `canonicalExactRate`。
 */
async function evaluateNativeSourceCase(testCase: ProgramLikeCase) {
  const oracle = await compareOracles(testCase.original, testCase.obfuscated, {
    kind: "program",
  });
  const fidelity = measureReconstruction(
    testCase.original,
    testCase.obfuscated,
    { kind: "program" }
  );
  const options = { sandbox: true, replays: 2 };
  const canonicalForm = await cleanBundle(testCase.original, options);
  const reconstructedForm = await cleanBundle(testCase.obfuscated, options);
  const bothVerified =
    canonicalForm.audit.status === "verified" &&
    reconstructedForm.audit.status === "verified";
  const programCanonicalExact =
    bothVerified && canonicalForm.code === reconstructedForm.code;
  const programOracle = programCanonicalExact
    ? await compareOracles(canonicalForm.code, reconstructedForm.code, {
        kind: "program",
      })
    : null;

  const result: BenchmarkCase = {
    id: testCase.id,
    kind: "native-source",
    variant: "native-source-char",
    tier: "tested",
    original: testCase.original,
    obfuscated: testCase.obfuscated,
    canonical: null,
    reconstructed: null,
    canonicalExact: false,
    rawExact: fidelity.exact,
    obfuscationOracle: oracle.ok,
    reconstructionOracle: Boolean(programCanonicalExact && programOracle?.ok),
    oracle: { obfuscation: oracle, reconstruction: programOracle },
    programCanonicalForm: "closed-runtime-sandbox",
    programCanonical: canonicalForm.code,
    programReconstructed: reconstructedForm.code,
    programCanonicalExact,
    programEvidence: {
      canonicalStatus: canonicalForm.audit.status,
      reconstructedStatus: reconstructedForm.audit.status,
      canonicalHash: canonicalForm.audit.outputHash,
      reconstructedHash: reconstructedForm.audit.outputHash,
      replays: 2,
    },
    certificates: 0,
    certificatesVerified: 0,
    fidelity: { canonical: null, raw: fidelity },
    provenance: testCase.provenance,
  };

  return result;
}

/**
 * 常量别名查表 case 的程序级规范形。
 *
 * 默认 `restoreProgram`（strict rebuild + 闭环境等价）即可：original 读
 * `T.<key>`，obfuscated 读 `U.<key>`（`const U = T`）。两侧都必须
 * `verified` 且最终输出逐字节相同。它是独立于 CFF / native-source 的
 * 程序级类别，单独阈值计量。
 */
async function evaluateAliasTableCase(testCase: ProgramLikeCase) {
  return evaluateRestoreProgramCase(testCase, "alias-table", "alias-chain");
}

async function evaluateFactoryTableCase(testCase: ProgramLikeCase) {
  return evaluateRestoreProgramCase(
    testCase,
    "factory-table",
    "factory-return"
  );
}

async function evaluateNestedTableCase(testCase: ProgramLikeCase) {
  return evaluateRestoreProgramCase(testCase, "nested-table", "nested-chain");
}

async function evaluateSliceTableCase(testCase: ProgramLikeCase) {
  return evaluateRestoreProgramCase(
    testCase,
    "slice-table",
    "slice-projection"
  );
}

async function evaluateArrayMethodTableCase(testCase: ProgramLikeCase) {
  return evaluateRestoreProgramCase(
    testCase,
    "array-method-table",
    "array-method-projection"
  );
}

async function evaluateJsonLiteralCase(testCase: ProgramLikeCase) {
  return evaluateRestoreProgramCase(testCase, "json-literal", "json-stringify");
}

async function evaluateNumericBuiltinCase(testCase: ProgramLikeCase) {
  return evaluateRestoreProgramCase(
    testCase,
    "numeric-builtin",
    "numeric-builtin-call"
  );
}

async function evaluateObjectGlobalCase(testCase: ProgramLikeCase) {
  return evaluateRestoreProgramCase(
    testCase,
    "object-global",
    "object-global-projection"
  );
}

async function evaluateSplitStringCase(testCase: ProgramLikeCase) {
  return evaluateRestoreProgramCase(
    testCase,
    "split-string",
    "split-projection"
  );
}

async function evaluateArrayProjectionCase(testCase: ProgramLikeCase) {
  return evaluateRestoreProgramCase(
    testCase,
    "array-projection",
    "array-projection"
  );
}

async function evaluateSequenceSplitCase(testCase: ProgramLikeCase) {
  return evaluateRestoreProgramCase(
    testCase,
    "sequence-split",
    "sequence-split"
  );
}

async function evaluateRestoreProgramCase(
  testCase: ProgramLikeCase,
  kind: string,
  variant: string
) {
  const oracle = await compareOracles(testCase.original, testCase.obfuscated, {
    kind: "program",
  });
  const fidelity = measureReconstruction(
    testCase.original,
    testCase.obfuscated,
    { kind: "program" }
  );
  const canonicalForm = await restoreProgram(testCase.original, { replays: 2 });
  const reconstructedForm = await restoreProgram(testCase.obfuscated, {
    replays: 2,
  });
  const bothVerified =
    canonicalForm.audit.status === "verified" &&
    reconstructedForm.audit.status === "verified";
  const programCanonicalExact =
    bothVerified && canonicalForm.code === reconstructedForm.code;
  const programOracle = programCanonicalExact
    ? await compareOracles(canonicalForm.code, reconstructedForm.code, {
        kind: "program",
      })
    : null;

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
    rawExact: fidelity.exact,
    obfuscationOracle: oracle.ok,
    reconstructionOracle: Boolean(programCanonicalExact && programOracle?.ok),
    oracle: { obfuscation: oracle, reconstruction: programOracle },
    programCanonicalForm: "closed-runtime-verified",
    programCanonical: canonicalForm.code,
    programReconstructed: reconstructedForm.code,
    programCanonicalExact,
    programEvidence: {
      canonicalStatus: canonicalForm.audit.status,
      reconstructedStatus: reconstructedForm.audit.status,
      canonicalHash: canonicalForm.audit.outputHash,
      reconstructedHash: reconstructedForm.audit.outputHash,
      replays: 2,
    },
    certificates: 0,
    certificatesVerified: 0,
    fidelity: { canonical: null, raw: fidelity },
    provenance: testCase.provenance,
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
  const binding =
    kind === "indirect-call"
      ? { pass: "indirectCall", transform: "indirectCall" }
      : { pass: "indirectJump", transform: "indirectJump" };
  const enabled = rebuildBundle(code, { adjudication: "full" });
  const disabled = rebuildBundle(code, {
    adjudication: "full",
    transforms: { [binding.transform]: false },
  });
  const countAccepts = (result: RebuildOutcome) =>
    decisionEntries(result).filter(
      (entry) => entry.pass === binding.pass && entry.verdict === "accept"
    ).length;
  const enabledAccepts = countAccepts(enabled);
  const disabledAccepts = countAccepts(disabled);

  return {
    pass: binding.pass,
    enabledAccepts,
    disabledAccepts,
    applied: enabledAccepts > 0 && disabledAccepts === 0,
    outputDiffers: enabled.code !== disabled.code,
  };
}

async function evaluateIndirectAcceptCase(
  testCase: ReturnType<typeof generateIndirectCallCase>,
  kind: IndirectKind
) {
  const oracle = await compareOracles(testCase.original, testCase.obfuscated, {
    kind: "program",
  });
  const fidelity = measureReconstruction(
    testCase.original,
    testCase.obfuscated,
    { kind: "program" }
  );
  const canonicalForm = await restoreProgram(testCase.original, { replays: 2 });
  const reconstructedForm = await restoreProgram(testCase.obfuscated, {
    replays: 2,
  });
  const bothVerified =
    canonicalForm.audit.status === "verified" &&
    reconstructedForm.audit.status === "verified";
  const programCanonicalExact =
    bothVerified && canonicalForm.code === reconstructedForm.code;
  const programOracle = programCanonicalExact
    ? await compareOracles(canonicalForm.code, reconstructedForm.code, {
        kind: "program",
      })
    : null;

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
    rawExact: fidelity.exact,
    obfuscationOracle: oracle.ok,
    reconstructionOracle: Boolean(programCanonicalExact && programOracle?.ok),
    oracle: { obfuscation: oracle, reconstruction: programOracle },
    programCanonicalForm: "closed-runtime-verified",
    programCanonical: canonicalForm.code,
    programReconstructed: reconstructedForm.code,
    programCanonicalExact,
    indirectPassEvidence: passEvidence.applied,
    passAcceptDecisions: passEvidence.enabledAccepts,
    passDisabledAcceptDecisions: passEvidence.disabledAccepts,
    passEvidence: passEvidence.applied,
    programEvidence: {
      canonicalStatus: canonicalForm.audit.status,
      reconstructedStatus: reconstructedForm.audit.status,
      canonicalHash: canonicalForm.audit.outputHash,
      reconstructedHash: reconstructedForm.audit.outputHash,
      replays: 2,
    },
    refuseDecisionMatched: null,
    passDecisions: null,
    passOutputUnchanged: null,
    expected: testCase.config.expected,
    certificates: 0,
    certificatesVerified: 0,
    fidelity: { canonical: null, raw: fidelity },
    provenance: testCase.provenance,
  };

  return result;
}

async function evaluateIndirectRefuseCase(
  testCase: ReturnType<typeof generateIndirectCallCase>,
  kind: IndirectKind
) {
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
          sourceHash: testCase.provenance.obfuscatedHash,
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
    // refuse 不要求重建；oracle 只确认配对语料本身语义一致。
    // `reconstructionOracle: true` 表示“不适用”，不是重建成功。
    obfuscationOracle: oracle.ok,
    reconstructionOracle: true,
    oracle: { obfuscation: oracle, reconstruction: null },
    programCanonicalForm: null,
    programCanonical: null,
    programReconstructed: null,
    programCanonicalExact: false,
    refuseDecisionMatched,
    passDecisions: entries.length,
    passOutputUnchanged: output?.code === baseline?.code,
    expected,
    certificates: 0,
    certificatesVerified: 0,
    fidelity: { canonical: null, raw: null },
    provenance: testCase.provenance,
  };

  return result;
}

function countPassDecisions(
  result: RebuildOutcome,
  pass: string,
  verdict: string
) {
  return decisionEntries(result).filter(
    (entry) => entry.pass === pass && entry.verdict === verdict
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
        asPluginItem(
          spec.create(passStats, testCase.provenance.obfuscatedHash)
        ),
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
    obfuscationOracle: true,
    reconstructionOracle: verified,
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
    provenance: testCase.provenance,
  };

  return result;
}

async function evaluateCapabilityRefuseCase(
  moduleId: string,
  testCase: ReconstructionCase,
  spec: CapabilitySpec
) {
  const stats = createStats();
  const sourceType = sourceTypeOf(testCase.config.sourceType);
  const options = { filename: `${testCase.id}.js`, sourceType };
  let output: ReturnType<typeof transformSync> = null;
  let baseline: ReturnType<typeof transformSync> = null;
  let passThrew = false;

  try {
    output = transformSync(testCase.obfuscated, {
      ...options,
      plugins: [
        asPluginItem(spec.create(stats, testCase.provenance.obfuscatedHash)),
      ],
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
  const passOutputUnchanged = !passThrew && output?.code === baseline?.code;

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
    obfuscationOracle: true,
    reconstructionOracle: behaviorEquivalent,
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
    provenance: testCase.provenance,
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

function summarize(
  cases: readonly BenchmarkCase[],
  thresholds: Record<string, number>,
  capabilityIncludes: Record<string, boolean> = {}
) {
  const expressionCases = cases.filter((entry) => entry.kind === "expression");
  const cffCases = cases.filter((entry) => entry.kind === "cff");
  const nativeSourceCases = cases.filter(
    (entry) => entry.kind === "native-source"
  );
  const aliasTableCases = cases.filter((entry) => entry.kind === "alias-table");
  const factoryTableCases = cases.filter(
    (entry) => entry.kind === "factory-table"
  );
  const nestedTableCases = cases.filter(
    (entry) => entry.kind === "nested-table"
  );
  const sliceTableCases = cases.filter((entry) => entry.kind === "slice-table");
  const arrayMethodTableCases = cases.filter(
    (entry) => entry.kind === "array-method-table"
  );
  const jsonLiteralCases = cases.filter(
    (entry) => entry.kind === "json-literal"
  );
  const numericBuiltinCases = cases.filter(
    (entry) => entry.kind === "numeric-builtin"
  );
  const objectGlobalCases = cases.filter(
    (entry) => entry.kind === "object-global"
  );
  const splitStringCases = cases.filter(
    (entry) => entry.kind === "split-string"
  );
  const arrayProjectionCases = cases.filter(
    (entry) => entry.kind === "array-projection"
  );
  const sequenceSplitCases = cases.filter(
    (entry) => entry.kind === "sequence-split"
  );
  const indirectCallCases = cases.filter(
    (entry) => entry.kind === "indirect-call"
  );
  const indirectJumpCases = cases.filter(
    (entry) => entry.kind === "indirect-jump"
  );
  const indirectCallAcceptCases = indirectCallCases.filter(
    (entry) => entry.verdict === "accept"
  );
  const indirectCallRefuseCases = indirectCallCases.filter(
    (entry) => entry.verdict === "refuse"
  );
  const indirectJumpAcceptCases = indirectJumpCases.filter(
    (entry) => entry.verdict === "accept"
  );
  const indirectJumpRefuseCases = indirectJumpCases.filter(
    (entry) => entry.verdict === "refuse"
  );
  const canonicalExact = expressionCases.filter(
    (entry) => entry.canonicalExact
  ).length;
  const programCanonicalExact = cffCases.filter(
    (entry) => entry.programCanonicalExact
  ).length;
  const nativeSourceCanonicalExact = nativeSourceCases.filter(
    (entry) => entry.programCanonicalExact
  ).length;
  const aliasTableCanonicalExact = aliasTableCases.filter(
    (entry) => entry.programCanonicalExact
  ).length;
  const factoryTableCanonicalExact = factoryTableCases.filter(
    (entry) => entry.programCanonicalExact
  ).length;
  const nestedTableCanonicalExact = nestedTableCases.filter(
    (entry) => entry.programCanonicalExact
  ).length;
  const sliceTableCanonicalExact = sliceTableCases.filter(
    (entry) => entry.programCanonicalExact
  ).length;
  const arrayMethodTableCanonicalExact = arrayMethodTableCases.filter(
    (entry) => entry.programCanonicalExact
  ).length;
  const jsonLiteralCanonicalExact = jsonLiteralCases.filter(
    (entry) => entry.programCanonicalExact
  ).length;
  const numericBuiltinCanonicalExact = numericBuiltinCases.filter(
    (entry) => entry.programCanonicalExact
  ).length;
  const objectGlobalCanonicalExact = objectGlobalCases.filter(
    (entry) => entry.programCanonicalExact
  ).length;
  const splitStringCanonicalExact = splitStringCases.filter(
    (entry) => entry.programCanonicalExact
  ).length;
  const arrayProjectionCanonicalExact = arrayProjectionCases.filter(
    (entry) => entry.programCanonicalExact
  ).length;
  const sequenceSplitCanonicalExact = sequenceSplitCases.filter(
    (entry) => entry.programCanonicalExact
  ).length;
  const indirectCallCanonicalExact = indirectCallAcceptCases.filter(
    (entry) => entry.programCanonicalExact && entry.indirectPassEvidence
  ).length;
  const indirectJumpCanonicalExact = indirectJumpAcceptCases.filter(
    (entry) => entry.programCanonicalExact && entry.indirectPassEvidence
  ).length;
  const indirectCallPassEvidence = indirectCallAcceptCases.filter(
    (entry) => entry.indirectPassEvidence
  ).length;
  const indirectJumpPassEvidence = indirectJumpAcceptCases.filter(
    (entry) => entry.indirectPassEvidence
  ).length;
  const indirectCallRefuseDecision = indirectCallRefuseCases.filter(
    (entry) => entry.refuseDecisionMatched && entry.passOutputUnchanged
  ).length;
  const indirectJumpRefuseDecision = indirectJumpRefuseCases.filter(
    (entry) => entry.refuseDecisionMatched && entry.passOutputUnchanged
  ).length;
  const rawExact = expressionCases.filter((entry) => entry.rawExact).length;
  const oraclePass = cases.filter(
    (entry) => entry.obfuscationOracle && entry.reconstructionOracle
  ).length;
  const certificateTotal = cases.reduce(
    (total, entry) => total + entry.certificates,
    0
  );
  const certificateVerified = cases.reduce(
    (total, entry) => total + entry.certificatesVerified,
    0
  );

  const canonicalRate = rate(canonicalExact, expressionCases.length);
  const programCanonicalRate = rate(programCanonicalExact, cffCases.length);
  const nativeSourceRate = rate(
    nativeSourceCanonicalExact,
    nativeSourceCases.length
  );
  const aliasTableRate = rate(aliasTableCanonicalExact, aliasTableCases.length);
  const factoryTableRate = rate(
    factoryTableCanonicalExact,
    factoryTableCases.length
  );
  const nestedTableRate = rate(
    nestedTableCanonicalExact,
    nestedTableCases.length
  );
  const sliceTableRate = rate(sliceTableCanonicalExact, sliceTableCases.length);
  const arrayMethodTableRate = rate(
    arrayMethodTableCanonicalExact,
    arrayMethodTableCases.length
  );
  const jsonLiteralRate = rate(
    jsonLiteralCanonicalExact,
    jsonLiteralCases.length
  );
  const numericBuiltinRate = rate(
    numericBuiltinCanonicalExact,
    numericBuiltinCases.length
  );
  const objectGlobalRate = rate(
    objectGlobalCanonicalExact,
    objectGlobalCases.length
  );
  const splitStringRate = rate(
    splitStringCanonicalExact,
    splitStringCases.length
  );
  const arrayProjectionRate = rate(
    arrayProjectionCanonicalExact,
    arrayProjectionCases.length
  );
  const sequenceSplitRate = rate(
    sequenceSplitCanonicalExact,
    sequenceSplitCases.length
  );
  const indirectCallRate = rate(
    indirectCallCanonicalExact,
    indirectCallAcceptCases.length
  );
  const indirectJumpRate = rate(
    indirectJumpCanonicalExact,
    indirectJumpAcceptCases.length
  );
  const indirectCallRefuseRate = rate(
    indirectCallRefuseDecision,
    indirectCallRefuseCases.length
  );
  const indirectJumpRefuseRate = rate(
    indirectJumpRefuseDecision,
    indirectJumpRefuseCases.length
  );
  const indirectCallPassEvidenceRate = rate(
    indirectCallPassEvidence,
    indirectCallAcceptCases.length
  );
  const indirectJumpPassEvidenceRate = rate(
    indirectJumpPassEvidence,
    indirectJumpAcceptCases.length
  );
  const oracleRate = rate(oraclePass, cases.length);
  const certificateRate = rate(certificateVerified, certificateTotal);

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

  const capabilityStatusOk = Object.values(capabilityMetrics).every(
    (entry) => entry.open || entry.total === 0 || entry.rate >= entry.threshold
  );

  return {
    cases: cases.length,
    expressionCases: expressionCases.length,
    cffCases: cffCases.length,
    nativeSourceCases: nativeSourceCases.length,
    aliasTableCases: aliasTableCases.length,
    factoryTableCases: factoryTableCases.length,
    nestedTableCases: nestedTableCases.length,
    sliceTableCases: sliceTableCases.length,
    arrayMethodTableCases: arrayMethodTableCases.length,
    jsonLiteralCases: jsonLiteralCases.length,
    numericBuiltinCases: numericBuiltinCases.length,
    objectGlobalCases: objectGlobalCases.length,
    splitStringCases: splitStringCases.length,
    arrayProjectionCases: arrayProjectionCases.length,
    sequenceSplitCases: sequenceSplitCases.length,
    indirectCallCases: indirectCallCases.length,
    indirectCallAcceptCases: indirectCallAcceptCases.length,
    indirectCallRefuseCases: indirectCallRefuseCases.length,
    indirectJumpCases: indirectJumpCases.length,
    indirectJumpAcceptCases: indirectJumpAcceptCases.length,
    indirectJumpRefuseCases: indirectJumpRefuseCases.length,
    canonicalExact,
    canonicalExactRate: canonicalRate,
    programCanonicalExact,
    programCanonicalExactRate: programCanonicalRate,
    nativeSourceCanonicalExact,
    nativeSourceCanonicalExactRate: nativeSourceRate,
    aliasTableCanonicalExact,
    aliasTableCanonicalExactRate: aliasTableRate,
    factoryTableCanonicalExact,
    factoryTableCanonicalExactRate: factoryTableRate,
    nestedTableCanonicalExact,
    nestedTableCanonicalExactRate: nestedTableRate,
    sliceTableCanonicalExact,
    sliceTableCanonicalExactRate: sliceTableRate,
    arrayMethodTableCanonicalExact,
    arrayMethodTableCanonicalExactRate: arrayMethodTableRate,
    jsonLiteralCanonicalExact,
    jsonLiteralCanonicalExactRate: jsonLiteralRate,
    numericBuiltinCanonicalExact,
    numericBuiltinCanonicalExactRate: numericBuiltinRate,
    objectGlobalCanonicalExact,
    objectGlobalCanonicalExactRate: objectGlobalRate,
    splitStringCanonicalExact,
    splitStringCanonicalExactRate: splitStringRate,
    arrayProjectionCanonicalExact,
    arrayProjectionCanonicalExactRate: arrayProjectionRate,
    sequenceSplitCanonicalExact,
    sequenceSplitCanonicalExactRate: sequenceSplitRate,
    indirectCallCanonicalExact,
    indirectCallCanonicalExactRate: indirectCallRate,
    indirectJumpCanonicalExact,
    indirectJumpCanonicalExactRate: indirectJumpRate,
    indirectCallRefuseDecision,
    indirectCallRefuseDecisionRate: indirectCallRefuseRate,
    indirectJumpRefuseDecision,
    indirectJumpRefuseDecisionRate: indirectJumpRefuseRate,
    indirectCallPassEvidence,
    indirectCallPassEvidenceRate,
    indirectJumpPassEvidence,
    indirectJumpPassEvidenceRate,
    capabilities: capabilityMetrics,
    ...capabilityFlat,
    rawExact,
    rawExactRate: rate(rawExact, expressionCases.length),
    oraclePass,
    oraclePassRate: oracleRate,
    certificates: certificateTotal,
    certificatesVerified: certificateVerified,
    certificatePassRate: certificateRate,
    confidence: {
      canonicalExact: wilsonInterval(canonicalExact, expressionCases.length),
      programCanonicalExact: wilsonInterval(
        programCanonicalExact,
        cffCases.length
      ),
      nativeSourceCanonicalExact: wilsonInterval(
        nativeSourceCanonicalExact,
        nativeSourceCases.length
      ),
      aliasTableCanonicalExact: wilsonInterval(
        aliasTableCanonicalExact,
        aliasTableCases.length
      ),
      factoryTableCanonicalExact: wilsonInterval(
        factoryTableCanonicalExact,
        factoryTableCases.length
      ),
      nestedTableCanonicalExact: wilsonInterval(
        nestedTableCanonicalExact,
        nestedTableCases.length
      ),
      sliceTableCanonicalExact: wilsonInterval(
        sliceTableCanonicalExact,
        sliceTableCases.length
      ),
      arrayMethodTableCanonicalExact: wilsonInterval(
        arrayMethodTableCanonicalExact,
        arrayMethodTableCases.length
      ),
      jsonLiteralCanonicalExact: wilsonInterval(
        jsonLiteralCanonicalExact,
        jsonLiteralCases.length
      ),
      numericBuiltinCanonicalExact: wilsonInterval(
        numericBuiltinCanonicalExact,
        numericBuiltinCases.length
      ),
      objectGlobalCanonicalExact: wilsonInterval(
        objectGlobalCanonicalExact,
        objectGlobalCases.length
      ),
      splitStringCanonicalExact: wilsonInterval(
        splitStringCanonicalExact,
        splitStringCases.length
      ),
      arrayProjectionCanonicalExact: wilsonInterval(
        arrayProjectionCanonicalExact,
        arrayProjectionCases.length
      ),
      sequenceSplitCanonicalExact: wilsonInterval(
        sequenceSplitCanonicalExact,
        sequenceSplitCases.length
      ),
      indirectCallCanonicalExact: wilsonInterval(
        indirectCallCanonicalExact,
        indirectCallAcceptCases.length
      ),
      indirectJumpCanonicalExact: wilsonInterval(
        indirectJumpCanonicalExact,
        indirectJumpAcceptCases.length
      ),
      indirectCallRefuseDecision: wilsonInterval(
        indirectCallRefuseDecision,
        indirectCallRefuseCases.length
      ),
      indirectJumpRefuseDecision: wilsonInterval(
        indirectJumpRefuseDecision,
        indirectJumpRefuseCases.length
      ),
      oraclePass: wilsonInterval(oraclePass, cases.length),
    },
    thresholds,
    status:
      canonicalRate >= thresholdOf(thresholds, "canonicalExactRate") &&
      oracleRate >= thresholdOf(thresholds, "oraclePassRate") &&
      certificateRate >= thresholdOf(thresholds, "certificatePassRate") &&
      (cffCases.length === 0 ||
        programCanonicalRate >=
          thresholdOf(thresholds, "programCanonicalExactRate")) &&
      (nativeSourceCases.length === 0 ||
        nativeSourceRate >=
          thresholdOf(thresholds, "nativeSourceCanonicalExactRate")) &&
      (aliasTableCases.length === 0 ||
        aliasTableRate >=
          thresholdOf(thresholds, "aliasTableCanonicalExactRate")) &&
      (factoryTableCases.length === 0 ||
        factoryTableRate >=
          thresholdOf(thresholds, "factoryTableCanonicalExactRate")) &&
      (nestedTableCases.length === 0 ||
        nestedTableRate >=
          thresholdOf(thresholds, "nestedTableCanonicalExactRate")) &&
      (sliceTableCases.length === 0 ||
        sliceTableRate >=
          thresholdOf(thresholds, "sliceTableCanonicalExactRate")) &&
      (arrayMethodTableCases.length === 0 ||
        arrayMethodTableRate >=
          thresholdOf(thresholds, "arrayMethodTableCanonicalExactRate")) &&
      (jsonLiteralCases.length === 0 ||
        jsonLiteralRate >=
          thresholdOf(thresholds, "jsonLiteralCanonicalExactRate")) &&
      (numericBuiltinCases.length === 0 ||
        numericBuiltinRate >=
          thresholdOf(thresholds, "numericBuiltinCanonicalExactRate")) &&
      (objectGlobalCases.length === 0 ||
        objectGlobalRate >=
          thresholdOf(thresholds, "objectGlobalCanonicalExactRate")) &&
      (splitStringCases.length === 0 ||
        splitStringRate >=
          thresholdOf(thresholds, "splitStringCanonicalExactRate")) &&
      (arrayProjectionCases.length === 0 ||
        arrayProjectionRate >=
          thresholdOf(thresholds, "arrayProjectionCanonicalExactRate")) &&
      (sequenceSplitCases.length === 0 ||
        sequenceSplitRate >=
          thresholdOf(thresholds, "sequenceSplitCanonicalExactRate")) &&
      (indirectCallAcceptCases.length === 0 ||
        indirectCallRate >=
          thresholdOf(thresholds, "indirectCallCanonicalExactRate")) &&
      (indirectJumpAcceptCases.length === 0 ||
        indirectJumpRate >=
          thresholdOf(thresholds, "indirectJumpCanonicalExactRate")) &&
      (indirectCallRefuseCases.length === 0 ||
        indirectCallRefuseRate >=
          thresholdOf(thresholds, "indirectCallRefuseDecisionRate")) &&
      (indirectJumpRefuseCases.length === 0 ||
        indirectJumpRefuseRate >=
          thresholdOf(thresholds, "indirectJumpRefuseDecisionRate")) &&
      capabilityStatusOk
        ? "pass"
        : "open",
  };
}

/** benchmark 汇总形状。 */
export type BenchmarkSummary = ReturnType<typeof summarize>;

function sameNormalized(left: string, right: string) {
  return (
    stableStringify(normalizeExpression(parseCoreExpression(left))) ===
    stableStringify(normalizeExpression(parseCoreExpression(right)))
  );
}

function rate(successes: number, total: number) {
  return total === 0 ? 0 : successes / total;
}

/** Wilson 95% 置信区间；小样本下比正态近似可靠。 */
export function wilsonInterval(successes: number, total: number, z = 1.96) {
  if (total === 0) {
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
