import { describe, expect, it } from "vitest";

import { sha256, stableStringify } from "../vv/harness/stable.js";
import {
  CASE_MODULE_FIELDS,
  CaseModuleError,
  createCaseRegistry,
  registerCaseModules,
  validateCaseModule,
} from "./cases/contract.js";
import {
  CASE_COUNT,
  CASE_MODULES,
  generateCaseCorpus,
  generateModuleCases,
  hashCorpus,
} from "./cases/index.js";

/**
 * P3-C harness：验证“只新增 case 模块、不改 `generator.js`”的注册约定。
 *
 * 合成模块刻意不依赖任何 Phase 3 能力；它只实现共享 case 形状与确定性
 * 生成，因此注册、校验与 hash 路径都可以在能力落地前独立验收。
 */
interface SyntheticVariant {
  name: string;
  verdict: "accept" | "refuse";
  reason: string | null;
  check: string;
  code: string | null;
}

interface SyntheticModule {
  id: unknown;
  kind: unknown;
  resolver: string;
  variants: readonly SyntheticVariant[];
  generate: unknown;
}

interface SyntheticOverrides {
  id?: unknown;
  kind?: unknown;
  variants?: readonly SyntheticVariant[];
  generate?: unknown;
}

const SYNTHETIC_VARIANTS: readonly SyntheticVariant[] = Object.freeze([
  {
    name: "accept-shape",
    verdict: "accept",
    reason: null,
    check: "read-only-table",
    code: null,
  },
  {
    name: "refuse-shape",
    verdict: "refuse",
    reason: "mutable-binding",
    check: "immutable-binding",
    code: "table-reassigned",
  },
]);

function syntheticModule(overrides: SyntheticOverrides = {}) {
  const variants = overrides.variants ?? SYNTHETIC_VARIANTS;
  const generate =
    overrides.generate ??
    (({ seed, index }: { seed: number; index: number }) => {
      const variant = variants[index % variants.length];

      if (!variant) {
        throw new Error("empty synthetic variants");
      }
      const original = `console.log(${seed});`;
      const obfuscated = `console.log(${seed} + ${index});`;
      const config = {
        kind: "synthetic",
        seed,
        index,
        variant: variant.name,
        verdict: variant.verdict,
      };

      return {
        id: `synthetic-${variant.name}-${seed}-${index}`,
        kind: "synthetic",
        variant: variant.name,
        verdict: variant.verdict,
        env: {},
        original,
        obfuscated,
        config,
        provenance: {
          originalHash: sha256(original),
          obfuscatedHash: sha256(obfuscated),
          configHash: sha256(stableStringify(config)),
        },
      };
    });

  const module: SyntheticModule = {
    id: "synthetic",
    kind: "synthetic",
    resolver: "resolveSynthetic",
    variants,
    generate,
    ...overrides,
  };

  return module;
}

function expectCaseModuleError(run: () => void, code: string, message: string) {
  let caught: unknown;

  try {
    run();
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(CaseModuleError);

  if (!(caught instanceof CaseModuleError)) {
    throw new Error("expected a CaseModuleError");
  }

  expect(caught.code).toBe(code);
  expect(caught.message).toBe(message);
}

describe("reconstruction case module contract", () => {
  it("publishes the stable required field list", () => {
    expect(CASE_MODULE_FIELDS).toEqual([
      "id",
      "kind",
      "resolver",
      "variants",
      "generate",
    ]);
  });

  it("registers a synthetic module and generates deterministically", () => {
    const first = createCaseRegistry([syntheticModule()]);
    const second = createCaseRegistry([syntheticModule()]);

    expect(first.modules.map((module) => module.id)).toEqual(["synthetic"]);
    expect(first.count).toBe(SYNTHETIC_VARIANTS.length);
    expect(
      first.cases.map((entry) => [entry.moduleId, entry.name, entry.verdict])
    ).toEqual([
      ["synthetic", "accept-shape", "accept"],
      ["synthetic", "refuse-shape", "refuse"],
    ]);

    const firstRun = first.generateCases("synthetic", { seed: 7 });
    const secondRun = second.generateCases("synthetic", { seed: 7 });
    const differentSeed = first.generateCases("synthetic", { seed: 8 });

    expect(firstRun).toEqual(secondRun);
    expect(firstRun.map((testCase) => testCase.id)).toEqual([
      "synthetic-accept-shape-7-0",
      "synthetic-refuse-shape-7-1",
    ]);
    expect(first.generateCase("synthetic", { seed: 7, index: 1 })).toEqual(
      firstRun[1]
    );
    expect(hashCorpus(firstRun)).toBe(hashCorpus(secondRun));
    expect(hashCorpus(firstRun)).not.toBe(hashCorpus(differentSeed));
  });

  it("keeps the indirect modules on the validated registry path", () => {
    expect(CASE_MODULES.map((module) => module.id)).toEqual([
      "indirect-call",
      "indirect-jump",
      "webpack",
      "browserify",
      "es6-syntax",
      "async-await",
      "class",
      "typescript-helpers",
    ]);
    expect(CASE_COUNT).toBe(
      CASE_MODULES.reduce((total, module) => total + module.variants.length, 0)
    );

    const callCases = generateModuleCases("indirect-call", { seed: 7 });
    const jumpCases = generateModuleCases("indirect-jump", { seed: 7 });

    expect(callCases).toHaveLength(19);
    expect(jumpCases).toHaveLength(16);

    const corpus = generateCaseCorpus({
      seed: 7,
      modules: ["indirect-call", "indirect-jump"],
    });

    expect(corpus.count).toBe(35);
    expect(corpus.corpusHash).toBe(
      "80b55dda70d0a27d032004ac945abb8d5c9f2efa7ff28a501609f2a837f5922a"
    );
    expect(hashCorpus([...callCases, ...jumpCases])).toBe(corpus.corpusHash);
  });

  it("re-validates already registered modules without changing them", () => {
    const registered = registerCaseModules([syntheticModule()])[0];

    if (!registered) {
      throw new Error("expected one registered module");
    }

    const revalidated = validateCaseModule(registered);

    expect(revalidated.id).toBe(registered.id);
    expect(revalidated.variants).toEqual(registered.variants);
  });

  it("rejects a missing id with a stable error", () => {
    expectCaseModuleError(
      () => validateCaseModule(syntheticModule({ id: undefined })),
      "case-module-id",
      "case module id must be a non-empty string"
    );
  });

  it("rejects a missing kind with a stable error", () => {
    expectCaseModuleError(
      () => validateCaseModule(syntheticModule({ kind: undefined })),
      "case-module-kind",
      'case module "synthetic" kind must be a non-empty string'
    );
  });

  it("rejects an empty variant list with a stable error", () => {
    expectCaseModuleError(
      () => validateCaseModule(syntheticModule({ variants: [] })),
      "case-module-variants",
      'case module "synthetic" variants must be a non-empty array'
    );
  });

  it("rejects duplicate variant names with a stable error", () => {
    const variant = SYNTHETIC_VARIANTS[0];

    if (!variant) {
      throw new Error("expected a synthetic variant");
    }

    expectCaseModuleError(
      () =>
        validateCaseModule(syntheticModule({ variants: [variant, variant] })),
      "case-module-variant-name-duplicate",
      'duplicate variant name in case module "synthetic": accept-shape'
    );
  });

  it("rejects a non-function generate with a stable error", () => {
    expectCaseModuleError(
      () => validateCaseModule(syntheticModule({ generate: "not-a-function" })),
      "case-module-generate",
      'case module "synthetic" generate must be a function'
    );
  });

  it("rejects a duplicate module id with a stable error", () => {
    expectCaseModuleError(
      () => registerCaseModules([syntheticModule(), syntheticModule()]),
      "case-module-id-duplicate",
      "duplicate case module id: synthetic"
    );
  });

  it("rejects a generate result outside the shared case shape", () => {
    expectCaseModuleError(
      () =>
        validateCaseModule(
          syntheticModule({ generate: () => ({ id: "broken" }) })
        ),
      "case-module-case-kind",
      'case module "synthetic" generate(1, 0) kind must be "synthetic"'
    );
  });

  it("rejects a throwing generate with a stable error", () => {
    expectCaseModuleError(
      () =>
        validateCaseModule(
          syntheticModule({
            generate() {
              throw new Error("boom");
            },
          })
        ),
      "case-module-generate-threw",
      'case module "synthetic" generate() threw: boom'
    );
  });
});
