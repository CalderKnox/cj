import { sha256, stableStringify } from "../../vv/harness/stable.js";
import {
  generateIndirectCallCase,
  generateIndirectJumpCase,
  INDIRECT_CALL_VARIANTS,
  INDIRECT_JUMP_VARIANTS,
  requireCaseCoordinates,
  requireCaseSeed,
} from "../generator.js";
import { ASYNC_AWAIT_CASE_MODULE } from "./async.js";
import { browserifyCaseModule } from "./browserify.js";
import classCaseModule from "./class.js";
import { createCaseRegistry } from "./contract.js";
import type {
  GenerateCasesOptions,
  GenerateOptions,
  ReconstructionCase,
} from "./contract.js";
import es6SyntaxCaseModule from "./es6.js";
import { typescriptHelpersCaseModule } from "./typescript.js";
import webpackCaseModule from "./webpack.js";

export {
  CASE_MODULE_FIELDS,
  CASE_VERDICTS,
  CaseModuleError,
  createCaseRegistry,
  registerCaseModules,
  validateCaseModule,
  validateCaseOutput,
} from "./contract.js";

/**
 * Reconstruction 语料模块注册表。
 *
 * 约定（P3-C）：后续能力**新增** `packages/verification/src/reconstruction/cases/<capability>.ts`，
 * 该模块导出：
 *
 *   {
 *     id: string,          // 注册表键，也是 case id 前缀
 *     kind: string,        // case.kind / config.kind
 *     resolver: string,    // 期望消费该语料的 resolver（仅元数据）
 *     variants: Array<{ name, verdict, reason, check, code }>,
 *     generate({ seed, index }) -> case,
 *   }
 *
 * 然后只在本文件的 `CASE_MODULES` 显式 import + 追加一项即可；不需要修改
 * `generator.js`。这里刻意使用静态 import 而不是 `import.meta.glob` /
 * 目录扫描：CI 与不同打包器下的模块枚举顺序必须完全确定。
 *
 * 每个模块在注册时都经过 `validateCaseModule`：字段、id 唯一性、变体名
 * 唯一性、`generate` 类型以及一次探针 case 形状都会被校验。错误由
 * `CaseModuleError` 抛出，`code` / `message` 对同一输入稳定。
 *
 * `CASES` 是展平后的变体清单，供测试枚举 accept / refuse 覆盖，不包含
 * generator 闭包，因此可以直接参与 stable hashing。
 */
const REGISTRY = createCaseRegistry([
  {
    id: "indirect-call",
    kind: "indirect-call",
    resolver: "resolveIndirectCallee",
    variants: INDIRECT_CALL_VARIANTS,
    generate: generateIndirectCallCase,
  },
  {
    id: "indirect-jump",
    kind: "indirect-jump",
    resolver: "resolveIndirectJump",
    variants: INDIRECT_JUMP_VARIANTS,
    generate: generateIndirectJumpCase,
  },
  webpackCaseModule,
  browserifyCaseModule,
  es6SyntaxCaseModule,
  ASYNC_AWAIT_CASE_MODULE,
  classCaseModule,
  typescriptHelpersCaseModule,
]);

/** 已注册模块，顺序即 `createCaseRegistry` 的输入顺序。 */
export const CASE_MODULES = REGISTRY.modules;

/** 展平后的变体清单；`moduleId` + `name` 唯一。 */
export const CASES = REGISTRY.cases;

/** 已注册变体总数（不是 case 生成数量上限）。 */
export const CASE_COUNT = REGISTRY.count;

/** 按注册表键取模块；未知键直接抛错，避免静默跳过。 */
export function caseModule(id: string) {
  return REGISTRY.caseModule(id);
}

/** 生成单个已注册 case（index 决定变体，seed 决定常量）。 */
export function generateRegisteredCase(
  id: string,
  options: Partial<GenerateOptions> = {}
) {
  requireCaseCoordinates({
    seed: options.seed ?? 1,
    index: options.index ?? 0,
  });

  return REGISTRY.generateCase(id, options);
}

/** 生成某个模块的连续 case（默认覆盖全部变体）。 */
export function generateModuleCases(
  id: string,
  options: GenerateCasesOptions = {}
) {
  requireCaseSeed(options.seed ?? 1);

  if (
    options.count !== undefined &&
    (!Number.isSafeInteger(options.count) || options.count < 0)
  ) {
    throw new TypeError(
      "generateModuleCases() count must be a non-negative safe integer"
    );
  }

  return REGISTRY.generateCases(id, options);
}

/**
 * 与 `generateCorpus` 同口径的语料 hash：只绑定 id 与三个 provenance hash。
 * 同一 seed / 模块顺序必须得到同一 hash。
 */
export function hashCorpus(cases: readonly ReconstructionCase[]) {
  return sha256(
    stableStringify(
      cases.map((entry) => ({
        id: entry.id,
        originalHash: entry.provenance.originalHash,
        obfuscatedHash: entry.provenance.obfuscatedHash,
        configHash: entry.provenance.configHash,
      }))
    )
  );
}

/** 生成跨模块语料快照，返回 `{ cases, corpusHash, seed }`。 */
export function generateCaseCorpus(
  options: {
    seed?: number;
    modules?: readonly string[];
    count?: number;
  } = {}
) {
  const seed = requireCaseSeed(options.seed ?? 1);

  if (
    options.count !== undefined &&
    (!Number.isSafeInteger(options.count) || options.count < 0)
  ) {
    throw new TypeError(
      "generateCaseCorpus() count must be a non-negative safe integer"
    );
  }

  const ids = options.modules ?? CASE_MODULES.map((module) => module.id);
  const cases = ids.flatMap((id) =>
    generateModuleCases(id, { seed, count: options.count })
  );

  return {
    cases,
    corpusHash: hashCorpus(cases),
    seed,
    modules: [...ids],
    count: cases.length,
  };
}
