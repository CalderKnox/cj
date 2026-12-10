import vm from "node:vm";

import type { InputOptions, PluginObject } from "@babel/core";
import { transformSync } from "@cj/core/utils/babel.js";
import type { DecisionEntry } from "@cj/restore/model/decision.js";
import { summarizeDecisions } from "@cj/restore/model/decision.js";
import type { TransformStats } from "@cj/restore/model/stats.js";
import { createStats } from "@cj/restore/model/stats.js";
import { indirectCallPass } from "@cj/restore/transformer/inline/indirect-call-pass.js";
import { describe, expect, it } from "vitest";

import {
  generateIndirectCallCase,
  INDIRECT_CALL_VARIANTS,
} from "../reconstruction/generator.js";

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

/** 读取夹具中的数值配置字段。 */
function numericConfig(value: number | undefined) {
  if (value === undefined) {
    throw new Error("expected a numeric config value");
  }

  return value;
}

const PARSER_OPTIONS: InputOptions = {
  filename: "input.js",
  sourceType: "script",
};

/** 用 P2-C 语料生成一个指定变体的 case（generator 按 index 选变体）。 */
function caseFor(name: string, seed = 7) {
  const index = INDIRECT_CALL_VARIANTS.findIndex(
    (variant) => variant.name === name
  );

  expect(index).toBeGreaterThanOrEqual(0);

  return generateIndirectCallCase({ seed, index });
}

/** 只做 parse + generate 的基线，用于断言 refuse 分支“输出不变”。 */
function baseline(code: string) {
  return transformSync(code, {
    ...PARSER_OPTIONS,
    plugins: [],
  })?.code;
}

interface RunPassOptions {
  stats?: TransformStats;
  sourceHash?: string;
}

function runPass(
  code: string,
  { stats = createStats(), sourceHash = "test-source" }: RunPassOptions = {}
) {
  const result = transformSync(code, {
    ...PARSER_OPTIONS,
    plugins: [asPluginItem(indirectCallPass({ stats, sourceHash }))],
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

/** 裁决必须是纯数据：不得包含 AST 节点、NodePath 或 resolver 的路径字段。 */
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

/**
 * 已与 P2-A resolver 结果对齐的 accept 变体。
 */
const ACCEPT_VARIANTS = [
  "object-pool-static-key",
  "object-pool-numeric-key",
  "array-table-index",
  "factory-table",
  "alias-table",
  "pure-offset-call-through",
];

/**
 * 已与 P2-A resolver / P2-C expected 对齐的 refuse 变体。
 *
 * 这里要求输入保持不变、且每条 case 恰好产生一条 reject 裁决。resolver
 * 的具体拒绝码与 expected 不一致时，通过 `RESOLVER_CODE_OVERRIDES`
 * 显式记录（当前已全部对齐，因此为空）。
 */
const REFUSE_VARIANTS = [
  "refuse-mutable-table",
  "refuse-multiple-key-defs",
  "refuse-getter",
  "refuse-proxy",
  "refuse-call-apply-bind",
  "refuse-this-sensitive",
  "refuse-identity-escape",
  "refuse-identity-name",
  "refuse-arity",
  "refuse-spread",
  "refuse-uninitialized",
  "refuse-budget",
  "refuse-dynamic-scope",
];

/**
 * P2-A 的拒绝码已与 P2-C expected 对齐；决策忠实转发 resolver 的
 * `evidence.code`，不在这里改写。
 */
const RESOLVER_CODE_OVERRIDES: Record<string, string> = {};

describe("indirect call pass: accept", () => {
  it("exposes only Babel plugin fields (name / visitor)", () => {
    const plugin = indirectCallPass({ stats: createStats() });

    expect(Object.keys(plugin).sort()).toEqual(["name", "visitor"]);
    expect(plugin.name).toBe("inline-indirect-calls");
    expect(plugin.visitor.Program.exit).toBeTypeOf("function");
  });

  it.each(ACCEPT_VARIANTS)(
    "inlines the indirect callee and records one accept (%s)",
    (name) => {
      const testCase = caseFor(name);
      const { output, stats } = runPass(testCase.obfuscated);
      const entries = decisions(stats);

      expect(testCase.verdict).toBe("accept");
      expect(output).not.toBe(baseline(testCase.obfuscated));

      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        pass: "indirectCall",
        kind: "inline-indirect-call",
        nodeType: "CallExpression",
        verdict: "accept",
        check: testCase.config.expected.check,
        code: testCase.config.expected.code,
      });
      expect(summarizeDecisions(stats.decisions)).toMatchObject({
        total: 1,
        accept: 1,
        reject: 0,
      });

      // anchor 使用调用点原始 span。
      const entry = firstOf(entries);
      const [start, end] = spanOf(entry);

      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(start);
      expect(testCase.obfuscated.slice(start, end)).toMatch(
        /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\[[^\]]+\])*\(/
      );
    }
  );

  it("produces a simplified expression for each accept form", () => {
    const staticKey = caseFor("object-pool-static-key");
    const staticOutput = runPass(staticKey.obfuscated).output;

    expect(staticOutput).toContain(
      `console.log(${numericConfig(staticKey.config.addend) + 3})`
    );

    const array = caseFor("array-table-index");
    const arrayOutput = runPass(array.obfuscated).output;

    expect(arrayOutput).toContain(
      `console.log(${numericConfig(array.config.addend) + 3})`
    );

    const factory = caseFor("factory-table");
    const factoryOutput = runPass(factory.obfuscated).output;

    expect(factoryOutput).toContain(
      `console.log(${numericConfig(factory.config.addend) + 3})`
    );

    const callThrough = caseFor("pure-offset-call-through");
    const callThroughOutput = runPass(callThrough.obfuscated).output;

    // 单一 return 体把别名调用改写成目标调用；后续 fixpoint 才会折叠 add。
    expect(callThroughOutput).toContain(`add(${callThrough.config.offset}, 3)`);
    expect(callThroughOutput).not.toMatch(/\bk\(/);
  });

  it("preserves runtime behavior of accepted cases", () => {
    for (const name of ACCEPT_VARIANTS) {
      const testCase = caseFor(name);
      const { output } = runPass(testCase.obfuscated);

      expect(execute(output), name).toEqual(execute(testCase.original));
    }
  });

  it("does not touch direct local function calls (existing inline pass owns them)", () => {
    const code = "function f(x) { return x + 1; } console.log(f(2));";
    const { output, stats } = runPass(code);

    expect(output).toBe(baseline(code));
    expect(decisions(stats)).toHaveLength(0);
  });
});

describe("indirect call pass: refuse", () => {
  it.each(REFUSE_VARIANTS)(
    "leaves the call unchanged and records a reject (%s)",
    (name) => {
      const testCase = caseFor(name);
      const { output, stats } = runPass(testCase.obfuscated);
      const entries = decisions(stats);

      expect(testCase.verdict).toBe("refuse");
      // 未命中的候选必须与“没有运行 pass”的输出完全一致。
      expect(output).toBe(baseline(testCase.obfuscated));

      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        pass: "indirectCall",
        kind: "inline-indirect-call",
        nodeType: "CallExpression",
        verdict: "reject",
        check: testCase.config.expected.check,
        code: RESOLVER_CODE_OVERRIDES[name] ?? testCase.config.expected.code,
      });
      expect(summarizeDecisions(stats.decisions)).toMatchObject({
        total: 1,
        accept: 0,
        reject: 1,
      });

      const entry = firstOf(entries);
      const [start, end] = spanOf(entry);

      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(start);
      expect(testCase.obfuscated.slice(start, end)).toMatch(
        /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\[[^\]]+\])*\(/
      );
    }
  );

  it("records a reject when the replacement would create a directive", () => {
    const code = `const table = ["x"];
const T = { a: function () { return table[0]; } };
{
  T.a();
}
`;
    const { output, stats } = runPass(code);
    const [entry] = decisions(stats);

    // 不替换：否则 "x" 会变成块首的字符串表达式语句。
    expect(output).toBe(baseline(code));
    expect(entry).toMatchObject({
      pass: "indirectCall",
      kind: "inline-indirect-call",
      nodeType: "CallExpression",
      verdict: "reject",
      check: "directive-position",
      code: "directive-position",
    });
  });

  it("records a reject when free references fail the application guard", () => {
    // resolver 接受这个目标体（纯标识符返回），但 `x` 不是 constant binding，
    // 应用层 `validateFreeReferences` 必须 fail-closed。
    const code =
      "let x = 1; x = 2; const T = { a: () => x }; console.log(T.a());";
    const { output, stats } = runPass(code);
    const [entry] = decisions(stats);

    expect(output).toBe(baseline(code));
    expect(entry).toMatchObject({
      pass: "indirectCall",
      kind: "inline-indirect-call",
      verdict: "reject",
      check: "capture-free",
      code: "capture",
    });
  });

  it("ignores calls with no local indirect callee", () => {
    const code = "console.log(1); other.call(null, 2);";
    const { output, stats } = runPass(code);

    expect(output).toBe(baseline(code));
    expect(decisions(stats)).toHaveLength(0);
  });
});

describe("indirect call pass: deterministic, pure decisions", () => {
  it("produces identical output and decisions across runs", () => {
    for (const name of ["object-pool-static-key", "refuse-mutable-table"]) {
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
      "object-pool-static-key",
      "refuse-mutable-table",
      "refuse-dynamic-scope",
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

  it("uses original call spans for anchors after a replacement", () => {
    const testCase = caseFor("object-pool-static-key");
    const { stats } = runPass(testCase.obfuscated);
    const entry = firstOf(decisions(stats));
    const [start, end] = spanOf(entry);

    expect(testCase.obfuscated.slice(start, end).trimStart()).toMatch(
      /^T\[k\]\(3\)$/
    );
  });
});
