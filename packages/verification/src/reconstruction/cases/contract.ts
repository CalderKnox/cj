/**
 * Reconstruction 语料模块契约（P3-C）。
 *
 * 每个能力只新增 `packages/verification/src/reconstruction/cases/<capability>.ts`，导出：
 *
 *   {
 *     id: string,          // 注册表键，也是 case id 前缀
 *     kind: string,        // case.kind / config.kind
 *     resolver: string,    // 期望消费该语料的 resolver（仅元数据）
 *     variants: Array<{ name, verdict, reason, check, code }>,
 *     generate({ seed, index }) -> case,
 *   }
 *
 * 注册表由 `packages/verification/src/reconstruction/cases/index.ts` 用**显式静态 import**
 * 组装；这里不扫描目录，也不使用 `import.meta.glob`，保证 CI 与不同
 * 打包器下的模块枚举顺序完全确定。
 *
 * 校验失败统一抛出 `CaseModuleError`，其 `code` 与 `message` 只依赖输入
 * 本身（模块 id、索引、字段名），因此测试可以精确断言错误信息。
 */

import { sha256, stableStringify } from "../../vv/harness/stable.js";
import type { CoreEnvironment } from "../expression-core.js";

/** 语料变体允许的裁决。 */
export type Verdict = "accept" | "refuse";

/** 生成器参数：`seed` 决定常量，`index` 选择变体。 */
export interface GenerateOptions {
  seed: number;
  index: number;
}

/** provenance 三元组：原始 / 混淆 / 配置的稳定 hash。 */
export interface CaseProvenance {
  originalHash: string;
  obfuscatedHash: string;
  configHash: string;
}

/** 语料期望的 resolver 裁决元数据。 */
export interface ExpectedDecision {
  reason: string | null;
  check: string;
  code: string | null;
}

/** 共享 case 配置；能力模块可附加自己的可序列化细节字段。 */
export interface CaseConfig {
  kind: string;
  tier: string;
  seed: number;
  index: number;
  variant?: string;
  verdict?: Verdict;
  expected: ExpectedDecision;
  resolver?: string;
  subset?: string;
  sourceType?: string;
  obfuscations?: readonly string[];
  value?: unknown;
  word?: string;
  indices?: readonly number[];
  start?: number;
  end?: number;
  key?: string;
  otherKey?: string;
  subkey?: string;
  method?: string;
  args?: string;
  expectedValue?: unknown;
  call?: string;
  jsonText?: string;
  limit?: number;
  addend?: number;
  offset?: number;
  bodyNodes?: number;
  tableEntries?: number;
  entry?: number;
  branches?: number;
  helper?: string;
  modules?: number;
  edges?: number;
  moduleCount?: number;
  hostModule?: string;
}

/** 共享 case 形状。 */
export interface ReconstructionCase {
  id: string;
  kind: string;
  tier?: string;
  variant?: string;
  verdict?: Verdict;
  env?: CoreEnvironment;
  original: string;
  obfuscated: string;
  config: CaseConfig;
  provenance: CaseProvenance;
}

/** 注册表中的展平变体条目。 */
export interface RegistryEntry {
  moduleId: string;
  kind: string;
  name: string;
  verdict: Verdict;
  expected: ExpectedDecision;
}

/** 归一化后的语料变体。 */
export interface ValidatedVariant {
  name: string;
  verdict: Verdict;
  expected: ExpectedDecision;
}

/** 通过校验、已冻结的语料模块。 */
export interface ValidatedCaseModule {
  id: string;
  kind: string;
  resolver: string;
  variants: readonly ValidatedVariant[];
  generate: (options: Partial<GenerateOptions>) => ReconstructionCase;
}

/** 模块声明的原始变体形状。 */
export interface CaseVariant {
  readonly name: string;
  readonly verdict: Verdict;
  readonly reason: string | null;
  readonly check: string;
  readonly code: string | null;
}

/** 拒绝转换时以同一份源码生成输入与预期结果，每次构建独立对象。 */
export function unchangedCases<
  T extends { original: string; obfuscated: string },
>(buildPair: (source: string) => T) {
  return function refusal(
    {
      name,
      reason,
      check,
      code = reason,
    }: { name: string; reason: string; check: string; code?: string },
    source: string
  ) {
    return {
      name,
      verdict: "refuse" as const,
      reason,
      check,
      code,
      build() {
        return buildPair(source);
      },
    };
  };
}

/** 对实际参与验证的两份源码与配置分别取哈希。 */
export function provenanceOf(
  original: string,
  obfuscated: string,
  config: GenerateOptions & { kind: string; tier: string }
) {
  return {
    originalHash: sha256(original),
    obfuscatedHash: sha256(obfuscated),
    configHash: sha256(stableStringify(config)),
  };
}

/** 只保留裁决字段，避免把变体生成器写入配置。 */
export function expectedDecision({ reason, check, code }: ExpectedDecision) {
  return { reason, check, code };
}

/** 从最终配置派生 case 元数据，保证哈希和被测源码一致。 */
export function pairedCase<
  T extends GenerateOptions & {
    kind: string;
    variant: string;
    verdict: Verdict;
    tier: string;
  },
>(
  { original, obfuscated }: { original: string; obfuscated: string },
  config: T,
  idPrefix = config.kind
) {
  const { kind, variant, tier, verdict, seed, index } = config;
  return {
    id: `${idPrefix}-${variant}-${seed}-${index}`,
    kind,
    variant,
    tier,
    verdict,
    env: {},
    original,
    obfuscated,
    config,
    provenance: provenanceOf(original, obfuscated, config),
  };
}

/** Construct a tested statement pair and hash its complete variant configuration. */
export function testedVariantCase<Details extends object>(
  built: { original: string; obfuscated: string; details: Details },
  variant: CaseVariant,
  { seed, index }: GenerateOptions,
  kind: string,
  resolver: string
) {
  return pairedCase(built, {
    ...built.details,
    kind,
    tier: "tested",
    seed,
    index,
    variant: variant.name,
    verdict: variant.verdict,
    expected: expectedDecision(variant),
    resolver,
    obfuscations: [variant.name],
    subset: "cj-core-stmt-tested-v0",
  });
}

/** 模块必须提供的字段。 */
export const CASE_MODULE_FIELDS = Object.freeze([
  "id",
  "kind",
  "resolver",
  "variants",
  "generate",
]);

/** 语料变体允许的裁决。 */
export const CASE_VERDICTS = Object.freeze(["accept", "refuse"]);

const HASH_PATTERN = /^[a-f0-9]{64}$/;

/**
 * 语料模块契约错误。
 *
 * `code` 是稳定的机器可读原因；`message` 对同一输入逐字稳定。
 */
export class CaseModuleError extends Error {
  readonly code: string;

  /**
   * @param code - 稳定的机器可读原因
   * @param message - 逐字稳定的错误信息
   */
  constructor(code: string, message: string) {
    super(message);
    this.name = "CaseModuleError";
    this.code = code;
  }
}

/**
 * 待校验对象的字段视图。所有字段都是 `unknown`，由守卫逐项检查。
 */
export interface CaseFields {
  id?: unknown;
  kind?: unknown;
  resolver?: unknown;
  variants?: unknown;
  generate?: unknown;
  name?: unknown;
  verdict?: unknown;
  reason?: unknown;
  check?: unknown;
  code?: unknown;
  expected?: unknown;
  original?: unknown;
  obfuscated?: unknown;
  config?: unknown;
  provenance?: unknown;
  variant?: unknown;
  originalHash?: unknown;
  obfuscatedHash?: unknown;
  configHash?: unknown;
}

/** 可通过 `hasOwn` / `Record` 读取的字段名。 */
type FieldKey = keyof CaseFields;

/** 校验选项。 */
export interface ProbeOptions {
  probe?: GenerateOptions;
  validateOutput?: boolean;
}

/** 注册校验选项。 */
export interface ValidateOptions extends ProbeOptions {
  existingIds?: Iterable<string>;
}

/** 连续生成选项。 */
export interface GenerateCasesOptions {
  seed?: number;
  count?: number;
}

const fail: (code: string, message: string) => never = (code, message) => {
  throw new CaseModuleError(code, message);
};

function isCaseFields<T>(value: T): value is T & CaseFields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isCaseArray<T>(value: T): value is T & readonly unknown[] {
  return Array.isArray(value);
}

function isVerdict<T>(value: T): value is T & Verdict {
  return value === "accept" || value === "refuse";
}

const requireNonEmptyString: <T>(
  value: T,
  code: string,
  message: string
) => string = (value, code, message) => {
  if (typeof value !== "string" || value.trim().length === 0) {
    fail(code, message);
  }

  return value;
};

function hasOwn(object: CaseFields, key: FieldKey) {
  return Object.hasOwn(object, key);
}

const MISSING = Symbol("case-module-missing-field");

/**
 * 读取变体字段。已注册模块的变体把三者收拢在 `expected` 下，因此这里
 * 同时接受原始形态与规范化形态，使 `validateCaseModule` 可重复调用。
 *
 * 缺失字段返回 `MISSING` 哨兵而不是 `undefined` / `null`，避免把“没写”
 * 与合法的 `reason: null` / `code: null` 混为一谈。
 */
function variantField(variant: CaseFields, key: "reason" | "check" | "code") {
  if (hasOwn(variant, key)) {
    return variant[key];
  }

  if (isCaseFields(variant.expected) && hasOwn(variant.expected, key)) {
    return variant.expected[key];
  }

  return MISSING;
}

function validateVariant<T>(
  variant: T,
  index: number,
  moduleId: string,
  names: Set<string>
) {
  if (!isCaseFields(variant)) {
    fail(
      "case-module-variant-invalid",
      `case module "${moduleId}" variant at index ${index} must be an object`
    );
  }

  const name = requireNonEmptyString(
    variant.name,
    "case-module-variant-name",
    `case module "${moduleId}" variant at index ${index} name must be a non-empty string`
  );

  if (names.has(name)) {
    fail(
      "case-module-variant-name-duplicate",
      `duplicate variant name in case module "${moduleId}": ${name}`
    );
  }

  names.add(name);

  if (!isVerdict(variant.verdict)) {
    fail(
      "case-module-variant-verdict",
      `case module "${moduleId}" variant "${name}" verdict must be "accept" or "refuse"`
    );
  }

  const reason = variantField(variant, "reason");
  const check = requireNonEmptyString(
    variantField(variant, "check"),
    "case-module-variant-check",
    `case module "${moduleId}" variant "${name}" check must be a non-empty string`
  );
  const code = variantField(variant, "code");

  if (reason !== null && (typeof reason !== "string" || reason.length === 0)) {
    fail(
      "case-module-variant-reason",
      `case module "${moduleId}" variant "${name}" reason must be null or a non-empty string`
    );
  }

  if (code !== null && (typeof code !== "string" || code.length === 0)) {
    fail(
      "case-module-variant-code",
      `case module "${moduleId}" variant "${name}" code must be null or a non-empty string`
    );
  }

  return Object.freeze({
    name,
    verdict: variant.verdict,
    expected: Object.freeze({ reason, check, code }),
  });
}

function validateProvenanceHash(
  provenance: CaseFields,
  key: "originalHash" | "obfuscatedHash" | "configHash",
  where: string
) {
  const value = provenance[key];

  if (typeof value !== "string" || !HASH_PATTERN.test(value)) {
    fail(
      "case-module-case-provenance-hash",
      `${where} provenance.${key} must be a 64-character lowercase hex digest`
    );
  }
}

/**
 * 校验 `generate()` 的返回值是否满足共享 case 形状。
 *
 * 共享形状是 `hashCorpus` 与 benchmark 的最小接口：
 * `{ id, kind, original, obfuscated, config, provenance }`。可选的
 * `variant` / `verdict` 若出现也会做一致性检查。
 */
export function validateCaseOutput<T>(
  testCase: T,
  module: ValidatedCaseModule,
  probe: Partial<GenerateOptions> = {}
) {
  const where = `case module "${module.id}" generate(${probe.seed ?? 1}, ${probe.index ?? 0})`;

  if (!isCaseFields(testCase)) {
    fail("case-module-case-invalid", `${where} must return an object`);
  }

  requireNonEmptyString(
    testCase.id,
    "case-module-case-id",
    `${where} id must be a non-empty string`
  );

  if (testCase.kind !== module.kind) {
    fail("case-module-case-kind", `${where} kind must be "${module.kind}"`);
  }

  const original = requireNonEmptyString(
    testCase.original,
    "case-module-case-original",
    `${where} original must be a non-empty string`
  );
  const obfuscated = requireNonEmptyString(
    testCase.obfuscated,
    "case-module-case-obfuscated",
    `${where} obfuscated must be a non-empty string`
  );

  if (!isCaseFields(testCase.config)) {
    fail("case-module-case-config", `${where} config must be an object`);
  }

  if (testCase.config.kind !== module.kind) {
    fail(
      "case-module-case-config-kind",
      `${where} config.kind must be "${module.kind}"`
    );
  }

  const provenance = testCase.provenance;

  if (!isCaseFields(provenance)) {
    fail(
      "case-module-case-provenance",
      `${where} provenance must be an object`
    );
  }

  validateProvenanceHash(provenance, "originalHash", where);
  validateProvenanceHash(provenance, "obfuscatedHash", where);
  validateProvenanceHash(provenance, "configHash", where);

  if (provenance.originalHash !== sha256(original)) {
    fail(
      "case-module-case-provenance-mismatch",
      `${where} provenance.originalHash does not match original source`
    );
  }

  if (provenance.obfuscatedHash !== sha256(obfuscated)) {
    fail(
      "case-module-case-provenance-mismatch",
      `${where} provenance.obfuscatedHash does not match obfuscated source`
    );
  }

  if (provenance.configHash !== sha256(stableStringify(testCase.config))) {
    fail(
      "case-module-case-provenance-mismatch",
      `${where} provenance.configHash does not match config`
    );
  }

  if (testCase.variant !== undefined) {
    const variant = module.variants.find(
      (entry) => entry.name === testCase.variant
    );

    if (typeof testCase.variant !== "string" || !variant) {
      fail(
        "case-module-case-variant",
        `${where} variant must name one of the module variants`
      );
    }

    if (
      testCase.verdict !== undefined &&
      testCase.verdict !== variant.verdict
    ) {
      fail(
        "case-module-case-verdict-mismatch",
        `${where} verdict must match variant "${variant.name}"`
      );
    }
  }

  if (testCase.verdict !== undefined && !isVerdict(testCase.verdict)) {
    fail(
      "case-module-case-verdict",
      `${where} verdict must be "accept" or "refuse"`
    );
  }

  return testCase;
}

/**
 * 校验并规范化一个语料模块。
 *
 * 校验项：必需字段、`id` 唯一（相对 `options.existingIds`）、`variants`
 * 非空且变体名唯一、`generate` 为函数、以及一次探针生成的 case 形状。
 * 返回的模块及其变体均已冻结。
 */
export function validateCaseModule<T>(
  module: T,
  options: ValidateOptions = {}
) {
  if (!isCaseFields(module)) {
    fail("case-module-invalid", "case module must be an object");
  }

  const id = requireNonEmptyString(
    module.id,
    "case-module-id",
    "case module id must be a non-empty string"
  );
  const existingIds = new Set(options.existingIds ?? []);

  if (existingIds.has(id)) {
    fail("case-module-id-duplicate", `duplicate case module id: ${id}`);
  }

  const kind = requireNonEmptyString(
    module.kind,
    "case-module-kind",
    `case module "${id}" kind must be a non-empty string`
  );
  const resolver = requireNonEmptyString(
    module.resolver,
    "case-module-resolver",
    `case module "${id}" resolver must be a non-empty string`
  );

  if (!isCaseArray(module.variants) || module.variants.length === 0) {
    fail(
      "case-module-variants",
      `case module "${id}" variants must be a non-empty array`
    );
  }

  const names = new Set<string>();
  const variants = module.variants.map((variant, index) =>
    validateVariant(variant, index, id, names)
  );

  if (typeof module.generate !== "function") {
    fail(
      "case-module-generate",
      `case module "${id}" generate must be a function`
    );
  }

  // SAFETY: the `typeof` guard above establishes `module.generate` is callable;
  // every registered generator accepts `{ seed, index }` (the harness always
  // supplies both) and returns the shared case shape after validation.
  const generate = module.generate as ValidatedCaseModule["generate"];

  const validated = Object.freeze({
    ...module,
    id,
    kind,
    resolver,
    variants: Object.freeze(variants),
    generate,
  });

  if (options.validateOutput !== false) {
    const requested = options.probe ?? { seed: 1, index: 0 };
    const probe = {
      seed: validateSeed(requested.seed ?? 1),
      index: validateIndex(requested.index ?? 0),
    };
    let testCase: unknown;

    try {
      testCase = validated.generate(probe);
    } catch (error) {
      fail(
        "case-module-generate-threw",
        `case module "${id}" generate() threw: ${messageOf(error)}`
      );
    }

    validateCaseOutput(testCase, validated, probe);
  }

  return validated;
}

/**
 * 按输入顺序校验并冻结一组模块；重复 id 在第二次出现时拒绝。
 */
export function registerCaseModules<T>(modules: T, options: ProbeOptions = {}) {
  if (!isCaseArray(modules)) {
    fail("case-registry-invalid", "case module registry must be an array");
  }

  const registered: ValidatedCaseModule[] = [];
  const existingIds = new Set<string>();

  for (const candidate of modules) {
    const module = validateCaseModule(candidate, {
      ...options,
      existingIds,
    });

    existingIds.add(module.id);
    registered.push(module);
  }

  return Object.freeze(registered);
}

/**
 * 从模块数组构建注册表。`packages/verification/src/reconstruction/cases/index.ts` 用它导出
 * 全局注册表；harness 测试也用它注册合成的合法模块，从而共享同一条
 * 校验与生成路径。
 */
export function createCaseRegistry<T>(modules: T, options: ProbeOptions = {}) {
  const registeredModules = registerCaseModules(modules, options);
  const moduleById = new Map(
    registeredModules.map((module) => [module.id, module] as const)
  );
  const cases = Object.freeze(
    registeredModules.flatMap((module) =>
      module.variants.map((variant) =>
        Object.freeze({
          moduleId: module.id,
          kind: module.kind,
          name: variant.name,
          verdict: variant.verdict,
          expected: variant.expected,
        })
      )
    )
  );

  function caseModule(id: string) {
    const module = moduleById.get(id);

    if (!module) {
      throw new CaseModuleError(
        "case-module-unknown",
        `unknown reconstruction case module: ${String(id)}`
      );
    }

    return module;
  }

  function generateCase(id: string, options: Partial<GenerateOptions> = {}) {
    const module = caseModule(id);
    const seed = validateSeed(options.seed ?? 1);
    const index = validateIndex(options.index ?? 0);
    const testCase = module.generate({ seed, index });

    return validateCaseOutput(testCase, module, { seed, index });
  }

  function generateCases(id: string, options: GenerateCasesOptions = {}) {
    const module = caseModule(id);
    const seed = validateSeed(options.seed ?? 1);
    const count = options.count ?? module.variants.length;

    if (!Number.isInteger(count) || count < 0) {
      throw new CaseModuleError(
        "case-registry-count",
        "case generation count must be a non-negative integer"
      );
    }

    const generated: ReconstructionCase[] = [];

    for (let index = 0; index < count; index++) {
      const testCase = module.generate({ seed, index });

      validateCaseOutput(testCase, module, { seed, index });
      generated.push(testCase);
    }

    return generated;
  }

  return Object.freeze({
    modules: registeredModules,
    cases,
    count: cases.length,
    caseModule,
    generateCase,
    generateCases,
  });
}

function validateSeed(seed: number) {
  if (!Number.isInteger(seed)) {
    throw new CaseModuleError(
      "case-registry-seed",
      "case generation seed must be an integer"
    );
  }

  return seed;
}

function validateIndex(index: number) {
  if (!Number.isInteger(index) || index < 0) {
    throw new CaseModuleError(
      "case-registry-index",
      "case generation index must be a non-negative integer"
    );
  }

  return index;
}

/**
 * 按索引取变体；空变体表是不可达的内部错误。
 */
export function variantAt<T>(variants: readonly T[], index: number) {
  const variant = variants[index % variants.length];

  if (variant === undefined) {
    throw new Error("empty variant list");
  }

  return variant;
}

function messageOf<T>(error: T) {
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = error.message;

    if (message !== undefined && message !== null) {
      return String(message);
    }
  }

  return String(error);
}
