import type { InputOptions } from "@babel/core";
import { summarizeDecisions } from "@cj/restore/model/decision.js";
import type { DecisionEntry } from "@cj/restore/model/decision.js";
import { createStats } from "@cj/restore/model/stats.js";
import { indirectJumpPass } from "@cj/restore/transformer/control-flow/indirect-jump-pass.js";
import { describe, expect, it } from "vitest";

import { captureLogs as execute } from "../fixture-execution.js";
import {
  generateIndirectJumpCase,
  INDIRECT_JUMP_VARIANTS,
} from "../reconstruction/generator.js";
import {
  assertPureDecision,
  transformCode,
  firstDecision as firstOf,
  decisions,
  describeDecision,
} from "./pass-fixtures.js";

const PARSER_OPTIONS = {
  filename: "input.js",
  sourceType: "script",
} satisfies InputOptions;

/** 用 P2-C 语料生成一个指定变体的 case（generator 按 index 选变体）。 */
function caseFor(name: string, seed = 7) {
  const index = INDIRECT_JUMP_VARIANTS.findIndex(
    (variant) => variant.name === name
  );

  expect(index).toBeGreaterThanOrEqual(0);

  return generateIndirectJumpCase({ seed, index });
}

/** 只做 parse + generate 的基线，用于断言 refuse 分支“输出不变”。 */
function baseline(code: string) {
  return transformCode(code, {
    ...PARSER_OPTIONS,
    plugins: [],
  });
}

function runPass(
  code: string,
  { stats = createStats(), sourceHash = "test-source" } = {}
) {
  const output = transformCode(code, {
    ...PARSER_OPTIONS,
    plugins: [() => indirectJumpPass({ stats, sourceHash })],
  });

  return { output, stats };
}

function requireNumber(value: number | null) {
  if (value === null) {
    throw new Error("expected a numeric span");
  }

  return value;
}

function spanText(code: string, entry: DecisionEntry) {
  return code.slice(entry.start ?? 0, entry.end ?? 0);
}

describe("indirect jump pass: accept", () => {
  it("exposes only Babel plugin fields (name / visitor)", () => {
    const plugin = indirectJumpPass({ stats: createStats() });

    expect(Object.keys(plugin).sort()).toEqual(["name", "visitor"]);
    expect(plugin.name).toBe("resolve-indirect-jumps");
    expect(plugin.visitor.Program.exit).toBeTypeOf("function");
  });

  it("replaces a selector-table dispatcher and records one accept", () => {
    const testCase = caseFor("selector-table-linear");
    const { output, stats } = runPass(testCase.obfuscated);
    const entries = decisions(stats);

    expect(testCase.verdict).toBe("accept");
    expect(output).not.toBe(baseline(testCase.obfuscated));
    expect(output).not.toMatch(/\bwhile\s*\(/);
    expect(output).not.toMatch(/\bswitch\s*\(/);
    expect(output).toContain('log.push("a")');
    expect(output).toContain('log.push("b")');

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      pass: "indirectJump",
      kind: "resolve-jump",
      nodeType: "WhileStatement",
      verdict: "accept",
      check: "unique-table-and-state",
      // 入口 state 已在 transition-target 集合内，resolver 的
      // evidence.entryProjected 为 false，因此 accept code 为 null。
      code: null,
    });
    expect(spanText(testCase.obfuscated, firstOf(entries)).trimStart()).toMatch(
      /^while\s*\(true\)/
    );
    expect(summarizeDecisions(stats.decisions)).toMatchObject({
      total: 1,
      accept: 1,
      reject: 0,
    });
  });

  it("replaces a transition-table dispatcher", () => {
    const testCase = caseFor("transition-table-linear");
    const { output, stats } = runPass(testCase.obfuscated);
    const [entry] = decisions(stats);

    expect(output).not.toMatch(/\bwhile\s*\(/);
    expect(output).not.toMatch(/\bswitch\s*\(/);
    expect(entry).toMatchObject({
      nodeType: "WhileStatement",
      verdict: "accept",
      check: "unique-table-and-state",
      code: null,
    });
  });

  it("marks an entry that was projected through the table", () => {
    const testCase = caseFor("entry-through-table");
    const { output, stats } = runPass(testCase.obfuscated);
    const [entry] = decisions(stats);

    expect(output).not.toMatch(/\bwhile\s*\(/);
    expect(entry).toMatchObject({
      verdict: "accept",
      check: "unique-table-and-state",
      code: "entry-projected",
    });
  });

  it("replaces a diamond branch dispatcher", () => {
    const testCase = caseFor("diamond-through-table");
    const { output, stats } = runPass(testCase.obfuscated);
    const [entry] = decisions(stats);

    expect(output).not.toMatch(/\bwhile\s*\(/);
    expect(output).not.toMatch(/\bswitch\s*\(/);
    expect(output).toContain('log.push("a")');
    expect(output).toContain('log.push("b")');
    expect(entry).toMatchObject({
      verdict: "accept",
      check: "unique-table-and-state",
      code: null,
    });
  });

  it("preserves runtime behavior of accepted cases", () => {
    for (const name of [
      "selector-table-linear",
      "transition-table-linear",
      "entry-through-table",
      "diamond-through-table",
    ]) {
      const testCase = caseFor(name);
      const { output } = runPass(testCase.obfuscated);

      expect(execute(output), name).toEqual(execute(testCase.original));
    }
  });

  it("accepts a for-init dispatcher and treats break as a transition", () => {
    const code = `const J = [1, 2];
function run() {
  for (var s = 0;;) {
    switch (J[s]) {
      case 1: log.push("a"); s = 1; break;
      case 2: return "done";
    }
  }
}
`;
    const { output, stats } = runPass(code);
    const [entry] = decisions(stats);

    expect(output).not.toMatch(/\bfor\s*\(/);
    expect(output).not.toMatch(/\bswitch\s*\(/);
    expect(output).not.toMatch(/\bbreak\b/);
    expect(output).toContain('log.push("a")');
    expect(output).toContain('return "done"');
    expect(entry).toMatchObject({
      nodeType: "ForStatement",
      verdict: "accept",
      check: "unique-table-and-state",
      // 入口 selector（1）已在 transition-target 集合内，不做额外投影。
      code: null,
    });
  });
});

describe("indirect jump pass: refuse", () => {
  const REFUSE_VARIANTS = [
    "refuse-mutable-table",
    "refuse-table-mutated",
    "refuse-table-escaped",
    "refuse-multiple-state-defs",
    "refuse-getter",
    "refuse-proxy",
    "refuse-dynamic-index",
    "refuse-non-primitive-value",
    "refuse-uninitialized-entry",
    "refuse-budget",
    "refuse-dynamic-scope",
    "refuse-fallthrough",
  ];

  it.each(REFUSE_VARIANTS)(
    "leaves the loop unchanged and records a reject (%s)",
    (name) => {
      const testCase = caseFor(name);
      const { output, stats } = runPass(testCase.obfuscated);
      const entries = decisions(stats);

      expect(testCase.verdict).toBe("refuse");
      // 未命中的候选必须与“没有运行 pass”的输出完全一致。
      expect(output).toBe(baseline(testCase.obfuscated));
      expect(output).toMatch(/\bwhile\s*\(/);
      expect(output).toMatch(/\bswitch\s*\(/);

      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        pass: "indirectJump",
        kind: "resolve-jump",
        nodeType: "WhileStatement",
        verdict: "reject",
        check: testCase.config.expected.check,
        code: testCase.config.expected.code,
      });
      expect(
        spanText(testCase.obfuscated, firstOf(entries)).trimStart()
      ).toMatch(/^while\s*\(true\)/);
    }
  );

  it("rejects a table binding written through a global alias", () => {
    const code = `
var J = [1, 2];
globalThis.J = [2, 1];
function run() {
  var s = 0;
  while (true) {
    switch (J[s]) {
      case 1: log.push("a"); s = 1; continue;
      case 2: return "done";
    }
  }
}
`;
    const { output, stats } = runPass(code);
    const entries = decisions(stats);

    expect(output).toBe(baseline(code));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      verdict: "reject",
      check: "immutable-binding",
      code: "global-alias-write",
    });
  });

  it("rejects a state binding written through a global alias", () => {
    const code = `
var s = 0;
globalThis.s = 1;
var J = [1, 2];
function run() {
  while (true) {
    switch (J[s]) {
      case 1: return "a";
      case 2: return "b";
    }
  }
}
`;
    const { output, stats } = runPass(code);
    const entries = decisions(stats);

    expect(output).toBe(baseline(code));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      verdict: "reject",
      check: "immutable-binding",
      code: "global-alias-write",
    });
  });

  it("rejects a script-global var table mutated through globalThis", () => {
    const code = `
var J = [1, 2, 3];
function run() {
  var s = 0;
  while (true) {
    switch (J[s]) {
      case 1: globalThis.J.fill(2); s = 2; continue;
      case 2: return "two";
      case 3: return "three";
    }
  }
}
console.log(run());
`;
    const { output, stats } = runPass(code);
    const entries = decisions(stats);

    expect(execute(output)).toEqual(execute(code));
    expect(execute(code)).toEqual(["two"]);
    expect(output).toBe(baseline(code));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      verdict: "reject",
      check: "immutable-binding",
      code: "global-alias-write",
    });
  });

  it("rejects a table binding declared after the dispatcher may run", () => {
    const code = `
function run() {
  var s = 0;
  while (true) {
    switch (J[s]) {
      case 1: log.push("a"); s = 1; continue;
      case 2: return "done";
    }
  }
}
run();
const J = [1, 2];
`;
    const { output, stats } = runPass(code);
    const entries = decisions(stats);

    expect(output).toBe(baseline(code));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      verdict: "reject",
      check: "supported-shape",
      code: "unsafe-table",
    });
  });

  it.each([
    ["Function constructor", 'Function("J[0] = 2")();'],
    ["indirect eval", '(0, eval)("J[0] = 2");'],
  ])("rejects %s dynamic code", (_label, prelude) => {
    const code = `
var J = [1, 2];
${prelude}
function run() {
  var s = 0;
  while (true) {
    switch (J[s]) {
      case 1: s = 1; continue;
      case 2: return "done";
    }
  }
}
`;
    const { output, stats } = runPass(code);
    const entries = decisions(stats);

    expect(output).toBe(baseline(code));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      verdict: "reject",
      check: "dynamic-scope-clean",
      code: "function-constructor",
    });
  });

  it("records a state-binding refusal for a reassigned const state", () => {
    const code = `const J = [1, 2];
function run() {
  const s = 0;
  while (true) {
    switch (J[s]) {
      case 1: log.push("a"); s = 1; continue;
      case 2: return "done";
    }
  }
}
`;
    const { output, stats } = runPass(code);
    const [entry] = decisions(stats);

    expect(output).toBe(baseline(code));
    expect(output).toMatch(/\bwhile\s*\(/);
    expect(entry).toMatchObject({
      nodeType: "WhileStatement",
      verdict: "reject",
      check: "immutable-binding",
      code: "state-binding-reassigned",
    });
  });

  it("records a stable reject for a non-dispatcher loop", () => {
    const code = "for (let i = 0; i < 3; i++) { work(i); }";
    const { output, stats } = runPass(code);
    const [entry] = decisions(stats);

    expect(output).toBe(baseline(code));
    expect(entry).toMatchObject({
      nodeType: "ForStatement",
      verdict: "reject",
      check: "supported-shape",
      code: "unsupported-loop",
    });
  });

  it("refuses when the replacement would create a directive prologue", () => {
    const code = `const J = [1, 2];
function run() {
  for (var s = 0;;) {
    switch (J[s]) {
      case 1: "use strict"; s = 1; continue;
      case 2: return "done";
    }
  }
}
`;
    const { output, stats } = runPass(code);
    const [entry] = decisions(stats);

    // 不替换：否则 "use strict" 会成为函数体新的 directive。
    expect(output).toBe(baseline(code));
    expect(output).toMatch(/\bfor\s*\(/);
    expect(entry).toMatchObject({
      nodeType: "ForStatement",
      verdict: "reject",
      check: "directive-prologue",
      code: "directive-position",
    });
  });
});

describe("indirect jump pass: deterministic, pure decisions", () => {
  it("produces identical output and decisions across runs", () => {
    for (const name of ["selector-table-linear", "refuse-mutable-table"]) {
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
    for (const name of ["selector-table-linear", "refuse-mutable-table"]) {
      const testCase = caseFor(name);
      const { stats } = runPass(testCase.obfuscated);

      for (const entry of decisions(stats)) {
        expect(() => JSON.stringify(entry)).not.toThrow();
        expect(JSON.parse(JSON.stringify(entry))).toEqual(entry);

        assertPureDecision(entry);
      }
    }
  });

  it("uses original loop spans for anchors even after a replacement", () => {
    const testCase = caseFor("selector-table-linear");
    const { stats } = runPass(testCase.obfuscated);
    const [entry] = decisions(stats);

    if (entry === undefined) {
      throw new Error("expected an anchored decision");
    }

    expect(requireNumber(entry.start)).toBeGreaterThanOrEqual(0);
    expect(requireNumber(entry.end)).toBeGreaterThan(
      requireNumber(entry.start)
    );
    expect(spanText(testCase.obfuscated, entry).trimStart()).toMatch(
      /^while\s*\(true\)/
    );
  });
});
