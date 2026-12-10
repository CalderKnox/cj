import fs from "node:fs";
import path from "node:path";

import { hashJson } from "./harness/stable.js";

/** 验收豁免条目；`criterion` / `reason` 必须非空，`expires` 为可选日期。 */
// oxlint-disable-next-line typescript/consistent-type-definitions -- an interface would not be assignable to ConfigSection's index signature
export type WaiverConfig = {
  criterion: string;
  reason: string;
  expires?: string | null;
};

/**
 * 严格 V&V 的默认策略。
 *
 * 默认是 fail-closed：警告在 strict 模式下会阻止阶段通过；验收必须看到
 * 完整的上游证据；没有语料、没有差分样本、测试数为零都视为失败。
 */
export const DEFAULT_CONFIG = {
  schemaVersion: 1,
  strict: true,
  corpus: {
    includeTargetBundle: true,
  },
  execute: {
    timeoutMs: 1000,
    maxDepth: 8,
    maxEntries: 1000,
  },
  detect: {
    failOnWarnings: true,
    maxGrowthPercent: 25,
    baseline: {
      enabled: true,
      path: "packages/verification/src/vv/baselines/detection.json",
      failOnDrift: true,
    },
  },
  verify: {
    differential: true,
    idempotent: true,
    deterministic: true,
    directives: true,
    parseOutput: true,
    minDifferentialCases: 10,
  },
  test: {
    timeoutMs: 300_000,
    minTests: 2080,
    extraArgs: [],
    lanes: [
      "test/unit",
      "test/module",
      "test/interface",
      "test/acceptance",
      "test/analysis",
      "test/differential",
      "test/metamorphic",
      "test/combinatorial",
      "test/fuzz",
      "test/property",
      "test/boundary",
      "test/compilation",
    ],
    fuzz: { cases: 36, seed: 0x5e_ed },
    metamorphic: { maxCases: 10 },
    combinatorial: { maxCases: 6 },
    property: { runs: 40 },
  },
  check: {
    enabled: true,
    lanes: [
      "check/format",
      "check/lint",
      "check/output-lint",
      "check/types",
      "check/syntax",
      "check/static",
      "check/dead-code",
      "check/duplicate",
      "check/complexity",
      "check/code-smell",
      "check/api-compat",
      "check/documentation",
      "check/ontology",
    ],
    format: {
      roots: [
        "packages",
        "scripts",
        "README.md",
        "docs",
        "package.json",
        "pnpm-workspace.yaml",
        "tsconfig.json",
        "tsconfig.base.json",
        "packages/verification/src/vv/config.json",
        "packages/verification/src/vv/baselines",
      ],
      timeoutMs: 60_000,
    },
    lint: {
      roots: [
        "packages/core/src",
        "packages/engine/src",
        "packages/analysis/src",
        "packages/restore/src",
        "packages/cj/src",
        "packages/verification/src",
        "scripts",
      ],
      maxErrors: 0,
      maxWarnings: 0,
      timeoutMs: 60_000,
    },
    types: {},
    syntax: {
      roots: ["packages", "scripts"],
      jsonFiles: [
        "package.json",
        "packages/verification/src/vv/config.json",
        "packages/verification/src/vv/baselines/detection.json",
        "packages/verification/src/vv/baselines/api.json",
      ],
    },
    static: {
      includeTests: true,
      maxErrors: 0,
      maxWarnings: 100,
    },
    deadCode: {
      includeTests: false,
      maxErrors: 0,
      maxWarnings: 100,
    },
    duplicate: {
      roots: [
        "packages/core",
        "packages/engine",
        "packages/analysis",
        "packages/restore",
        "packages/cj",
      ],
      minNodes: 60,
      maxGroups: 2,
    },
    complexity: {
      roots: [
        "packages/core",
        "packages/engine",
        "packages/analysis",
        "packages/restore",
        "packages/cj",
      ],
      cyclomatic: 50,
      cognitive: 80,
      maxViolations: 0,
    },
    smell: {
      roots: [
        "packages/core",
        "packages/engine",
        "packages/analysis",
        "packages/restore",
        "packages/cj",
      ],
      softFunctionLines: 120,
      hardFunctionLines: 280,
      softParams: 5,
      hardParams: 8,
      softNesting: 4,
      hardNesting: 6,
      softFileLines: 600,
      hardFileLines: 1300,
    },
    apiBaseline: "packages/verification/src/vv/baselines/api.json",
    docs: {
      required: ["AGENTS.md", "README.md", "docs/verification-validation.md"],
      roots: [
        "AGENTS.md",
        "README.md",
        ".claude",
        ".github",
        "docs",
        "ontology",
        "packages",
        "scripts",
      ],
      codeRoots: [
        "packages/core",
        "packages/engine",
        "packages/analysis",
        "packages/restore",
        "packages/cj",
        "scripts",
      ],
    },
    ontology: {
      binary: "open-ontologies",
      timeoutMs: 120_000,
    },
    // null 表示不限制残留诊断数量；check/output-lint 读取该值。
    outputLint: {
      residueLimit: null,
    },
  },
  validate: {
    enabled: true,
    lanes: [
      "validate/formal",
      "validate/simulation",
      "validate/static-analysis",
      "validate/runtime-monitor",
      "validate/statistical",
      "validate/engine",
      "validate/rebuild",
      "validate/reconstruction",
      "validate/restore",
      "validate/clean",
      "validate/optimization",
    ],
    simulation: { minExpectedCases: 10 },
    statistical: { samples: 100, minPassRate: 0.95, repetitions: 5 },
  },
  reconstruction: {
    count: 10,
    seed: 7,
    tier: "proven",
    includeCff: true,
    includeNativeSource: true,
    includeAliasTable: true,
    includeFactoryTable: true,
    includeNestedTable: true,
    includeSliceTable: true,
    includeArrayMethodTable: true,
    includeJsonLiteral: true,
    includeNumericBuiltin: true,
    includeObjectGlobal: true,
    includeSplitString: true,
    includeArrayProjection: true,
    includeSequenceSplit: true,
    includeIndirectCall: true,
    includeIndirectJump: true,
    includeWebpack: true,
    includeBrowserify: true,
    includeEs6Syntax: true,
    includeAsyncAwait: true,
    includeClass: true,
    includeTypeScriptHelpers: true,
    bound: 1_048_576,
    canonicalExactRate: 0.95,
    oraclePassRate: 1,
    certificatePassRate: 1,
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
    // async-await / class / typescript-helpers 的 capability 指标沿用 case
    // 模块的 status:"open"：报告但不参与 benchmark / validate 的总状态门禁。
    // 阈值保留为 1，便于显式记录目标，而不是放宽或删除。
    asyncAwaitCanonicalExactRate: 1,
    asyncAwaitRefuseDecisionRate: 1,
    classCanonicalExactRate: 1,
    classRefuseDecisionRate: 1,
    typescriptHelpersCanonicalExactRate: 1,
    typescriptHelpersRefuseDecisionRate: 1,
  },
  evaluate: {
    thresholds: {
      minCases: 20,
      minSemanticPassRate: 1,
      minIdempotencyRate: 1,
      minDeterminismRate: 1,
      minChangedRate: 0.5,
      maxSizeDeltaPercent: 15,
      maxP95TransformMs: 5000,
      minResidueReductionRate: 0.5,
    },
  },
  confirm: {
    replaySamples: 3,
    requireUpstream: ["detect", "test", "verify", "evaluate"],
  },
  acceptance: {
    allowWaivers: true,
    // SAFETY: the default contains no waivers; validateConfig() checks every
    // entry before the config is used.
    waivers: [] as WaiverConfig[],
  },
};

const ALLOWED = {
  root: new Set([
    "schemaVersion",
    "strict",
    "corpus",
    "execute",
    "detect",
    "verify",
    "test",
    "check",
    "validate",
    "reconstruction",
    "evaluate",
    "confirm",
    "acceptance",
  ]),
  corpus: new Set(["includeTargetBundle"]),
  execute: new Set(["timeoutMs", "maxDepth", "maxEntries"]),
  detect: new Set(["failOnWarnings", "maxGrowthPercent", "baseline"]),
  "detect.baseline": new Set(["enabled", "path", "failOnDrift"]),
  verify: new Set([
    "differential",
    "idempotent",
    "deterministic",
    "directives",
    "parseOutput",
    "minDifferentialCases",
  ]),
  test: new Set([
    "timeoutMs",
    "minTests",
    "extraArgs",
    "lanes",
    "fuzz",
    "metamorphic",
    "combinatorial",
    "property",
  ]),
  "test.fuzz": new Set(["cases", "seed"]),
  "test.metamorphic": new Set(["maxCases"]),
  "test.combinatorial": new Set(["maxCases"]),
  "test.property": new Set(["runs"]),
  check: new Set([
    "enabled",
    "lanes",
    "format",
    "lint",
    "types",
    "syntax",
    "static",
    "deadCode",
    "duplicate",
    "complexity",
    "smell",
    "apiBaseline",
    "docs",
    "ontology",
    "outputLint",
  ]),
  "check.format": new Set(["roots", "timeoutMs"]),
  "check.lint": new Set(["roots", "maxErrors", "maxWarnings", "timeoutMs"]),
  "check.types": new Set([]),
  "check.syntax": new Set(["roots", "jsonFiles"]),
  "check.static": new Set(["includeTests", "maxErrors", "maxWarnings"]),
  "check.deadCode": new Set(["includeTests", "maxErrors", "maxWarnings"]),
  "check.duplicate": new Set(["roots", "minNodes", "maxGroups"]),
  "check.complexity": new Set([
    "roots",
    "cyclomatic",
    "cognitive",
    "maxViolations",
  ]),
  "check.smell": new Set([
    "roots",
    "softFunctionLines",
    "hardFunctionLines",
    "softParams",
    "hardParams",
    "softNesting",
    "hardNesting",
    "softFileLines",
    "hardFileLines",
  ]),
  "check.docs": new Set(["required", "roots", "codeRoots"]),
  "check.ontology": new Set(["binary", "timeoutMs"]),
  "check.outputLint": new Set(["residueLimit"]),
  validate: new Set(["enabled", "lanes", "simulation", "statistical"]),
  "validate.simulation": new Set(["minExpectedCases"]),
  "validate.statistical": new Set(["samples", "minPassRate", "repetitions"]),
  reconstruction: new Set([
    "count",
    "seed",
    "tier",
    "includeCff",
    "includeNativeSource",
    "includeAliasTable",
    "includeFactoryTable",
    "includeNestedTable",
    "includeSliceTable",
    "includeArrayMethodTable",
    "includeJsonLiteral",
    "includeNumericBuiltin",
    "includeObjectGlobal",
    "includeSplitString",
    "includeArrayProjection",
    "includeSequenceSplit",
    "includeIndirectCall",
    "includeIndirectJump",
    "includeWebpack",
    "includeBrowserify",
    "includeEs6Syntax",
    "includeAsyncAwait",
    "includeClass",
    "includeTypeScriptHelpers",
    "bound",
    "canonicalExactRate",
    "oraclePassRate",
    "certificatePassRate",
    "nativeSourceCanonicalExactRate",
    "aliasTableCanonicalExactRate",
    "factoryTableCanonicalExactRate",
    "nestedTableCanonicalExactRate",
    "sliceTableCanonicalExactRate",
    "arrayMethodTableCanonicalExactRate",
    "jsonLiteralCanonicalExactRate",
    "numericBuiltinCanonicalExactRate",
    "objectGlobalCanonicalExactRate",
    "splitStringCanonicalExactRate",
    "arrayProjectionCanonicalExactRate",
    "sequenceSplitCanonicalExactRate",
    "indirectCallCanonicalExactRate",
    "indirectJumpCanonicalExactRate",
    "indirectCallRefuseDecisionRate",
    "indirectJumpRefuseDecisionRate",
    "webpackUnpackCanonicalExactRate",
    "webpackUnpackRefuseDecisionRate",
    "browserifyUnpackCanonicalExactRate",
    "browserifyUnpackRefuseDecisionRate",
    "es6SyntaxCanonicalExactRate",
    "es6SyntaxRefuseDecisionRate",
    "asyncAwaitCanonicalExactRate",
    "asyncAwaitRefuseDecisionRate",
    "classCanonicalExactRate",
    "classRefuseDecisionRate",
    "typescriptHelpersCanonicalExactRate",
    "typescriptHelpersRefuseDecisionRate",
  ]),
  evaluate: new Set(["thresholds"]),
  "evaluate.thresholds": new Set([
    "minCases",
    "minSemanticPassRate",
    "minIdempotencyRate",
    "minDeterminismRate",
    "minChangedRate",
    "maxSizeDeltaPercent",
    "maxP95TransformMs",
    "minResidueReductionRate",
  ]),
  confirm: new Set(["replaySamples", "requireUpstream"]),
  acceptance: new Set(["allowWaivers", "waivers"]),
};

/** 配置值的 JSON 形态。 */
/** 配置覆盖项的 JSON 对象形态。 */
interface ConfigSection {
  [key: string]: ConfigValue;
}

type ConfigValue =
  | string
  | number
  | boolean
  | null
  | ConfigValue[]
  | ConfigSection;

/** 默认配置的规范形状；覆盖项在合并后必须通过 `validateConfig`。 */
export type VvConfig = typeof DEFAULT_CONFIG;

/**
 * 加载配置：默认策略 + （可选的）JSON 覆盖。未知 key 直接报错，避免
 * 拼写错误导致某个严格约束悄悄失效。
 *
 * @param {{ file?: string | null, cwd?: string }} [options]
 * @returns {{ config: object, source: string | null, hash: string }}
 */
export function loadConfig(
  options: { file?: string | null; cwd?: string } = {}
) {
  const cwd = options.cwd ?? process.cwd();
  let source: string | null = null;
  let override: ConfigValue = {};

  if (options.file) {
    source = path.resolve(cwd, options.file);

    if (!fs.existsSync(source)) {
      throw new Error(`Config file not found: ${source}`);
    }

    override = readJson(source);
  } else {
    const defaultPath = path.join(
      cwd,
      "packages",
      "verification",
      "src",
      "vv",
      "config.json"
    );

    if (fs.existsSync(defaultPath)) {
      source = defaultPath;
      override = readJson(defaultPath);
    }
  }

  const config = mergeConfig(DEFAULT_CONFIG, override);
  validateConfig(config);

  return { config, source, hash: hashJson(config) };
}

/** 深合并配置覆盖项；对象逐层合并，其余值整体替换。 */
export function mergeConfig(base: VvConfig, override: ConfigValue): VvConfig {
  if (!isPlainObject(override)) {
    throw new Error("Config override must be a JSON object");
  }

  const result = deepClone(base);

  for (const [key, value] of Object.entries(override)) {
    const current: ConfigValue = Reflect.get(result, key);

    if (isPlainObject(value) && isPlainObject(current)) {
      // SAFETY: isPlainObject() checked both branches; nested config sections
      // are merged against the same shape after validation.
      Reflect.set(result, key, mergeConfig(current as VvConfig, value));
    } else {
      Reflect.set(result, key, deepClone(value));
    }
  }

  return result;
}

/** 严格校验类型、范围与未知字段。 */
export function validateConfig(config: VvConfig) {
  assertKnownKeys(config, ALLOWED.root, "config");

  assertBoolean(config.strict, "strict");
  assertInteger(config.schemaVersion, "schemaVersion", 1);

  assertKnownKeys(config.corpus, ALLOWED.corpus, "config.corpus");
  assertBoolean(
    config.corpus.includeTargetBundle,
    "corpus.includeTargetBundle"
  );

  assertKnownKeys(config.execute, ALLOWED.execute, "config.execute");
  assertPositiveInteger(config.execute.timeoutMs, "execute.timeoutMs");
  assertPositiveInteger(config.execute.maxDepth, "execute.maxDepth");
  assertPositiveInteger(config.execute.maxEntries, "execute.maxEntries");

  assertKnownKeys(config.detect, ALLOWED.detect, "config.detect");
  assertBoolean(config.detect.failOnWarnings, "detect.failOnWarnings");
  assertNonNegativeNumber(
    config.detect.maxGrowthPercent,
    "detect.maxGrowthPercent"
  );
  assertKnownKeys(
    config.detect.baseline,
    ALLOWED["detect.baseline"],
    "config.detect.baseline"
  );
  assertBoolean(config.detect.baseline.enabled, "detect.baseline.enabled");
  assertString(config.detect.baseline.path, "detect.baseline.path");
  assertBoolean(
    config.detect.baseline.failOnDrift,
    "detect.baseline.failOnDrift"
  );

  assertKnownKeys(config.verify, ALLOWED.verify, "config.verify");

  for (const key of [
    "differential",
    "idempotent",
    "deterministic",
    "directives",
    "parseOutput",
  ] as const) {
    assertBoolean(config.verify[key], `verify.${key}`);
  }

  assertNonNegativeInteger(
    config.verify.minDifferentialCases,
    "verify.minDifferentialCases"
  );

  assertKnownKeys(config.test, ALLOWED.test, "config.test");
  assertPositiveInteger(config.test.timeoutMs, "test.timeoutMs");
  assertNonNegativeInteger(config.test.minTests, "test.minTests");

  if (
    !Array.isArray(config.test.extraArgs) ||
    !config.test.extraArgs.every((arg) => typeof arg === "string")
  ) {
    throw new Error("test.extraArgs must be an array of strings");
  }

  assertStringArray(config.test.lanes, "test.lanes");
  assertKnownKeys(config.test.fuzz, ALLOWED["test.fuzz"], "config.test.fuzz");
  assertPositiveInteger(config.test.fuzz.cases, "test.fuzz.cases");
  assertNonNegativeInteger(config.test.fuzz.seed, "test.fuzz.seed");
  assertKnownKeys(
    config.test.metamorphic,
    ALLOWED["test.metamorphic"],
    "config.test.metamorphic"
  );
  assertNonNegativeInteger(
    config.test.metamorphic.maxCases,
    "test.metamorphic.maxCases"
  );
  assertKnownKeys(
    config.test.combinatorial,
    ALLOWED["test.combinatorial"],
    "config.test.combinatorial"
  );
  assertNonNegativeInteger(
    config.test.combinatorial.maxCases,
    "test.combinatorial.maxCases"
  );
  assertKnownKeys(
    config.test.property,
    ALLOWED["test.property"],
    "config.test.property"
  );
  assertPositiveInteger(config.test.property.runs, "test.property.runs");

  assertKnownKeys(config.check, ALLOWED.check, "config.check");
  assertBoolean(config.check.enabled, "check.enabled");
  assertStringArray(config.check.lanes, "check.lanes");
  assertKnownKeys(
    config.check.format,
    ALLOWED["check.format"],
    "config.check.format"
  );
  assertStringArray(config.check.format.roots, "check.format.roots");
  assertPositiveInteger(
    config.check.format.timeoutMs,
    "check.format.timeoutMs"
  );
  assertKnownKeys(
    config.check.lint,
    ALLOWED["check.lint"],
    "config.check.lint"
  );
  assertStringArray(config.check.lint.roots, "check.lint.roots");
  assertNonNegativeInteger(config.check.lint.maxErrors, "check.lint.maxErrors");
  assertNonNegativeInteger(
    config.check.lint.maxWarnings,
    "check.lint.maxWarnings"
  );
  assertPositiveInteger(config.check.lint.timeoutMs, "check.lint.timeoutMs");
  assertKnownKeys(
    config.check.types,
    ALLOWED["check.types"],
    "config.check.types"
  );
  assertKnownKeys(
    config.check.syntax,
    ALLOWED["check.syntax"],
    "config.check.syntax"
  );
  assertStringArray(config.check.syntax.roots, "check.syntax.roots");
  assertStringArray(config.check.syntax.jsonFiles, "check.syntax.jsonFiles");
  assertKnownKeys(
    config.check.static,
    ALLOWED["check.static"],
    "config.check.static"
  );
  assertBoolean(config.check.static.includeTests, "check.static.includeTests");
  assertNonNegativeInteger(
    config.check.static.maxErrors,
    "check.static.maxErrors"
  );
  assertNonNegativeInteger(
    config.check.static.maxWarnings,
    "check.static.maxWarnings"
  );
  assertKnownKeys(
    config.check.deadCode,
    ALLOWED["check.deadCode"],
    "config.check.deadCode"
  );
  assertBoolean(
    config.check.deadCode.includeTests,
    "check.deadCode.includeTests"
  );
  assertNonNegativeInteger(
    config.check.deadCode.maxErrors,
    "check.deadCode.maxErrors"
  );
  assertNonNegativeInteger(
    config.check.deadCode.maxWarnings,
    "check.deadCode.maxWarnings"
  );
  assertKnownKeys(
    config.check.duplicate,
    ALLOWED["check.duplicate"],
    "config.check.duplicate"
  );
  assertStringArray(config.check.duplicate.roots, "check.duplicate.roots");
  assertPositiveInteger(
    config.check.duplicate.minNodes,
    "check.duplicate.minNodes"
  );
  assertNonNegativeInteger(
    config.check.duplicate.maxGroups,
    "check.duplicate.maxGroups"
  );
  assertKnownKeys(
    config.check.complexity,
    ALLOWED["check.complexity"],
    "config.check.complexity"
  );
  assertStringArray(config.check.complexity.roots, "check.complexity.roots");
  assertPositiveInteger(
    config.check.complexity.cyclomatic,
    "check.complexity.cyclomatic"
  );
  assertPositiveInteger(
    config.check.complexity.cognitive,
    "check.complexity.cognitive"
  );
  assertNonNegativeInteger(
    config.check.complexity.maxViolations,
    "check.complexity.maxViolations"
  );
  assertKnownKeys(
    config.check.smell,
    ALLOWED["check.smell"],
    "config.check.smell"
  );
  assertStringArray(config.check.smell.roots, "check.smell.roots");

  for (const key of [
    "softFunctionLines",
    "hardFunctionLines",
    "softParams",
    "hardParams",
    "softNesting",
    "hardNesting",
    "softFileLines",
    "hardFileLines",
  ] as const) {
    assertPositiveInteger(config.check.smell[key], `check.smell.${key}`);
  }

  assertString(config.check.apiBaseline, "check.apiBaseline");
  assertKnownKeys(
    config.check.docs,
    ALLOWED["check.docs"],
    "config.check.docs"
  );
  assertStringArray(config.check.docs.required, "check.docs.required");
  assertStringArray(config.check.docs.roots, "check.docs.roots");
  assertStringArray(config.check.docs.codeRoots, "check.docs.codeRoots");
  assertKnownKeys(
    config.check.ontology,
    ALLOWED["check.ontology"],
    "config.check.ontology"
  );
  assertString(config.check.ontology.binary, "check.ontology.binary");
  assertPositiveInteger(
    config.check.ontology.timeoutMs,
    "check.ontology.timeoutMs"
  );
  if (config.check.outputLint !== undefined) {
    assertKnownKeys(
      config.check.outputLint,
      ALLOWED["check.outputLint"],
      "config.check.outputLint"
    );
    const { residueLimit } = config.check.outputLint;

    if (residueLimit !== undefined && residueLimit !== null) {
      assertNonNegativeInteger(
        residueLimit,
        "config.check.outputLint.residueLimit"
      );
    }
  }

  assertKnownKeys(config.validate, ALLOWED.validate, "config.validate");
  assertBoolean(config.validate.enabled, "validate.enabled");
  assertStringArray(config.validate.lanes, "validate.lanes");
  assertKnownKeys(
    config.validate.simulation,
    ALLOWED["validate.simulation"],
    "config.validate.simulation"
  );
  assertNonNegativeInteger(
    config.validate.simulation.minExpectedCases,
    "validate.simulation.minExpectedCases"
  );
  assertKnownKeys(
    config.validate.statistical,
    ALLOWED["validate.statistical"],
    "config.validate.statistical"
  );
  assertPositiveInteger(
    config.validate.statistical.samples,
    "validate.statistical.samples"
  );
  assertRate(
    config.validate.statistical.minPassRate,
    "validate.statistical.minPassRate"
  );
  assertPositiveInteger(
    config.validate.statistical.repetitions,
    "validate.statistical.repetitions"
  );

  assertKnownKeys(
    config.reconstruction,
    ALLOWED.reconstruction,
    "config.reconstruction"
  );
  assertPositiveInteger(config.reconstruction.count, "reconstruction.count");
  assertPositiveInteger(config.reconstruction.seed, "reconstruction.seed");
  assertString(config.reconstruction.tier, "reconstruction.tier");

  if (!["proven", "tested"].includes(config.reconstruction.tier)) {
    throw new Error("reconstruction.tier must be proven or tested");
  }

  assertBoolean(config.reconstruction.includeCff, "reconstruction.includeCff");
  assertBoolean(
    config.reconstruction.includeNativeSource,
    "reconstruction.includeNativeSource"
  );
  assertBoolean(
    config.reconstruction.includeAliasTable,
    "reconstruction.includeAliasTable"
  );
  assertBoolean(
    config.reconstruction.includeFactoryTable,
    "reconstruction.includeFactoryTable"
  );
  assertBoolean(
    config.reconstruction.includeNestedTable,
    "reconstruction.includeNestedTable"
  );
  assertBoolean(
    config.reconstruction.includeSliceTable,
    "reconstruction.includeSliceTable"
  );
  assertBoolean(
    config.reconstruction.includeArrayMethodTable,
    "reconstruction.includeArrayMethodTable"
  );
  assertBoolean(
    config.reconstruction.includeJsonLiteral,
    "reconstruction.includeJsonLiteral"
  );
  assertBoolean(
    config.reconstruction.includeNumericBuiltin,
    "reconstruction.includeNumericBuiltin"
  );
  assertBoolean(
    config.reconstruction.includeObjectGlobal,
    "reconstruction.includeObjectGlobal"
  );
  assertBoolean(
    config.reconstruction.includeSplitString,
    "reconstruction.includeSplitString"
  );
  assertBoolean(
    config.reconstruction.includeArrayProjection,
    "reconstruction.includeArrayProjection"
  );
  assertBoolean(
    config.reconstruction.includeSequenceSplit,
    "reconstruction.includeSequenceSplit"
  );
  assertBoolean(
    config.reconstruction.includeIndirectCall,
    "reconstruction.includeIndirectCall"
  );
  assertBoolean(
    config.reconstruction.includeIndirectJump,
    "reconstruction.includeIndirectJump"
  );

  for (const key of [
    "includeWebpack",
    "includeBrowserify",
    "includeEs6Syntax",
    "includeAsyncAwait",
    "includeClass",
    "includeTypeScriptHelpers",
  ] as const) {
    assertBoolean(config.reconstruction[key], `reconstruction.${key}`);
  }

  assertPositiveInteger(config.reconstruction.bound, "reconstruction.bound");

  for (const key of [
    "canonicalExactRate",
    "oraclePassRate",
    "certificatePassRate",
    "nativeSourceCanonicalExactRate",
    "aliasTableCanonicalExactRate",
    "factoryTableCanonicalExactRate",
    "nestedTableCanonicalExactRate",
    "sliceTableCanonicalExactRate",
    "arrayMethodTableCanonicalExactRate",
    "jsonLiteralCanonicalExactRate",
    "numericBuiltinCanonicalExactRate",
    "objectGlobalCanonicalExactRate",
    "splitStringCanonicalExactRate",
    "arrayProjectionCanonicalExactRate",
    "sequenceSplitCanonicalExactRate",
    "indirectCallCanonicalExactRate",
    "indirectJumpCanonicalExactRate",
    "indirectCallRefuseDecisionRate",
    "indirectJumpRefuseDecisionRate",
    "webpackUnpackCanonicalExactRate",
    "webpackUnpackRefuseDecisionRate",
    "browserifyUnpackCanonicalExactRate",
    "browserifyUnpackRefuseDecisionRate",
    "es6SyntaxCanonicalExactRate",
    "es6SyntaxRefuseDecisionRate",
    "asyncAwaitCanonicalExactRate",
    "asyncAwaitRefuseDecisionRate",
    "classCanonicalExactRate",
    "classRefuseDecisionRate",
    "typescriptHelpersCanonicalExactRate",
    "typescriptHelpersRefuseDecisionRate",
  ] as const) {
    assertRate(config.reconstruction[key], `reconstruction.${key}`);
  }

  assertKnownKeys(config.evaluate, ALLOWED.evaluate, "config.evaluate");
  assertKnownKeys(
    config.evaluate.thresholds,
    ALLOWED["evaluate.thresholds"],
    "config.evaluate.thresholds"
  );
  const { thresholds } = config.evaluate;
  assertNonNegativeInteger(thresholds.minCases, "evaluate.thresholds.minCases");

  for (const key of [
    "minSemanticPassRate",
    "minIdempotencyRate",
    "minDeterminismRate",
    "minChangedRate",
    "minResidueReductionRate",
  ] as const) {
    assertRate(thresholds[key], `evaluate.thresholds.${key}`);
  }

  assertNonNegativeNumber(
    thresholds.maxSizeDeltaPercent,
    "evaluate.thresholds.maxSizeDeltaPercent"
  );
  assertPositiveInteger(
    thresholds.maxP95TransformMs,
    "evaluate.thresholds.maxP95TransformMs"
  );

  assertKnownKeys(config.confirm, ALLOWED.confirm, "config.confirm");
  assertNonNegativeInteger(
    config.confirm.replaySamples,
    "confirm.replaySamples"
  );

  if (!Array.isArray(config.confirm.requireUpstream)) {
    throw new Error("confirm.requireUpstream must be an array");
  }

  assertKnownKeys(config.acceptance, ALLOWED.acceptance, "config.acceptance");
  assertBoolean(config.acceptance.allowWaivers, "acceptance.allowWaivers");

  if (!Array.isArray(config.acceptance.waivers)) {
    throw new Error("acceptance.waivers must be an array");
  }

  for (const [index, waiver] of config.acceptance.waivers.entries()) {
    if (!waiver || typeof waiver !== "object" || Array.isArray(waiver)) {
      throw new Error(`acceptance.waivers[${index}] must be an object`);
    }

    assertString(waiver.criterion, `acceptance.waivers[${index}].criterion`);
    assertString(waiver.reason, `acceptance.waivers[${index}].reason`);

    if (waiver.reason.trim() === "") {
      throw new Error(`acceptance.waivers[${index}].reason must not be empty`);
    }

    if (waiver.expires != null && typeof waiver.expires !== "string") {
      throw new Error(
        `acceptance.waivers[${index}].expires must be a string or null`
      );
    }
  }

  return config;
}

function readJson(file: string) {
  try {
    const parsed: ConfigValue = JSON.parse(fs.readFileSync(file, "utf-8"));

    return parsed;
  } catch (error) {
    throw new Error(
      `Cannot parse config ${file}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }
}

function assertKnownKeys(
  value: ConfigValue,
  allowed: Set<string>,
  location: string
) {
  if (!isPlainObject(value)) {
    throw new Error(`${location} must be an object`);
  }

  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new Error(`Unknown config key: ${location}.${key}`);
    }
  }
}

function assertBoolean(value: ConfigValue, location: string) {
  if (typeof value !== "boolean") {
    throw new Error(`${location} must be a boolean`);
  }
}

function assertString(value: ConfigValue, location: string) {
  if (typeof value !== "string") {
    throw new Error(`${location} must be a string`);
  }
}

function assertInteger(value: ConfigValue, location: string, min: number) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    throw new Error(`${location} must be an integer >= ${min}`);
  }
}

function assertStringArray(value: ConfigValue, location: string) {
  if (
    !Array.isArray(value) ||
    !value.every((entry) => typeof entry === "string")
  ) {
    throw new Error(`${location} must be an array of strings`);
  }
}

function assertPositiveInteger(value: ConfigValue, location: string) {
  assertInteger(value, location, 1);
}

function assertNonNegativeInteger(value: ConfigValue, location: string) {
  assertInteger(value, location, 0);
}

function assertNonNegativeNumber(value: ConfigValue, location: string) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${location} must be a finite number >= 0`);
  }
}

function assertRate(value: ConfigValue, location: string) {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > 1
  ) {
    throw new Error(`${location} must be a number between 0 and 1`);
  }
}

// oxlint-disable-next-line landmines/no-explicit-return-types -- type predicate requires an explicit signature
function isPlainObject(value: ConfigValue): value is ConfigSection {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// oxlint-disable-next-line landmines/no-explicit-return-types -- recursive generic clone requires an explicit contract
function deepClone<T extends ConfigValue>(value: T): T {
  if (Array.isArray(value)) {
    // SAFETY: Array.isArray narrows to an array of the same element type; the
    // clone preserves that structure.
    return value.map((entry) => deepClone(entry)) as T;
  }

  if (isPlainObject(value)) {
    const result: ConfigSection = {};

    for (const [key, entry] of Object.entries(value)) {
      result[key] = deepClone(entry);
    }

    // SAFETY: cloning a plain dictionary preserves its structural type.
    return result as T;
  }

  return value;
}
