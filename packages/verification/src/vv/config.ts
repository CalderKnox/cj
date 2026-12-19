import fs from "node:fs";
import path from "node:path";

import { hashJson } from "./harness/stable.js";
import { STAGE_ORDER } from "./stage-order.js";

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
    timeoutMs: 600_000,
    minTests: 4500,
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
    // SAFETY: the default seed matrix is empty; validateConfig() checks every entry as a non-negative integer.
    fuzz: { cases: 36, seed: 0x5e_ed, seedMatrix: [] as number[] },
    metamorphic: { maxCases: 10 },
    combinatorial: { maxCases: 6 },
    // SAFETY: the default seed matrix is empty; validateConfig() checks every entry as a non-negative integer.
    property: { runs: 40, seedMatrix: [] as number[] },
    // 周期性 mutation kill-rate 门禁：构建失败或未执行的变异不计 kill。
    mutation: { minKillRate: 1, periodicIntervalDays: 7 },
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

/** 配置覆盖项的 JSON 对象形态。 */
interface ConfigSection {
  [key: string]: ConfigValue;
}

/** 配置值的 JSON 形态。 */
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

const FORBIDDEN_CONFIG_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

/** 深合并配置覆盖项；对象逐层合并，其余值整体替换。 */
export function mergeConfig(base: VvConfig, override: ConfigValue): VvConfig {
  if (!isPlainObject(override)) {
    throw new Error("Config override must be a JSON object");
  }

  const result = deepClone(base);

  for (const [key, value] of Object.entries(override)) {
    if (FORBIDDEN_CONFIG_KEYS.has(key)) {
      throw new Error(`Forbidden config key: config.${key}`);
    }

    const current: ConfigValue | undefined = Object.hasOwn(result, key)
      ? Reflect.get(result, key)
      : undefined;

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

type Validator = (value: ConfigValue | undefined, location: string) => void;

type SectionRules<T> = {
  [Key in keyof T]: T[Key] extends ConfigSection
    ? SectionRules<T[Key]> | Validator
    : Validator;
};

interface Rules {
  [key: string]: Validator | Rules;
}

// 字段声明同时决定允许的键与校验次序，保证多处配置错误时首个诊断稳定。
const CONFIG_RULES = {
  strict: assertBoolean,
  schemaVersion: assertSchemaVersion,
  corpus: {
    includeTargetBundle: assertBoolean,
  },
  execute: {
    timeoutMs: assertPositiveInteger,
    maxDepth: assertPositiveInteger,
    maxEntries: assertPositiveInteger,
  },
  detect: {
    failOnWarnings: assertBoolean,
    maxGrowthPercent: assertNonNegativeNumber,
    baseline: {
      enabled: assertBoolean,
      path: assertRepoRelativePath,
      failOnDrift: assertBoolean,
    },
  },
  verify: {
    differential: assertBoolean,
    idempotent: assertBoolean,
    deterministic: assertBoolean,
    directives: assertBoolean,
    parseOutput: assertBoolean,
    minDifferentialCases: assertPositiveInteger,
  },
  test: {
    timeoutMs: assertPositiveInteger,
    minTests: assertPositiveInteger,
    extraArgs: assertStringArray,
    lanes: assertStringArray,
    fuzz: {
      cases: assertPositiveInteger,
      seed: assertNonNegativeInteger,
      seedMatrix: assertSeedMatrix,
    },
    metamorphic: {
      maxCases: assertNonNegativeInteger,
    },
    combinatorial: {
      maxCases: assertNonNegativeInteger,
    },
    property: {
      runs: assertPositiveInteger,
      seedMatrix: assertSeedMatrix,
    },
    mutation: {
      minKillRate: assertRate,
      periodicIntervalDays: assertPositiveInteger,
    },
  },
  check: {
    enabled: assertBoolean,
    lanes: assertStringArray,
    format: {
      roots: assertStringArray,
      timeoutMs: assertPositiveInteger,
    },
    lint: {
      roots: assertStringArray,
      maxErrors: assertNonNegativeInteger,
      maxWarnings: assertNonNegativeInteger,
      timeoutMs: assertPositiveInteger,
    },
    types: {},
    syntax: {
      roots: assertStringArray,
      jsonFiles: assertStringArray,
    },
    static: {
      includeTests: assertBoolean,
      maxErrors: assertNonNegativeInteger,
      maxWarnings: assertNonNegativeInteger,
    },
    deadCode: {
      includeTests: assertBoolean,
      maxErrors: assertNonNegativeInteger,
      maxWarnings: assertNonNegativeInteger,
    },
    duplicate: {
      roots: assertStringArray,
      minNodes: assertPositiveInteger,
      maxGroups: assertNonNegativeInteger,
    },
    complexity: {
      roots: assertStringArray,
      cyclomatic: assertPositiveInteger,
      cognitive: assertPositiveInteger,
      maxViolations: assertNonNegativeInteger,
    },
    smell: {
      roots: assertStringArray,
      softFunctionLines: assertPositiveInteger,
      hardFunctionLines: assertPositiveInteger,
      softParams: assertPositiveInteger,
      hardParams: assertPositiveInteger,
      softNesting: assertPositiveInteger,
      hardNesting: assertPositiveInteger,
      softFileLines: assertPositiveInteger,
      hardFileLines: assertPositiveInteger,
    },
    apiBaseline: assertString,
    docs: {
      required: assertStringArray,
      roots: assertStringArray,
      codeRoots: assertStringArray,
    },
    ontology: {
      binary: assertString,
      timeoutMs: assertPositiveInteger,
    },
    outputLint: assertOutputLint,
  },
  validate: {
    enabled: assertBoolean,
    lanes: assertStringArray,
    simulation: {
      minExpectedCases: assertNonNegativeInteger,
    },
    statistical: {
      samples: assertPositiveInteger,
      minPassRate: assertRate,
      repetitions: assertPositiveInteger,
    },
  },
  reconstruction: {
    count: assertPositiveSafeInteger,
    seed: assertPositiveSafeInteger,
    tier: assertTier,
    includeCff: assertBoolean,
    includeNativeSource: assertBoolean,
    includeAliasTable: assertBoolean,
    includeFactoryTable: assertBoolean,
    includeNestedTable: assertBoolean,
    includeSliceTable: assertBoolean,
    includeArrayMethodTable: assertBoolean,
    includeJsonLiteral: assertBoolean,
    includeNumericBuiltin: assertBoolean,
    includeObjectGlobal: assertBoolean,
    includeSplitString: assertBoolean,
    includeArrayProjection: assertBoolean,
    includeSequenceSplit: assertBoolean,
    includeIndirectCall: assertBoolean,
    includeIndirectJump: assertBoolean,
    includeWebpack: assertBoolean,
    includeBrowserify: assertBoolean,
    includeEs6Syntax: assertBoolean,
    includeAsyncAwait: assertBoolean,
    includeClass: assertBoolean,
    includeTypeScriptHelpers: assertBoolean,
    bound: assertPositiveSafeInteger,
    canonicalExactRate: assertRate,
    oraclePassRate: assertRate,
    certificatePassRate: assertRate,
    nativeSourceCanonicalExactRate: assertRate,
    aliasTableCanonicalExactRate: assertRate,
    factoryTableCanonicalExactRate: assertRate,
    nestedTableCanonicalExactRate: assertRate,
    sliceTableCanonicalExactRate: assertRate,
    arrayMethodTableCanonicalExactRate: assertRate,
    jsonLiteralCanonicalExactRate: assertRate,
    numericBuiltinCanonicalExactRate: assertRate,
    objectGlobalCanonicalExactRate: assertRate,
    splitStringCanonicalExactRate: assertRate,
    arrayProjectionCanonicalExactRate: assertRate,
    sequenceSplitCanonicalExactRate: assertRate,
    indirectCallCanonicalExactRate: assertRate,
    indirectJumpCanonicalExactRate: assertRate,
    indirectCallRefuseDecisionRate: assertRate,
    indirectJumpRefuseDecisionRate: assertRate,
    webpackUnpackCanonicalExactRate: assertRate,
    webpackUnpackRefuseDecisionRate: assertRate,
    browserifyUnpackCanonicalExactRate: assertRate,
    browserifyUnpackRefuseDecisionRate: assertRate,
    es6SyntaxCanonicalExactRate: assertRate,
    es6SyntaxRefuseDecisionRate: assertRate,
    asyncAwaitCanonicalExactRate: assertRate,
    asyncAwaitRefuseDecisionRate: assertRate,
    classCanonicalExactRate: assertRate,
    classRefuseDecisionRate: assertRate,
    typescriptHelpersCanonicalExactRate: assertRate,
    typescriptHelpersRefuseDecisionRate: assertRate,
  },
  evaluate: {
    thresholds: {
      minCases: assertPositiveInteger,
      minSemanticPassRate: assertRate,
      minIdempotencyRate: assertRate,
      minDeterminismRate: assertRate,
      minChangedRate: assertRate,
      minResidueReductionRate: assertRate,
      maxSizeDeltaPercent: assertNonNegativeNumber,
      maxP95TransformMs: assertPositiveInteger,
    },
  },
  confirm: {
    replaySamples: assertNonNegativeInteger,
    requireUpstream: assertUpstreamStages,
  },
  acceptance: {
    allowWaivers: assertBoolean,
    waivers: assertArray,
  },
} satisfies SectionRules<VvConfig>;

function validateSection(
  value: ConfigValue | undefined,
  rules: Rules,
  path = ""
) {
  const location = path ? `config.${path}` : "config";

  if (!isPlainObject(value)) {
    throw new Error(`${location} must be an object`);
  }

  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(rules, key)) {
      throw new Error(`Unknown config key: ${location}.${key}`);
    }
  }

  for (const [key, rule] of Object.entries(rules)) {
    const field = path ? `${path}.${key}` : key;
    const entry = Object.hasOwn(value, key) ? value[key] : undefined;

    if (typeof rule === "function") {
      rule(entry, field);
    } else {
      validateSection(entry, rule, field);
    }
  }
}

function assertTier(value: ConfigValue | undefined, location: string) {
  assertString(value, location);

  if (value !== "proven" && value !== "tested") {
    throw new Error(`${location} must be proven or tested`);
  }
}

function assertArray(value: ConfigValue | undefined, location: string) {
  if (!Array.isArray(value)) {
    throw new Error(`${location} must be an array`);
  }
}

function assertUpstreamStages(
  value: ConfigValue | undefined,
  location: string
) {
  assertStringArray(value, location);

  if (!Array.isArray(value)) {
    return;
  }

  if (value.length === 0) {
    throw new Error(`${location} must not be empty`);
  }

  const seen = new Set<string>();
  let previousIndex = -1;

  for (const stage of value) {
    const name = String(stage);

    if (!STAGE_ORDER.some((entry) => entry === stage)) {
      throw new Error(`${location} contains unknown stage: ${name}`);
    }

    if (seen.has(name)) {
      throw new Error(`${location} contains duplicate stage: ${name}`);
    }

    if (!UPSTREAM_STAGES.some((entry) => entry === stage)) {
      throw new Error(`${location} contains non-upstream stage: ${name}`);
    }

    const index = STAGE_INDEX.get(name) ?? -1;

    if (index <= previousIndex) {
      throw new Error(`${location} must be ordered: ${name}`);
    }

    previousIndex = index;
    seen.add(name);
  }
}

function assertOutputLint(value: ConfigValue | undefined, location: string) {
  if (value === undefined) {
    return;
  }

  validateSection(
    value,
    {
      residueLimit(limit, field) {
        if (limit != null) {
          assertNonNegativeInteger(limit, `config.${field}`);
        }
      },
    } satisfies SectionRules<VvConfig["check"]["outputLint"]>,
    location
  );
}

const UPSTREAM_STAGES = STAGE_ORDER.filter(
  (stage) => stage !== "confirm" && stage !== "accept"
);

const STAGE_INDEX = new Map<string, number>(
  STAGE_ORDER.map((stage, index) => [String(stage), index])
);

const WAIVER_KEYS = new Set(["criterion", "reason", "expires"]);

/**
 * 完整性验收准则不可被 waiver 绕过：证据链 / 绑定、需求追溯与 clean 门禁。
 * 其他门禁（如 detect.clean）仍可按配置豁免。
 */
export function isProtectedCriterion(criterion: string) {
  return (
    criterion === "confirm.integrity" ||
    criterion === "verify.semantic" ||
    criterion.startsWith("evidence.") ||
    criterion.startsWith("requirements.") ||
    criterion.startsWith("clean.")
  );
}

/** 规范化仓库相对路径；绝对路径、空路径与 `..` 逃逸返回 null。 */
export function normalizeRepoRelativePath(value: string) {
  if (value.trim() === "" || value.includes("\0")) {
    return null;
  }

  const slash = value.replaceAll("\\", "/");

  if (
    slash.startsWith("/") ||
    /^[A-Za-z]:\//.test(slash) ||
    slash.split("/").some((part) => part === "..")
  ) {
    return null;
  }

  const normalized = path.posix.normalize(slash);

  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.startsWith("/")
  ) {
    return null;
  }

  return normalized;
}

/** 校验 waiver 到期时间：合法 ISO 8601 日期 / 时间戳边界。 */
export function isValidIsoDateBoundary(value: string) {
  const parts = value.split("T");

  if (parts.length > 2 || !validIsoDate(parts[0] ?? "")) {
    return false;
  }

  if (parts.length === 2 && !validIsoTime(parts[1] ?? "")) {
    return false;
  }

  return Number.isFinite(Date.parse(value));
}

function validIsoDate(value: string) {
  const [yearText, monthText, dayText, ...rest] = value.split("-");

  if (
    rest.length > 0 ||
    typeof yearText !== "string" ||
    typeof monthText !== "string" ||
    typeof dayText !== "string" ||
    yearText.length !== 4 ||
    monthText.length !== 2 ||
    dayText.length !== 2 ||
    !isDigits(yearText) ||
    !isDigits(monthText) ||
    !isDigits(dayText)
  ) {
    return false;
  }

  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const date = new Date(Date.UTC(year, month - 1, day));

  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function validIsoTime(value: string) {
  if (value === "") {
    return false;
  }

  let clock = value;

  if (clock.endsWith("Z")) {
    clock = clock.slice(0, -1);
  } else if (clock.includes("+")) {
    const index = clock.indexOf("+");
    const offset = clock.slice(index);

    if (!validOffset(offset)) {
      return false;
    }

    clock = clock.slice(0, index);
  } else if (clock.includes("-")) {
    const index = clock.lastIndexOf("-");
    const offset = clock.slice(index);

    if (!validOffset(offset)) {
      return false;
    }

    clock = clock.slice(0, index);
  }

  const [base, fraction, ...rest] = clock.split(".");

  if (rest.length > 0) {
    return false;
  }

  if (
    fraction !== undefined &&
    (fraction.length === 0 || fraction.length > 9 || !isDigits(fraction))
  ) {
    return false;
  }

  const [hourText, minuteText, secondText, ...extra] = (base ?? "").split(":");

  if (
    extra.length > 0 ||
    typeof hourText !== "string" ||
    typeof minuteText !== "string" ||
    typeof secondText !== "string" ||
    hourText.length !== 2 ||
    minuteText.length !== 2 ||
    secondText.length !== 2 ||
    !isDigits(hourText) ||
    !isDigits(minuteText) ||
    !isDigits(secondText)
  ) {
    return false;
  }

  return (
    Number(hourText) <= 23 &&
    Number(minuteText) <= 59 &&
    Number(secondText) <= 59
  );
}

function validOffset(offset: string) {
  if (offset.length !== 6 || (offset[0] !== "+" && offset[0] !== "-")) {
    return false;
  }

  if (offset[3] !== ":") {
    return false;
  }

  const hours = offset.slice(1, 3);
  const minutes = offset.slice(4);

  return (
    isDigits(hours) &&
    isDigits(minutes) &&
    Number(hours) <= 23 &&
    Number(minutes) <= 59
  );
}

function isDigits(value: string) {
  return (
    value.length > 0 && [...value].every((char) => char >= "0" && char <= "9")
  );
}

const LANE_RULES = [
  {
    enabled: (config: VvConfig) => config.check.enabled,
    lanes: (config: VvConfig) => config.check.lanes,
    location: "check.lanes",
    label: "check",
  },
  {
    enabled: () => true,
    lanes: (config: VvConfig) => config.test.lanes,
    location: "test.lanes",
    label: "test",
  },
  {
    enabled: (config: VvConfig) => config.validate.enabled,
    lanes: (config: VvConfig) => config.validate.lanes,
    location: "validate.lanes",
    label: "validate",
  },
];

function validateLaneLists(config: VvConfig) {
  for (const rule of LANE_RULES) {
    const lanes = rule.lanes(config);

    if (!lanes.every((lane) => lane.trim() !== "")) {
      throw new Error(`${rule.location} entries must not be empty`);
    }

    if (new Set(lanes).size !== lanes.length) {
      throw new Error(`${rule.location} must not contain duplicates`);
    }

    if (rule.enabled(config) && lanes.length === 0) {
      throw new Error(
        `${rule.location} must not be empty when ${rule.label} is enabled`
      );
    }
  }
}

/** 严格校验类型、范围与未知字段。 */
export function validateConfig(config: VvConfig) {
  validateSection(config, CONFIG_RULES);
  validateLaneLists(config);

  for (const [index, waiver] of config.acceptance.waivers.entries()) {
    validateWaiver(waiver, index);
  }

  return config;
}

function validateWaiver(waiver: WaiverConfig, index: number) {
  if (!waiver || typeof waiver !== "object" || Array.isArray(waiver)) {
    throw new Error(`acceptance.waivers[${index}] must be an object`);
  }

  for (const key of Object.keys(waiver)) {
    if (!WAIVER_KEYS.has(key)) {
      throw new Error(
        `Unknown waiver key: acceptance.waivers[${index}].${key}`
      );
    }
  }

  assertString(waiver.criterion, `acceptance.waivers[${index}].criterion`);
  assertString(waiver.reason, `acceptance.waivers[${index}].reason`);

  if (waiver.criterion.trim() === "") {
    throw new Error(`acceptance.waivers[${index}].criterion must not be empty`);
  }

  if (isProtectedCriterion(waiver.criterion)) {
    throw new Error(
      `acceptance.waivers[${index}].criterion cannot waive protected criterion: ${waiver.criterion}`
    );
  }

  if (waiver.reason.trim() === "") {
    throw new Error(`acceptance.waivers[${index}].reason must not be empty`);
  }

  if (waiver.expires != null) {
    if (typeof waiver.expires !== "string") {
      throw new Error(
        `acceptance.waivers[${index}].expires must be a string or null`
      );
    }

    if (!isValidIsoDateBoundary(waiver.expires)) {
      throw new Error(
        `acceptance.waivers[${index}].expires must be a valid ISO date`
      );
    }
  }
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

function assertSchemaVersion(value: ConfigValue | undefined, location: string) {
  if (value !== 1) {
    throw new Error(`${location} must be 1`);
  }
}

function assertRepoRelativePath(
  value: ConfigValue | undefined,
  location: string
) {
  assertString(value, location);

  if (typeof value === "string" && normalizeRepoRelativePath(value) === null) {
    throw new Error(`${location} must be a contained repo-relative path`);
  }
}

function assertBoolean(value: ConfigValue | undefined, location: string) {
  if (typeof value !== "boolean") {
    throw new Error(`${location} must be a boolean`);
  }
}

function assertString(value: ConfigValue | undefined, location: string) {
  if (typeof value !== "string") {
    throw new Error(`${location} must be a string`);
  }
}

function assertInteger(
  value: ConfigValue | undefined,
  location: string,
  min: number
) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    throw new Error(`${location} must be an integer >= ${min}`);
  }
}

function assertStringArray(value: ConfigValue | undefined, location: string) {
  if (
    !Array.isArray(value) ||
    !value.every((entry) => typeof entry === "string")
  ) {
    throw new Error(`${location} must be an array of strings`);
  }
}

function assertPositiveInteger(
  value: ConfigValue | undefined,
  location: string
) {
  assertInteger(value, location, 1);
}

function assertPositiveSafeInteger(
  value: ConfigValue | undefined,
  location: string
) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${location} must be a positive safe integer`);
  }
}

function assertNonNegativeInteger(
  value: ConfigValue | undefined,
  location: string
) {
  assertInteger(value, location, 0);
}

function assertNonNegativeNumber(
  value: ConfigValue | undefined,
  location: string
) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${location} must be a finite number >= 0`);
  }
}

function assertRate(value: ConfigValue | undefined, location: string) {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > 1
  ) {
    throw new Error(`${location} must be a number between 0 and 1`);
  }
}

function assertSeedMatrix(value: ConfigValue | undefined, location: string) {
  if (!Array.isArray(value)) {
    throw new Error(`${location} must be an array`);
  }

  const seen = new Set<number>();

  for (const [index, entry] of value.entries()) {
    if (
      typeof entry !== "number" ||
      !Number.isFinite(entry) ||
      !Number.isInteger(entry) ||
      entry < 0
    ) {
      throw new Error(`${location}[${index}] must be a non-negative integer`);
    }

    if (seen.has(entry)) {
      throw new Error(`${location} must not contain duplicate seeds`);
    }

    seen.add(entry);
  }
}

// oxlint-disable-next-line landmines/no-explicit-return-types -- type predicate requires an explicit signature
function isPlainObject(value: ConfigValue | undefined): value is ConfigSection {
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
    const entries = Object.entries(value).map(
      ([key, entry]) => [key, deepClone(entry)] as const
    );

    // Object.fromEntries preserves own "__proto__" keys instead of mutating
    // the clone's prototype; validateConfig rejects unknown keys afterwards.
    // SAFETY: cloning a plain dictionary preserves its structural type.
    return Object.fromEntries(entries) as T;
  }

  return value;
}
