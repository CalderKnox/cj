import {
  executeConcolically,
  normalizeConcolicInputs,
} from "@cj/analysis/symbolic-concolic.js";
import { executeSymbolically } from "@cj/analysis/symbolic.js";
import { describe, expect, it } from "vitest";

import { buildFixture, findFunction, firstNodeOfKind } from "./helpers.js";

/** 断言夹具值存在并返回它。 */
function requireValue<T>(value: T | null | undefined, label: string) {
  if (value === null || value === undefined) {
    throw new Error(`missing ${label}`);
  }

  return value;
}

/** 运行时输入域包含 null（null 归一化为“无输入”）。 */
type NullableConcolicInput =
  | Parameters<typeof normalizeConcolicInputs>[0]
  | null;

// SAFETY: the implementation already treats a falsy value as "no inputs" and
// returns null; this only admits the null case in the type.
const normalizeInputs = normalizeConcolicInputs as (
  value: NullableConcolicInput
) => ReturnType<typeof normalizeConcolicInputs>;

describe(normalizeConcolicInputs, () => {
  it("accepts positional and structured inputs", () => {
    expect(normalizeConcolicInputs([1, 2])).toEqual({
      args: [1, 2],
      globals: {},
    });
    expect(
      normalizeConcolicInputs({ args: [1], globals: { flag: true } })
    ).toEqual({
      args: [1],
      globals: { flag: true },
    });
    expect(normalizeConcolicInputs({})).toBeNull();
    expect(normalizeInputs(null)).toBeNull();
  });
});

describe(executeConcolically, () => {
  it("collapses a parameter branch into the seeded concrete path", () => {
    const fixture = buildFixture(
      "function f(x) { if (x) { return 1; } return 2; }"
    );

    const cfg = requireValue(findFunction(fixture.functions, "f"), "f CFG");
    const test = requireValue(firstNodeOfKind(cfg, "test"), "test node");

    const truthy = executeConcolically(cfg, { inputs: { args: [true] } });
    expect(truthy.available).toBe(true);
    expect(truthy.feasiblePaths).toBe(1);
    expect(truthy.branches).toEqual([{ nodeId: test.id, taken: "true" }]);
    expect(truthy.complete).toBe(true);

    const falsy = executeConcolically(cfg, { inputs: { args: [false] } });
    expect(falsy.branches).toEqual([{ nodeId: test.id, taken: "false" }]);
  });

  it("seeds program globals", () => {
    const fixture = buildFixture("if (flag) { a = 1; } else { a = 2; }");
    const test = requireValue(
      firstNodeOfKind(fixture.program, "test"),
      "test node"
    );

    const result = executeConcolically(fixture.program, {
      inputs: { globals: { flag: true } },
    });

    expect(result.available).toBe(true);
    expect(result.branches).toEqual([{ nodeId: test.id, taken: "true" }]);
  });

  it("applies parameter defaults when the seeded value is undefined", () => {
    const fixture = buildFixture(
      "function f(x = 5) { if (x === 5) { return 1; } return 2; }"
    );

    const cfg = requireValue(findFunction(fixture.functions, "f"), "f CFG");
    const test = requireValue(firstNodeOfKind(cfg, "test"), "test node");

    const result = executeConcolically(cfg, { inputs: { args: [undefined] } });
    expect(result.available).toBe(true);
    expect(result.branches).toEqual([{ nodeId: test.id, taken: "true" }]);
  });

  it("reports unavailability instead of claiming evidence without inputs", () => {
    const fixture = buildFixture("function f(x) { return x; }");
    const cfg = requireValue(findFunction(fixture.functions, "f"), "f CFG");
    const result = executeConcolically(cfg, {});

    expect(result.available).toBe(false);
    expect(result.complete).toBe(false);
    expect(result.limitations).toContain("concolic-no-inputs");
  });

  it("is deterministic across runs", () => {
    const fixture = buildFixture(
      "function f(x) { if (x > 1) { return 1; } return 0; }"
    );

    const cfg = requireValue(findFunction(fixture.functions, "f"), "f CFG");
    const options = { inputs: { args: [2] } };

    expect(JSON.stringify(executeConcolically(cfg, options))).toBe(
      JSON.stringify(executeConcolically(cfg, options))
    );
  });
});

describe("symbolic precision and call boundaries", () => {
  it("binds a declaration initializer to its symbolic value", () => {
    const fixture = buildFixture(
      "function f() { var flag = true; if (flag) { return 1; } return 2; }"
    );

    const cfg = requireValue(findFunction(fixture.functions, "f"), "f CFG");
    const test = requireValue(firstNodeOfKind(cfg, "test"), "test node");
    const result = executeSymbolically(cfg);

    expect(result.prunedBranches).toEqual([
      expect.objectContaining({
        nodeId: test.id,
        taken: "false",
        reason: "constant-test",
      }),
    ]);
    expect(
      result.paths.every(
        (path) => !path.branches.some((branch) => branch.taken === "false")
      )
    ).toBe(true);
  });

  it("invalidates a binding written by a closure after a call", () => {
    const fixture = buildFixture(`
      function f() {
        let x = 1;
        function mutate() { x = 2; }
        mutate();
        if (x === 1) { return "one"; }
        return "other";
      }
    `);

    const cfg = requireValue(findFunction(fixture.functions, "f"), "f CFG");
    const result = executeSymbolically(cfg);
    const tests = cfg.nodes.filter((node) => node.kind === "test");
    const firstTest = requireValue(tests[0], "first test node");

    // 调用后 x 不再是常量 1，因此 x === 1 的两个方向都必须保留。
    expect(
      result.prunedBranches.some((entry) => entry.nodeId === firstTest.id)
    ).toBe(false);
    expect(result.limitations).toContain("call-may-mutate-captured");
  });

  it("keeps precision when a nested function only reads the binding", () => {
    const fixture = buildFixture(`
      function f() {
        let x = 1;
        function read() { return x; }
        read();
        if (x === 1) { return "one"; }
        return "other";
      }
    `);

    const cfg = requireValue(findFunction(fixture.functions, "f"), "f CFG");
    const result = executeSymbolically(cfg);
    const tests = cfg.nodes.filter((node) => node.kind === "test");
    const firstTest = requireValue(tests[0], "first test node");

    expect(result.prunedBranches).toContainEqual(
      expect.objectContaining({ nodeId: firstTest.id, taken: "false" })
    );
  });

  it("does not fold object properties after a member write", () => {
    const fixture = buildFixture(`
      function f() {
        var table = { a: 1 };
        table.a = 2;
        if (table.a === 1) { return "one"; }
        return "other";
      }
    `);

    const cfg = requireValue(findFunction(fixture.functions, "f"), "f CFG");
    const result = executeSymbolically(cfg);
    const test = requireValue(firstNodeOfKind(cfg, "test"), "test node");

    expect(
      result.prunedBranches.some((entry) => entry.nodeId === test.id)
    ).toBe(false);
  });

  it("does not fold object properties across aliases", () => {
    const fixture = buildFixture(`
      function f() {
        var a = { x: 1 };
        var b = a;
        b.x = 2;
        if (a.x === 1) { return "one"; }
        return "other";
      }
    `);

    const cfg = requireValue(findFunction(fixture.functions, "f"), "f CFG");
    const result = executeSymbolically(cfg);
    const test = requireValue(firstNodeOfKind(cfg, "test"), "test node");

    expect(
      result.prunedBranches.some((entry) => entry.nodeId === test.id)
    ).toBe(false);
  });

  it("treats getters as opaque rather than constant properties", () => {
    const fixture = buildFixture(`
      function f() {
        var o = { get a() { return 0; } };
        if (o.a) { return "truthy"; }
        return "falsy";
      }
    `);

    const cfg = requireValue(findFunction(fixture.functions, "f"), "f CFG");
    const result = executeSymbolically(cfg);
    const test = requireValue(firstNodeOfKind(cfg, "test"), "test node");

    expect(
      result.prunedBranches.some((entry) => entry.nodeId === test.id)
    ).toBe(false);
  });
});
