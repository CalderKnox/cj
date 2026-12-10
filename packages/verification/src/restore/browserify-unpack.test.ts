import { parse } from "@babel/parser";
import type { ParserOptions } from "@babel/parser";
import traverse from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import { generate } from "@cj/core/utils/babel.js";
import { verifyEquivalence } from "@cj/engine/equivalence.js";
import { buildContract, checkContract } from "@cj/restore/model/contract.js";
import { summarizeDecisions } from "@cj/restore/model/decision.js";
import { createStats } from "@cj/restore/model/stats.js";
import {
  analyzeBrowserifyBundle,
  BROWSERIFY_LIMITS,
  BROWSERIFY_PASS,
  runBrowserifyUnpack,
} from "@cj/restore/transformer/bundler/browserify.js";
import type { BrowserifyUnpackResult } from "@cj/restore/transformer/bundler/browserify/decisions.js";
import { describe, expect, it } from "vitest";

import {
  browserifyCaseModule,
  BROWSERIFY_VARIANTS,
  generateBrowserifyCase,
} from "../reconstruction/cases/browserify.js";
import { validateCaseModule } from "../reconstruction/cases/contract.js";

type SourceType = "script" | "module" | "unambiguous";
type BrowserifyVariant = (typeof BROWSERIFY_VARIANTS)[number];

function firstOf<T>(items: readonly T[]) {
  const [first] = items;

  if (first === undefined) {
    throw new Error("expected at least one item");
  }

  return first;
}

function nthOf<T>(items: readonly T[], index: number) {
  const value = items[index];

  if (value === undefined) {
    throw new Error(`expected item at index ${index}`);
  }

  return value;
}

const PARSER_OPTIONS: ParserOptions = {
  sourceType: "script",
  allowReturnOutsideFunction: true,
};

interface ProgramPathHolder {
  path: NodePath<t.Program> | null;
}

function parseProgram(code: string, sourceType: SourceType = "script") {
  const ast = parse(code, { ...PARSER_OPTIONS, sourceType });
  const holder: ProgramPathHolder = { path: null };

  traverse(ast, {
    Program(path) {
      holder.path = path;
      path.stop();
    },
  });

  const programPath = holder.path;

  if (!programPath) {
    throw new Error("expected a Program path");
  }

  return { ast, programPath };
}

function runPass(code: string, sourceType: SourceType = "script") {
  const { ast, programPath } = parseProgram(code, sourceType);
  const stats = createStats();
  const result: BrowserifyUnpackResult = runBrowserifyUnpack(
    programPath,
    stats
  );

  return {
    ast,
    programPath,
    stats,
    result,
    code: generate(ast),
  };
}

function baselineCode(code: string, sourceType: SourceType = "script") {
  return generate(parseProgram(code, sourceType).ast);
}

function variantIndex(variant: BrowserifyVariant) {
  return BROWSERIFY_VARIANTS.indexOf(variant);
}

function variantNamed(name: string) {
  const variant = BROWSERIFY_VARIANTS.find((entry) => entry.name === name);

  if (!variant) {
    throw new Error(`unknown Browserify variant: ${name}`);
  }

  return variant;
}

/** 读取 refuse-budget 夹具声明的模块数量。 */
function moduleCountOf(config: { moduleCount?: number }) {
  const { moduleCount } = config;

  if (moduleCount === undefined) {
    throw new Error("expected the fixture to declare a module count");
  }

  return moduleCount;
}

function caseFor(variant: BrowserifyVariant, seed = 7) {
  return generateBrowserifyCase({ seed, index: variantIndex(variant) });
}

const ACCEPT_VARIANTS = BROWSERIFY_VARIANTS.filter(
  (variant) => variant.verdict === "accept"
);
const REFUSE_VARIANTS = BROWSERIFY_VARIANTS.filter(
  (variant) => variant.verdict === "refuse"
);

describe("browserify unpack · candidate detection", () => {
  it("does not touch a program without a Browserify envelope", () => {
    const code = "console.log(1);";
    const { ast, stats, result } = runPass(code);

    expect(result.candidate).toBe(false);
    expect(result.ok).toBe(false);
    expect(stats.decisions.entries).toHaveLength(0);
    expect(generate(ast)).toBe(baselineCode(code));
  });

  it("does not treat a plain top-level IIFE as a Browserify bundle", () => {
    const code = "(function (value) { return value + 1; })(2);";
    const { stats, result } = runPass(code);

    expect(result.candidate).toBe(false);
    expect(stats.decisions.entries).toHaveLength(0);
  });

  it("analyzes without mutating or recording decisions", () => {
    const testCase = caseFor(firstOf(ACCEPT_VARIANTS));
    const { ast, programPath } = parseProgram(testCase.obfuscated);
    const before = generate(ast);
    const analysis = analyzeBrowserifyBundle(programPath);

    expect(analysis.candidate).toBe(true);
    expect(analysis.ok).toBe(true);
    expect(analysis.internalBindings.length).toBeGreaterThan(0);
    expect(generate(ast)).toBe(before);
  });
});

describe("browserify unpack · accept", () => {
  it("unpacks the minimal bundle into a script", () => {
    const testCase = caseFor(firstOf(ACCEPT_VARIANTS));
    const { ast, stats, result } = runPass(testCase.obfuscated);

    expect(result.candidate).toBe(true);
    expect(result.ok).toBe(true);
    expect(result.changed).toBe(true);
    expect(result.entry).toBe("./answer");
    expect(result.modules.map((module) => module.id)).toEqual(["./answer"]);
    expect(result.edges).toEqual([]);
    expect(result.internalBindings).toHaveLength(4);

    const output = generate(ast);
    const parsed = parse(output, { ...PARSER_OPTIONS });
    const body = parsed.program.body;

    expect(parsed.program.sourceType).toBe("script");
    expect(
      body.some(
        (node) =>
          node.type === "ImportDeclaration" || node.type.startsWith("Export")
      )
    ).toBe(false);
    expect(body.some((node) => node.type === "FunctionDeclaration")).toBe(
      false
    );
    expect(
      body.every(
        (node) => node.type !== "VariableDeclaration" || node.kind === "const"
      )
    ).toBe(true);
    expect(body.at(-1)?.type).toBe("ExpressionStatement");

    const entries = stats.decisions.entries.filter(
      (entry) => entry.pass === BROWSERIFY_PASS
    );

    expect(entries).toHaveLength(1 + result.modules.length);
    expect(entries[0]).toMatchObject({
      pass: BROWSERIFY_PASS,
      kind: "unpack-bundle",
      verdict: "accept",
      check: "static-module-graph",
      code: null,
    });
    expect(
      entries.slice(1).every((entry) => entry.kind === "expose-module")
    ).toBe(true);
    expect(summarizeDecisions(stats.decisions)).toMatchObject({
      accept: 1 + result.modules.length,
      reject: 0,
      conflicts: 0,
    });
  });

  it("records static require edges", () => {
    const testCase = caseFor(nthOf(ACCEPT_VARIANTS, 1));
    const { result } = runPass(testCase.obfuscated);

    expect(result.ok).toBe(true);
    expect(result.modules.map((module) => module.id).sort()).toEqual([
      "./a",
      "./b",
    ]);
    expect(result.edges).toEqual([
      expect.objectContaining({ from: "./b", to: "./a" }),
    ]);
    expect(result.entry).toBe("./b");
  });

  it("passes the P3-A internalBindings contract", () => {
    const testCase = caseFor(firstOf(ACCEPT_VARIANTS));
    const { ast, result } = runPass(testCase.obfuscated);
    const inputAst = parseProgram(testCase.obfuscated).ast;
    const inputContract = buildContract(inputAst, {
      internalBindings: result.internalBindings,
    });
    const check = checkContract(inputContract, ast, null, {
      internalBindings: result.internalBindings,
    });

    expect(check.ok).toBe(true);
    expect(check.checks.internalBindings).toBe("pass");

    const outputContract = buildContract(ast);

    expect([...outputContract.programBindings].sort()).toEqual(
      [...result.internalBindings].sort()
    );
  });

  it("is equivalent in the closed runtime", async () => {
    const testCase = caseFor(firstOf(ACCEPT_VARIANTS));
    const { ast } = runPass(testCase.obfuscated);
    const output = generate(ast);
    const equivalence = await verifyEquivalence(testCase.obfuscated, output, {
      replays: 2,
    });

    expect(equivalence.status).toBe("equivalent");
    expect(equivalence.runtimeAccepted).toBe(true);
    expect(equivalence.configMatch).toBe(true);
    expect(equivalence.original.truncated).toBe(false);
    expect(equivalence.restored.truncated).toBe(false);
  }, 30_000);

  it("keeps lazy require order across a module edge", async () => {
    const testCase = caseFor(nthOf(ACCEPT_VARIANTS, 1));
    const { ast } = runPass(testCase.obfuscated);
    const output = generate(ast);
    const equivalence = await verifyEquivalence(testCase.obfuscated, output, {
      replays: 2,
    });

    expect(equivalence.status).toBe("equivalent");
  }, 30_000);

  it("is deterministic across runs and seeds", () => {
    const testCase = caseFor(nthOf(ACCEPT_VARIANTS, 1), 11);
    const first = runPass(testCase.obfuscated);
    const second = runPass(testCase.obfuscated);

    expect(first.code).toBe(second.code);
    expect(first.result.internalBindings).toEqual(
      second.result.internalBindings
    );
    expect(first.stats.decisions.entries).toEqual(
      second.stats.decisions.entries
    );

    const again = runPass(caseFor(nthOf(ACCEPT_VARIANTS, 1), 11).obfuscated);

    expect(again.code).toBe(first.code);
  });
});

describe("browserify unpack · refuse (fail-closed)", () => {
  for (const variant of REFUSE_VARIANTS) {
    it(`refuses ${variant.name} with ${variant.check}/${variant.code}`, () => {
      const testCase = caseFor(variant);
      const sourceType = variant.code === "esm-source" ? "module" : "script";
      const { ast, stats, result, code } = runPass(
        testCase.obfuscated,
        sourceType
      );

      expect(result.candidate).toBe(true);
      expect(result.ok).toBe(false);
      expect(result.check).toBe(variant.check);
      expect(result.code).toBe(variant.code);

      const rejects = stats.decisions.entries.filter(
        (entry) => entry.verdict === "reject"
      );

      expect(rejects).toHaveLength(1);
      expect(rejects[0]).toMatchObject({
        pass: BROWSERIFY_PASS,
        kind: "unpack-bundle",
        verdict: "reject",
        check: variant.check,
        code: variant.code,
      });

      // 拒绝时输出必须逐字节保持输入（经 generate 归一化后相同）。
      expect(code).toBe(baselineCode(testCase.obfuscated, sourceType));
      expect(generate(ast)).toBe(baselineCode(testCase.obfuscated, sourceType));
    });
  }

  it("classifies require rebinding separately from aliasing", () => {
    const variant = variantNamed("refuse-require-rebinding");
    const { result } = runPass(caseFor(variant).obfuscated);

    expect(result.check).toBe("require-binding");
    expect(result.code).toBe("rebinding");
  });

  it("classifies module table rewrite and escape separately", () => {
    const rewrite = variantNamed("refuse-module-table-rewrite");
    const escapeVariant = variantNamed("refuse-module-table-escape");

    expect(runPass(caseFor(rewrite).obfuscated).result.code).toBe(
      "module-table-rewrite"
    );
    expect(runPass(caseFor(escapeVariant).obfuscated).result.code).toBe(
      "module-table-escape"
    );
  });

  it("rejects a bundle that exceeds the module budget", () => {
    const variant = variantNamed("refuse-budget");
    const testCase = caseFor(variant);
    const { result } = runPass(testCase.obfuscated);

    expect(moduleCountOf(testCase.config)).toBeGreaterThan(
      BROWSERIFY_LIMITS.maxModules
    );
    expect(result.code).toBe("module-budget");
  });

  it("refuses an ESM input even when it contains a bundle", () => {
    const variant = variantNamed("refuse-esm");
    const { result } = runPass(caseFor(variant).obfuscated, "module");

    expect(result.check).toBe("script-only");
    expect(result.code).toBe("esm-source");
  });
});

describe("browserify case module (P3-C contract)", () => {
  it("validates without being registered in cases/index.js", () => {
    const validated = validateCaseModule(browserifyCaseModule);

    expect(validated.id).toBe("browserify");
    expect(validated.kind).toBe("browserify");
    expect(validated.resolver).toBe("runBrowserifyUnpack");
    expect(validated.variants).toHaveLength(BROWSERIFY_VARIANTS.length);
    expect(validated.benchmark).toMatchObject({
      metric: "browserifyUnpackCanonicalExactRate",
      threshold: 1,
    });
  });

  it("emits the shared case shape for every variant", () => {
    BROWSERIFY_VARIANTS.forEach((variant, index) => {
      const testCase = generateBrowserifyCase({ seed: 3, index });

      expect(testCase.id).toBe(`browserify-${variant.name}-3-${index}`);
      expect(testCase.kind).toBe("browserify");
      expect(testCase.variant).toBe(variant.name);
      expect(testCase.verdict).toBe(variant.verdict);
      expect(testCase.config.kind).toBe("browserify");
      expect(testCase.config.expected).toEqual({
        reason: variant.reason,
        check: variant.check,
        code: variant.code,
      });
      expect(testCase.provenance.originalHash).toMatch(/^[a-f0-9]{64}$/);
      expect(testCase.provenance.obfuscatedHash).toMatch(/^[a-f0-9]{64}$/);
      expect(testCase.provenance.configHash).toMatch(/^[a-f0-9]{64}$/);
      expect(testCase.obfuscated).not.toBe(testCase.original);
    });
  });
});
