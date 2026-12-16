import { summarizeDecisions } from "@cj/restore/model/decision.js";
import { rebuildBundle } from "@cj/restore/rebuild.js";
import { describe, expect, it } from "vitest";

import {
  generateIndirectCallCase,
  generateIndirectJumpCase,
  INDIRECT_CALL_VARIANTS,
  INDIRECT_JUMP_VARIANTS,
} from "../reconstruction/generator.js";
import { firstOf, decisionLogOf } from "./pass-fixtures.js";

/**
 * P2-G：间接调用 / 间接跳转在 `rebuildBundle()` 流水线中的接入证据。
 *
 * 与 `indirect-call-integration.test.ts` / `indirect-jump-integration.test.ts`
 * 的区别：那两个文件直接跑单个 pass（P2-E / P2-F 契约）；这里验证生产
 * 流水线（`buildPlugins` → 间接 pass → scalarPropagation / 结构删除）的
 * 注册顺序、固定点收敛、裁决记录与“未命中候选时输出不变”。
 */

const DISABLED = Object.freeze({
  transforms: { indirectCall: false, indirectJump: false },
});

function adjudicationOf(result: ReturnType<typeof rebuildBundle>) {
  const { adjudication } = result.audit;

  if (!adjudication) {
    throw new Error("expected rebuild adjudication");
  }

  return adjudication;
}

interface IndirectTransforms {
  indirectCall?: boolean;
  indirectJump?: boolean;
}

/** 解析 + generate 基线；等价于接入新 pass 之前的重建输出。 */
function baseline(code: string, transforms?: IndirectTransforms) {
  return rebuildBundle(code, {
    ...DISABLED,
    ...(transforms
      ? { transforms: { ...DISABLED.transforms, ...transforms } }
      : {}),
  }).code;
}

function caseFor(
  module: "indirect-call" | "indirect-jump",
  name: string,
  seed = 7
) {
  const moduleVariants =
    module === "indirect-call"
      ? INDIRECT_CALL_VARIANTS
      : INDIRECT_JUMP_VARIANTS;
  const index = moduleVariants.findIndex((variant) => variant.name === name);
  const generate =
    module === "indirect-call"
      ? generateIndirectCallCase
      : generateIndirectJumpCase;

  expect(index).toBeGreaterThanOrEqual(0);

  return generate({ seed, index });
}

function passEntries(result: ReturnType<typeof rebuildBundle>, pass: string) {
  return decisionLogOf(result).entries.filter((entry) => entry.pass === pass);
}

describe("rebuild pipeline: indirect call", () => {
  it("inlines every accept case and records the mapped accept code", () => {
    for (const variant of INDIRECT_CALL_VARIANTS) {
      if (variant.verdict !== "accept") {
        continue;
      }

      const testCase = caseFor("indirect-call", variant.name);
      const result = rebuildBundle(testCase.obfuscated, {
        adjudication: "full",
      });
      const entries = passEntries(result, "indirectCall");

      expect(result.audit.status, variant.name).toBe("verified");
      expect(entries.length, variant.name).toBeGreaterThan(0);
      expect(entries[0]).toMatchObject({
        verdict: "accept",
        check: variant.check,
        code: variant.code,
      });
    }
  });

  it("canonicalizes original and obfuscated accept pairs identically", () => {
    for (const variant of INDIRECT_CALL_VARIANTS) {
      if (variant.verdict !== "accept") {
        continue;
      }

      const testCase = caseFor("indirect-call", variant.name);
      const original = rebuildBundle(testCase.original);
      const obfuscated = rebuildBundle(testCase.obfuscated);

      expect(original.audit.status, variant.name).toBe("verified");
      expect(obfuscated.audit.status, variant.name).toBe("verified");
      expect(obfuscated.code, variant.name).toBe(original.code);
    }
  });

  it("leaves refused candidates unchanged and records a reject", () => {
    // 这些 refuse 形态在流水线中不会被前置 pass 先行化简，因此必须保持
    // 原样并留下 resolver 的拒绝码。
    for (const name of [
      "refuse-getter",
      "refuse-proxy",
      "refuse-arity",
      "refuse-spread",
      "refuse-uninitialized",
      "refuse-dynamic-scope",
    ]) {
      const testCase = caseFor("indirect-call", name);
      const result = rebuildBundle(testCase.obfuscated, {
        adjudication: "full",
      });
      const entries = passEntries(result, "indirectCall");

      expect(result.audit.status, name).toBe("verified");
      expect(result.code, name).toBe(baseline(testCase.obfuscated));
      expect(entries.length, name).toBeGreaterThan(0);
      expect(entries.at(-1)).toMatchObject({
        verdict: "reject",
        check: testCase.config.expected.check,
        code: testCase.config.expected.code,
      });
    }
  });

  it("is disabled by transforms.indirectCall = false", () => {
    const testCase = caseFor("indirect-call", "object-pool-static-key");
    const enabled = rebuildBundle(testCase.obfuscated, {
      adjudication: "full",
    });
    const disabled = rebuildBundle(testCase.obfuscated, {
      adjudication: "full",
      transforms: { indirectCall: false },
    });

    // 现有 inline / literal-table pass 可能仍能处理部分形态，因此“禁用”
    // 的证据是：不再产生 indirectCall 裁决，而不是输出必须不同。
    expect(passEntries(enabled, "indirectCall").length).toBeGreaterThan(0);
    expect(passEntries(disabled, "indirectCall")).toHaveLength(0);
    expect(disabled.audit.status).toBe("verified");
  });
});

describe("rebuild pipeline: indirect jump", () => {
  it("replaces every accept dispatcher and records the accept code", () => {
    for (const variant of INDIRECT_JUMP_VARIANTS) {
      if (variant.verdict !== "accept") {
        continue;
      }

      const testCase = caseFor("indirect-jump", variant.name);
      const result = rebuildBundle(testCase.obfuscated, {
        adjudication: "full",
      });
      const entries = passEntries(result, "indirectJump");

      expect(result.audit.status, variant.name).toBe("verified");
      expect(result.code, variant.name).not.toMatch(/\bwhile\s*\(/);
      expect(result.code, variant.name).not.toMatch(/\bswitch\s*\(/);
      expect(entries.length, variant.name).toBeGreaterThan(0);
      expect(entries[0]).toMatchObject({
        verdict: "accept",
        check: "unique-table-and-state",
        code: variant.code,
      });
    }
  });

  it("canonicalizes original and obfuscated accept pairs identically", () => {
    for (const variant of INDIRECT_JUMP_VARIANTS) {
      if (variant.verdict !== "accept") {
        continue;
      }

      const testCase = caseFor("indirect-jump", variant.name);
      const original = rebuildBundle(testCase.original);
      const obfuscated = rebuildBundle(testCase.obfuscated);

      expect(original.audit.status, variant.name).toBe("verified");
      expect(obfuscated.audit.status, variant.name).toBe("verified");
      expect(obfuscated.code, variant.name).toBe(original.code);
    }
  });

  it("leaves refused dispatchers unchanged and records a reject", () => {
    for (const name of [
      "refuse-table-mutated",
      "refuse-table-escaped",
      "refuse-getter",
      "refuse-proxy",
      "refuse-dynamic-index",
      "refuse-non-primitive-value",
      "refuse-uninitialized-entry",
      "refuse-budget",
      "refuse-dynamic-scope",
      "refuse-fallthrough",
    ]) {
      const testCase = caseFor("indirect-jump", name);
      const result = rebuildBundle(testCase.obfuscated, {
        adjudication: "full",
      });
      const entries = passEntries(result, "indirectJump");

      expect(result.audit.status, name).toBe("verified");
      expect(result.code, name).toBe(baseline(testCase.obfuscated));
      expect(entries.length, name).toBeGreaterThan(0);
      expect(entries.at(-1)).toMatchObject({
        verdict: "reject",
        check: testCase.config.expected.check,
        code: testCase.config.expected.code,
      });
    }
  });

  it("is disabled by transforms.indirectJump = false", () => {
    const testCase = caseFor("indirect-jump", "selector-table-linear");
    const enabled = rebuildBundle(testCase.obfuscated, {
      adjudication: "full",
    });
    const disabled = rebuildBundle(testCase.obfuscated, {
      adjudication: "full",
      transforms: { indirectJump: false },
    });

    expect(passEntries(enabled, "indirectJump").length).toBeGreaterThan(0);
    expect(passEntries(disabled, "indirectJump")).toHaveLength(0);
    expect(disabled.audit.status).toBe("verified");
  });
});

describe("rebuild pipeline: no candidate means no behavior change", () => {
  it.each([
    ["direct function", "function f(x) { return x + 1; } console.log(f(2));"],
    ["ordinary loop", "for (let i = 0; i < 3; i++) { console.log(i); }"],
    ["switch", "switch (1) { case 1: console.log(1); break; }"],
    ["member call on global", "console.log(Math.max(1, 2));"],
  ])("keeps %s output identical to the disabled baseline", (_label, code) => {
    const enabled = rebuildBundle(code);
    const disabled = baseline(code);

    expect(enabled.code).toBe(disabled);
    expect(passEntries(enabled, "indirectCall")).toHaveLength(0);
    // 普通循环会被 indirectJump 记为 reject（每个候选都有裁决），但不得
    // 有任何 accept，也不得改变输出。
    expect(
      passEntries(enabled, "indirectJump").filter(
        (entry) => entry.verdict === "accept"
      )
    ).toHaveLength(0);
  });

  it("does not change outputs without new candidates across a fixed point", () => {
    const code = `const table = { a: 1 };
function read(key) {
  return table[key];
}
console.log(read("a"));`;
    const enabled = rebuildBundle(code);
    const disabled = baseline(code);

    // `table[key]` 的 key 是参数，resolver 拒绝；输出必须与旧流水线一致。
    expect(enabled.code).toBe(disabled);
    expect(summarizeDecisions(decisionLogOf(enabled)).reject).toBeGreaterThan(
      0
    );
  });
});

describe("rebuild pipeline: indirect jump dynamic-write blockers", () => {
  const TABLE_GLOBAL_ALIAS = `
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

  const STATE_GLOBAL_ALIAS = `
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

  it.each([
    ["table", TABLE_GLOBAL_ALIAS],
    ["state", STATE_GLOBAL_ALIAS],
  ])(
    "does not fold a dispatcher whose %s is written through a global alias",
    (_label, code) => {
      const result = rebuildBundle(code, { adjudication: "full" });
      const entries = passEntries(result, "indirectJump");

      expect(result.code).toBe(baseline(code));
      expect(entries.length).toBeGreaterThan(0);
      expect(
        entries.filter((entry) => entry.verdict === "accept")
      ).toHaveLength(0);
      expect(
        entries.some(
          (entry) =>
            entry.verdict === "reject" && entry.code === "global-alias-write"
        )
      ).toBe(true);
    }
  );

  it("does not fold a dispatcher over a script-global var table", () => {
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
    const result = rebuildBundle(code, { adjudication: "full" });
    const entries = passEntries(result, "indirectJump");

    expect(result.code).toBe(baseline(code));
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.filter((entry) => entry.verdict === "accept")).toHaveLength(
      0
    );
    expect(
      entries.some(
        (entry) =>
          entry.verdict === "reject" && entry.code === "global-alias-write"
      )
    ).toBe(true);
  });

  it.each([
    ["Function constructor", 'Function("J[0] = 2")();'],
    ["indirect eval", '(0, eval)("J[0] = 2");'],
  ])("does not fold around %s dynamic code", (_label, prelude) => {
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
    const result = rebuildBundle(code, { adjudication: "full" });
    const entries = passEntries(result, "indirectJump");

    expect(result.code).toBe(baseline(code));
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.filter((entry) => entry.verdict === "accept")).toHaveLength(
      0
    );
    expect(
      entries.some(
        (entry) =>
          entry.verdict === "reject" && entry.code === "function-constructor"
      )
    ).toBe(true);
  });
});

describe("rebuild pipeline: deterministic adjudication", () => {
  it("produces identical output hashes and decision summaries across 3 runs", () => {
    const testCase = caseFor("indirect-jump", "selector-table-linear");
    const runs = Array.from({ length: 3 }, () =>
      rebuildBundle(testCase.obfuscated, { adjudication: "full" })
    );
    const hashes = runs.map((run) => adjudicationOf(run).hash);
    const summaries = runs.map((run) =>
      JSON.stringify(adjudicationOf(run).summary)
    );

    expect(new Set(hashes).size).toBe(1);
    expect(new Set(summaries).size).toBe(1);
    expect(new Set(runs.map((run) => run.code)).size).toBe(1);
    expect(
      runs.map((run) =>
        JSON.stringify(
          passEntries(run, "indirectJump").map((entry) => [
            entry.verdict,
            entry.check,
            entry.code,
          ])
        )
      )
    ).toEqual(
      Array.from({ length: 3 }, () =>
        JSON.stringify(
          passEntries(firstOf(runs), "indirectJump").map((entry) => [
            entry.verdict,
            entry.check,
            entry.code,
          ])
        )
      )
    );
  });
});
