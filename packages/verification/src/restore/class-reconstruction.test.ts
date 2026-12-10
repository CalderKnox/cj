import vm from "node:vm";

import type { InputOptions, PluginObject } from "@babel/core";
import { transformSync } from "@cj/core/utils/babel.js";
import type { DecisionEntry } from "@cj/restore/model/decision.js";
import { summarizeDecisions } from "@cj/restore/model/decision.js";
import type { TransformStats } from "@cj/restore/model/stats.js";
import { createStats } from "@cj/restore/model/stats.js";
import { classReconstructionPass } from "@cj/restore/transformer/class/class.js";
import { describe, expect, it } from "vitest";

import classCases, {
  CLASS_BENCHMARK,
  CLASS_VARIANTS,
} from "../reconstruction/cases/class.js";
import { validateCaseModule } from "../reconstruction/cases/contract.js";

/**
 * Babel 8 的类型声明把插件对象排除在 `PluginItem` 之外，但运行时会接受
 * `{ name, visitor }` 对象；这里把测试插件适配回公开类型。
 */
function asPluginItem(plugin: { name?: string; visitor?: unknown }) {
  // SAFETY: Babel accepts plugin objects at runtime; the published
  // `PluginItem` union simply omits `PluginObject` in Babel 8.
  return () => plugin as PluginObject;
}

function firstOf<T>(items: readonly T[]) {
  const [first] = items;

  if (first === undefined) {
    throw new Error("expected at least one item");
  }

  return first;
}

/** 读取裁决条目的数值 span；所有被断言的条目都有原始位置。 */
function spanOf(entry: DecisionEntry) {
  const { start, end } = entry;

  if (start === null || end === null) {
    throw new Error("expected a numeric decision span");
  }

  const span: readonly [number, number] = [start, end];

  return span;
}

const PARSER_OPTIONS: InputOptions = {
  filename: "input.js",
  sourceType: "script",
};

const ACCEPT_VARIANTS = CLASS_VARIANTS.filter(
  (variant) => variant.verdict === "accept"
).map((variant) => variant.name);

const REFUSE_VARIANTS = CLASS_VARIANTS.filter(
  (variant) => variant.verdict === "refuse"
).map((variant) => variant.name);

/** 生成指定变体的 case（generate 按 index 选变体）。 */
function caseFor(name: string, seed = 7) {
  const index = CLASS_VARIANTS.findIndex((variant) => variant.name === name);

  expect(index).toBeGreaterThanOrEqual(0);

  return classCases.generate({ seed, index });
}

/** 只做 parse + generate 的基线，用于断言拒绝分支输出不变。 */
function baseline(code: string) {
  return transformSync(code, {
    ...PARSER_OPTIONS,
    plugins: [],
  })?.code;
}

interface RunPassOptions {
  stats?: TransformStats;
}

function runPass(code: string, { stats = createStats() }: RunPassOptions = {}) {
  const result = transformSync(code, {
    ...PARSER_OPTIONS,
    plugins: [asPluginItem(classReconstructionPass({ stats }))],
  });

  return { output: result?.code ?? "", stats };
}

function decisions(stats: TransformStats) {
  return stats.decisions.entries;
}

function describeDecision(entry: DecisionEntry) {
  return {
    anchorId: entry.anchorId,
    verdict: entry.verdict,
    check: entry.check,
    code: entry.code,
  };
}

/** 执行脚本并返回 console.log 的输出序列。 */
function execute(code: string) {
  const lines: string[] = [];
  const sandbox = {
    console: {
      log(...args: unknown[]) {
        lines.push(args.map(String).join(" "));
      },
    },
  };

  vm.runInNewContext(code, sandbox);

  return lines;
}

/** 递归遍历裁决值的 JSON 形状。 */
type DecisionTreeValue = DecisionEntry | readonly DecisionEntry[];

/** 裁决必须是纯数据：不得包含 AST 节点、NodePath 或函数。 */
function assertPureDecision(value: DecisionTreeValue, path = "decision") {
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      assertPureDecision(item, `${path}[${index}]`)
    );

    return;
  }

  if (!value || typeof value !== "object") {
    return;
  }

  for (const forbidden of [
    "type",
    "node",
    "parentPath",
    "targetPath",
    "targetNode",
    "statements",
    "fnPath",
  ]) {
    expect(
      Object.hasOwn(value, forbidden),
      `${path} must not contain AST/NodePath field ${forbidden}`
    ).toBe(false);
  }

  for (const [key, child] of Object.entries(value)) {
    assertPureDecision(child, `${path}.${key}`);
  }
}

describe("class reconstruction case module (P3-C contract)", () => {
  it("validates as a P3-C case module and declares the benchmark metric", () => {
    const module = validateCaseModule(classCases);

    expect(module.id).toBe("class");
    expect(module.kind).toBe("class");
    expect(module.resolver).toBe("classReconstruction");
    expect(module.variants).toHaveLength(CLASS_VARIANTS.length);
    expect(CLASS_BENCHMARK.metric).toBe("classCanonicalExactRate");
    expect(classCases.benchmark.metric).toBe("classCanonicalExactRate");
  });

  it("covers both accept and refuse verdicts", () => {
    expect(ACCEPT_VARIANTS.length).toBeGreaterThan(0);
    expect(REFUSE_VARIANTS.length).toBeGreaterThan(0);
    expect(new Set(CLASS_VARIANTS.map((variant) => variant.name)).size).toBe(
      CLASS_VARIANTS.length
    );
  });

  it("generates cases deterministically", () => {
    for (const variant of CLASS_VARIANTS) {
      const index = CLASS_VARIANTS.indexOf(variant);
      const first = classCases.generate({ seed: 11, index });
      const second = classCases.generate({ seed: 11, index });

      expect(first).toEqual(second);
      expect(first.kind).toBe("class");
      expect(first.config.kind).toBe("class");
      expect(first.provenance.originalHash).toMatch(/^[a-f0-9]{64}$/);
    }
  });
});

describe("class reconstruction pass: accept (narrow subset)", () => {
  it("exposes only Babel plugin fields (name / visitor)", () => {
    const plugin = classReconstructionPass({ stats: createStats() });

    expect(Object.keys(plugin).sort()).toEqual(["name", "visitor"]);
    expect(plugin.name).toBe("class-reconstruction");
    expect(plugin.visitor.Program.exit).toBeTypeOf("function");
  });

  it.each(ACCEPT_VARIANTS)(
    "rewrites constructor + prototype methods and records one accept (%s)",
    (name) => {
      const testCase = caseFor(name);
      const { output, stats } = runPass(testCase.obfuscated);
      const entries = decisions(stats);

      expect(testCase.verdict).toBe("accept");
      expect(output).not.toBe(baseline(testCase.obfuscated));
      expect(output).toContain("class ");

      const entry = firstOf(entries);

      expect(entries).toHaveLength(1);
      expect(entry).toMatchObject({
        pass: "classReconstruction",
        kind: "class",
        nodeType: "FunctionDeclaration",
        verdict: "accept",
        check: testCase.config.expected.check,
        code: testCase.config.expected.code,
      });
      expect(entry.evidence).toEqual({
        methodCount: 1 + Number(name === "constructor-and-methods"),
      });
      expect(summarizeDecisions(stats.decisions)).toMatchObject({
        total: 1,
        accept: 1,
        reject: 0,
      });

      // anchor 使用构造函数原始 span。
      const [start, end] = spanOf(entry);

      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(start);
      expect(testCase.obfuscated.slice(start, end)).toMatch(/^function\s+/);
    }
  );

  it.each(ACCEPT_VARIANTS)(
    "preserves closed-runtime behavior for each accept case (%s)",
    (name) => {
      const testCase = caseFor(name);
      const { output } = runPass(testCase.obfuscated);

      expect(execute(testCase.obfuscated), name).toEqual(
        execute(testCase.original)
      );
      expect(execute(output), name).toEqual(execute(testCase.original));
    }
  );

  it("leaves programs without a constructor + prototype candidate untouched", () => {
    const code = "function f(x) { return x + 1; } console.log(f(2));";
    const { output, stats } = runPass(code);

    expect(output).toBe(baseline(code));
    expect(decisions(stats)).toHaveLength(0);
  });

  it("does not touch unrelated prototype assignments on other bindings", () => {
    // 候选必须同时具有本地函数声明与 `Foo.prototype` 引用；普通对象原型
    // 赋值与本 pass 无关。
    const code = `(function () {
  var T = {};
  T.prototype = { x: 1 };
  console.log(T.prototype.x);
})();`;
    const { output, stats } = runPass(code);

    expect(output).toBe(baseline(code));
    expect(decisions(stats)).toHaveLength(0);
  });
});

describe("class reconstruction pass: refuse (static guards)", () => {
  it.each(REFUSE_VARIANTS)(
    "leaves the input unchanged and records one reject (%s)",
    (name) => {
      const testCase = caseFor(name);
      const { output, stats } = runPass(testCase.obfuscated);
      const entries = decisions(stats);

      expect(testCase.verdict).toBe("refuse");
      expect(output).toBe(baseline(testCase.obfuscated));

      expect(entries).toHaveLength(1);
      expect(firstOf(entries)).toMatchObject({
        pass: "classReconstruction",
        kind: "class",
        nodeType: "FunctionDeclaration",
        verdict: "reject",
        check: testCase.config.expected.check,
        code: testCase.config.expected.code,
      });
      expect(summarizeDecisions(stats.decisions)).toMatchObject({
        total: 1,
        accept: 0,
        reject: 1,
      });
      const [start, end] = spanOf(firstOf(entries));

      expect(start).toBeGreaterThanOrEqual(0);
      expect(testCase.obfuscated.slice(start, end)).toMatch(/^function\s+/);
    }
  );

  it("rejects method function extraction (identity / name observation)", () => {
    const code = `(function () {
  function P(x) {
    this.x = x;
  }
  P.prototype.get = function () {
    return this.x;
  };
  var f = new P(1).get;
  console.log(f);
})();`;
    const { output, stats } = runPass(code);
    const [entry] = decisions(stats);

    expect(output).toBe(baseline(code));
    expect(entry).toMatchObject({
      verdict: "reject",
      check: "function-shape",
      code: "method-escape",
    });
  });

  it("rejects prototype reflection through Object.getPrototypeOf", () => {
    const code = `(function () {
  function P(x) {
    this.x = x;
  }
  P.prototype.get = function () {
    return this.x;
  };
  console.log(Object.getPrototypeOf(new P(1)));
})();`;
    const { output, stats } = runPass(code);
    const [entry] = decisions(stats);

    expect(output).toBe(baseline(code));
    expect(entry).toMatchObject({
      verdict: "reject",
      check: "prototype-identity",
      code: "prototype-reflection",
    });
  });

  it("rejects prototype access through instance.constructor", () => {
    const code = `(function () {
  function P(x) {
    this.x = x;
  }
  P.prototype.get = function () {
    return this.x;
  };
  console.log(new P(1).constructor.prototype);
})();`;
    const { output, stats } = runPass(code);
    const [entry] = decisions(stats);

    expect(output).toBe(baseline(code));
    expect(entry).toMatchObject({
      verdict: "reject",
      check: "prototype-identity",
      code: "prototype-escaped",
    });
  });

  it("rejects dynamic member access that could extract a method", () => {
    const code = `(function () {
  function P(x) {
    this.x = x;
  }
  P.prototype.get = function () {
    return this.x;
  };
  var key = "get";
  console.log(new P(1)[key]);
})();`;
    const { output, stats } = runPass(code);
    const [entry] = decisions(stats);

    expect(output).toBe(baseline(code));
    expect(entry).toMatchObject({
      verdict: "reject",
      check: "function-shape",
      code: "dynamic-member",
    });
  });

  it("rejects conflicting same-name declarations or reassignments", () => {
    const code = `(function () {
  function P(x) {
    this.x = x;
  }
  P.prototype.get = function () {
    return this.x;
  };
  var P;
  console.log(new P(1).get());
})();`;
    const { output, stats } = runPass(code);
    const [entry] = decisions(stats);

    expect(output).toBe(baseline(code));
    expect(entry).toMatchObject({
      verdict: "reject",
      check: "immutable-binding",
      code: "binding-reassigned",
    });
  });

  it("rejects legacy octal literals that are invalid in class bodies", () => {
    const code = `(function () {
  function P() {
    this.x = 010;
  }
  P.prototype.get = function () {
    return this.x;
  };
  console.log(new P().get());
})();`;
    const { output, stats } = runPass(code);
    const [entry] = decisions(stats);

    expect(output).toBe(baseline(code));
    expect(entry).toMatchObject({
      verdict: "reject",
      check: "strict-mode",
      code: "legacy-octal",
    });
  });

  it("rejects non-contiguous prototype methods", () => {
    const code = `(function () {
  function P(x) {
    this.x = x;
  }
  var marker = 1;
  P.prototype.get = function () {
    return this.x + marker;
  };
  console.log(new P(1).get());
})();`;
    const { output, stats } = runPass(code);
    const [entry] = decisions(stats);

    expect(output).toBe(baseline(code));
    expect(entry).toMatchObject({
      verdict: "reject",
      check: "hoisting",
      code: "non-contiguous-methods",
    });
  });

  it("rejects named method functions and computed keys", () => {
    const named = `(function () {
  function P(x) {
    this.x = x;
  }
  P.prototype.get = function named() {
    return this.x;
  };
  console.log(new P(1).get());
})();`;
    const computed = `(function () {
  function P(x) {
    this.x = x;
  }
  P.prototype["get"] = function () {
    return this.x;
  };
  console.log(new P(1).get());
})();`;

    const namedResult = runPass(named);
    const computedResult = runPass(computed);

    expect(namedResult.output).toBe(baseline(named));
    expect(decisions(namedResult.stats)[0]).toMatchObject({
      verdict: "reject",
      check: "class-syntax",
      code: "named-method",
    });
    expect(computedResult.output).toBe(baseline(computed));
    expect(decisions(computedResult.stats)[0]).toMatchObject({
      verdict: "reject",
      check: "class-syntax",
      code: "computed-key",
    });
  });
});

describe("class reconstruction pass: determinism and pure decisions", () => {
  it("produces identical output and decisions across runs", () => {
    for (const name of [
      "constructor-and-methods",
      "refuse-prototype-escape",
      "refuse-descriptor-observation",
    ]) {
      const testCase = caseFor(name);
      const first = runPass(testCase.obfuscated);
      const second = runPass(testCase.obfuscated);

      expect(first.output, name).toBe(second.output);
      expect(decisions(first.stats).map(describeDecision), name).toEqual(
        decisions(second.stats).map(describeDecision)
      );
    }
  });

  it("keeps AST and NodePath out of decisions on accept and reject", () => {
    for (const name of [
      "constructor-and-methods",
      "refuse-prototype-escape",
      "refuse-getter",
      "refuse-private-field",
    ]) {
      const testCase = caseFor(name);
      const { stats } = runPass(testCase.obfuscated);

      for (const entry of decisions(stats)) {
        expect(() => JSON.stringify(entry)).not.toThrow();
        expect(JSON.parse(JSON.stringify(entry))).toEqual(entry);
        assertPureDecision(entry);
      }
    }
  });

  it("only uses stable check / code literals", () => {
    for (const variant of CLASS_VARIANTS) {
      expect(variant.check).toMatch(/^[a-z][a-z-]*$/);
      expect(variant.code === null || /^[a-z][a-z-]*$/.test(variant.code)).toBe(
        true
      );
      expect(
        variant.reason === null || /^[a-z][a-z-]*$/.test(variant.reason)
      ).toBe(true);
    }
  });
});
