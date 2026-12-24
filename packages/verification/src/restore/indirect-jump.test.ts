import { parse } from "@babel/parser";
import traverse from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import {
  JUMP_CODES,
  JUMP_REASONS,
  resolveIndirectJump,
} from "@cj/restore/transformer/control-flow/indirect-jump.js";
import type {
  JumpFacts,
  JumpVariant,
  LoopNode,
} from "@cj/restore/transformer/control-flow/indirect-jump/guards.js";
import type { IndirectJumpResolution } from "@cj/restore/transformer/control-flow/indirect-jump/index.js";
import { describe, expect, it } from "vitest";

import {
  generateIndirectJumpCase,
  INDIRECT_JUMP_VARIANTS,
} from "../reconstruction/generator.js";

interface LoopPathHolder {
  path: NodePath<LoopNode> | null;
}

function loopPathOf(code: string) {
  const ast = parse(code, { sourceType: "script" });
  const holder: LoopPathHolder = { path: null };

  traverse(ast, {
    "WhileStatement|ForStatement"(path) {
      holder.path = path;
      path.stop();
    },
  });

  return holder.path;
}

/**
 * 把可空路径收敛为 resolver 的参数类型。调用方只在“夹具必然含循环”或
 * 有意覆盖 MISSING_PATH 分支时使用。
 */
function assumeLoopPath(path: NodePath<LoopNode> | null) {
  // SAFETY: the resolver handles a runtime `null` path as MISSING_PATH; the
  // assertion only restores its public parameter type.
  return path as NodePath<LoopNode>;
}

function resolve(code: string, facts: JumpFacts = {}) {
  // SAFETY: every resolved fixture contains a loop; the resolver also handles
  // a missing path explicitly (covered by its own test).
  return resolveIndirectJump(assumeLoopPath(loopPathOf(code)), {
    snapshotId: "test:1",
    ...facts,
  });
}

function resolveVariant(name: string, seed = 11) {
  const index = INDIRECT_JUMP_VARIANTS.findIndex(
    (variant) => variant.name === name
  );

  expect(index).toBeGreaterThanOrEqual(0);

  const testCase = generateIndirectJumpCase({ seed, index });

  return resolve(testCase.obfuscated);
}

function expectReject(
  resolution: IndirectJumpResolution,
  reason: string,
  code: string
) {
  expect(resolution.ok).toBe(false);

  if (resolution.ok) {
    throw new Error("expected a rejected indirect jump resolution");
  }

  expect(resolution.reason).toBe(reason);
  expect(resolution.target).toBeNull();
  expect(resolution.evidence.code).toBe(code);

  expect(() => JSON.stringify(resolution.evidence)).not.toThrow();
}

function expectAccept(
  resolution: IndirectJumpResolution,
  variant: JumpVariant
) {
  expect(resolution.ok).toBe(true);

  if (!resolution.ok) {
    throw new Error("expected an accepted indirect jump resolution");
  }

  const { target } = resolution;

  expect(target.variant).toBe(variant);
  expect(resolution.evidence.stage).toBe("resolved");
  expect(Array.isArray(target.statements)).toBe(true);
  expect(target.statements.length).toBeGreaterThan(0);

  expect(() => JSON.stringify(resolution.evidence)).not.toThrow();

  return target;
}

describe("indirect jump resolver: accept", () => {
  it("resolves a transition table with state = J[state]", () => {
    const result = resolve(`
      function run() {
        const J = [1, 2, 3];
        var s = 0;
        while (true) {
          switch (s) {
            case 0: log.push("a"); s = J[s]; continue;
            case 1: log.push("b"); s = J[s]; continue;
            case 2: return "done";
          }
        }
      }
    `);

    const target = expectAccept(result, "transition-table");

    expect(target.entryKey).toBe("n:0");
    expect(target.cases.list).toEqual([
      { key: "n:0", kind: "jump", targets: ["n:1"] },
      { key: "n:1", kind: "jump", targets: ["n:2"] },
      { key: "n:2", kind: "terminal", targets: [] },
    ]);
    expect(result.evidence.transitionCount).toBe(2);
  });

  it("resolves a selector table with switch (J[state])", () => {
    const result = resolve(`
      function run() {
        const J = [1, 2, 3];
        var s = 0;
        while (true) {
          switch (J[s]) {
            case 1: log.push("a"); s = 1; continue;
            case 2: log.push("b"); s = 2; continue;
            case 3: return "done";
          }
        }
      }
    `);

    const target = expectAccept(result, "selector-table");

    expect(target.entryKey).toBe("n:1");
    expect(target.cases.list).toEqual([
      { key: "n:1", kind: "jump", targets: ["n:2"] },
      { key: "n:2", kind: "jump", targets: ["n:3"] },
      { key: "n:3", kind: "terminal", targets: [] },
    ]);
  });

  it("projects the entry through the table and evaluates state arithmetic", () => {
    const result = resolve(`
      function run() {
        const J = [2, 3];
        var s = 1;
        while (true) {
          switch (J[s - 1]) {
            case 2: log.push("a"); s = 2; continue;
            case 3: return "done";
          }
        }
      }
    `);

    const target = expectAccept(result, "selector-table");

    expect(target.entryKey).toBe("n:2");
    expect(result.evidence.entryProjected).toBe(false);
    expect(result.evidence.checks).not.toContain("entry-projected");
  });

  it("accepts an object literal jump table", () => {
    const result = resolve(`
      function run() {
        const J = { 0: 1, 1: 2, 2: 3 };
        var s = 0;
        ${linearLoop}
      }
    `);

    expectAccept(result, "selector-table");

    expect(result.evidence.tableEntries).toBe(3);
  });

  it("accepts an infinite for loop with an init state", () => {
    const result = resolve(`
      function run() {
        const J = [1, 2];
        for (var s = 0;;) {
          switch (J[s]) {
            case 1: s = 1; continue;
            case 2: return "done";
          }
        }
      }
    `);

    const target = expectAccept(result, "selector-table");

    expect(target.entryKey).toBe("n:1");
  });
});

const linearLoop = `while (true) {
          switch (J[s]) {
            case 1: s = 1; continue;
            case 2: s = 2; continue;
            case 3: return "done";
          }
        }`;

function tableDispatcher(setup: string) {
  return `
      function run() {
        ${setup}
        var s = 0;
        ${linearLoop}
      }
    `;
}

describe("indirect jump resolver: loop and state guards", () => {
  for (const { title, source, reason, code } of [
    {
      title: "refuses a loop that is not a truthy infinite loop",
      source: `
      function run() {
        const J = [1, 2, 3];
        var s = 0;
        while (s < 10) {
          switch (J[s]) {
            case 1: s = 1; continue;
            case 2: return "done";
          }
        }
      }
    `,
      reason: JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      code: JUMP_CODES.UNSUPPORTED_LOOP,
    },
    {
      title: "refuses a plain direct dispatcher (not indirect)",
      source: `
      function run() {
        var s = 0;
        while (true) {
          switch (s) {
            case 0: s = 1; continue;
            case 1: return "done";
          }
        }
      }
    `,
      reason: JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      code: JUMP_CODES.NOT_INDIRECT,
    },
    {
      title: "refuses a state variable read outside the dispatcher",
      source: `
      function run() {
        const J = [1, 2, 3];
        var s = 0;
        ${linearLoop}
        log.push(s);
      }
    `,
      reason: JUMP_REASONS.DYNAMIC_WRITE,
      code: JUMP_CODES.STATE_EXTERNAL_READ,
    },
    {
      title: "refuses a state variable written after the dispatcher",
      source: `
      function run() {
        const J = [1, 2, 3];
        var s = 0;
        ${linearLoop}
        s = 5;
      }
    `,
      reason: JUMP_REASONS.DYNAMIC_WRITE,
      code: JUMP_CODES.STATE_EXTERNAL_WRITE,
    },
    {
      title: "refuses multiple state definitions before the loop",
      source: `
      function run(flag) {
        const J = [1, 2, 3];
        var s = 0;
        if (flag) s = 1;
        ${linearLoop}
      }
    `,
      reason: JUMP_REASONS.MULTIPLE_REACHING_DEFINITIONS,
      code: JUMP_CODES.STATE_MULTIPLE_DEFINITIONS,
    },
    {
      title: "refuses an entry state that cannot be proven",
      source: `
      function run() {
        const J = [1, 2, 3];
        var s;
        ${linearLoop}
      }
    `,
      reason: JUMP_REASONS.UNINITIALIZED,
      code: JUMP_CODES.ENTRY_NOT_PROVABLE,
    },
  ]) {
    it(title, () => {
      expectReject(resolve(source), reason, code);
    });
  }
});

describe("indirect jump resolver: state binding guards", () => {
  it("refuses a reassigned const state binding", () => {
    const result = resolve(`
      function run() {
        const J = [1, 2, 3];
        const s = 0;
        while (true) {
          switch (J[s]) {
            case 1: log.push("a"); s = 1; continue;
            case 2: return "done";
          }
        }
      }
    `);

    expectReject(
      result,
      JUMP_REASONS.MUTABLE_BINDING,
      JUMP_CODES.STATE_BINDING_REASSIGNED
    );
  });

  it("accepts a const state binding with no assignments", () => {
    const result = resolve(`
      function run() {
        const J = [1];
        const s = 0;
        while (true) {
          switch (J[s]) {
            case 1: return "done";
          }
        }
      }
    `);

    expectAccept(result, "selector-table");
  });

  it("refuses a script-global var state binding without alias writes", () => {
    const result = resolve(`
      var s = 0;
      const J = [1, 2];
      while (true) {
        switch (J[s]) {
          case 1: s = 1; continue;
          case 2: throw new Error("done");
        }
      }
    `);

    expectReject(
      result,
      JUMP_REASONS.MUTABLE_BINDING,
      JUMP_CODES.GLOBAL_ALIAS_WRITE
    );
  });

  it("refuses a script-global for-init var state binding", () => {
    const result = resolve(`
      var J = [1, 2];
      for (var s = 0;;) {
        switch (J[s]) {
          case 1: throw new Error("a");
          case 2: throw new Error("b");
        }
      }
    `);

    expectReject(
      result,
      JUMP_REASONS.MUTABLE_BINDING,
      JUMP_CODES.GLOBAL_ALIAS_WRITE
    );
  });
});

describe("indirect jump resolver: table guards", () => {
  it("refuses a reassigned table binding", () => {
    const result = resolve(
      tableDispatcher(`let J = [1, 2, 3];
        J = [1, 2, 3];`)
    );

    expectReject(
      result,
      JUMP_REASONS.MUTABLE_BINDING,
      JUMP_CODES.TABLE_REASSIGNED
    );
  });

  it("refuses an alias chain deeper than the limit", () => {
    const aliases = Array.from(
      { length: 9 },
      (_, index) => `const J${index + 1} = J${index};`
    ).join(" ");

    const result = resolve(`
      function run() {
        const J0 = [1, 2, 3];
        ${aliases}
        var s = 0;
        while (true) {
          switch (J9[s]) {
            case 1: s = 1; continue;
            case 2: s = 2; continue;
            case 3: return "done";
          }
        }
      }
    `);

    expectReject(result, JUMP_REASONS.MUTABLE_BINDING, JUMP_CODES.ALIAS_DEPTH);
  });

  for (const { title, source, reason, code } of [
    {
      title: "refuses a table mutated by a method call",
      source: tableDispatcher(`const J = [1, 2, 3];
        J.push(4);`),
      reason: JUMP_REASONS.DYNAMIC_WRITE,
      code: JUMP_CODES.TABLE_MUTATED,
    },
    {
      title: "refuses a table that escapes through a call argument",
      source: tableDispatcher(`const J = [1, 2, 3];
        consume(J);`),
      reason: JUMP_REASONS.IDENTITY_ESCAPE,
      code: JUMP_CODES.TABLE_ESCAPED,
    },
    {
      title: "refuses an object table with an accessor",
      source: tableDispatcher(
        `const J = { 0: 1, get 1() { return 2; }, 2: 3 };`
      ),
      reason: JUMP_REASONS.GETTER_OR_PROXY,
      code: JUMP_CODES.ACCESSOR,
    },
    {
      title: "refuses a Proxy table",
      source: tableDispatcher(`const J = new Proxy([1, 2, 3], {});`),
      reason: JUMP_REASONS.GETTER_OR_PROXY,
      code: JUMP_CODES.PROXY,
    },
    {
      title: "refuses a sparse array table without hole observations",
      source: tableDispatcher(`const J = [1, , 3];`),
      reason: JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      code: JUMP_CODES.SPARSE_TABLE,
    },
    {
      title: "refuses a table with a non-primitive value",
      source: tableDispatcher(`const J = [1, { x: 2 }, 3];`),
      reason: JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      code: JUMP_CODES.NON_PRIMITIVE_TABLE_VALUE,
    },
    {
      title: "refuses an unbound table reference",
      source: `
      function run() {
        var s = 0;
        while (true) {
          switch (J[s]) {
            case 1: s = 1; continue;
            case 2: return "done";
          }
        }
      }
    `,
      reason: JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      code: JUMP_CODES.UNBOUND_TABLE,
    },
    {
      title: "refuses two different tables in one dispatcher",
      source: `
      function run() {
        const J = [1, 2, 3];
        const K = [1, 2, 3];
        var s = 0;
        while (true) {
          switch (s) {
            case 0: s = J[s]; continue;
            case 1: s = K[s]; continue;
            case 2: return "done";
          }
        }
      }
    `,
      reason: JUMP_REASONS.MULTIPLE_REACHING_DEFINITIONS,
      code: JUMP_CODES.MULTIPLE_TABLES,
    },
  ]) {
    it(title, () => {
      expectReject(resolve(source), reason, code);
    });
  }

  it("refuses a script-global var table binding without alias writes", () => {
    const result = resolve(`
      var J = [1, 2];
      function run() {
        var s = 0;
        while (true) {
          switch (J[s]) {
            case 1: s = 1; continue;
            case 2: return "done";
          }
        }
      }
    `);

    expectReject(
      result,
      JUMP_REASONS.MUTABLE_BINDING,
      JUMP_CODES.GLOBAL_ALIAS_WRITE
    );
  });

  it("refuses a table alias whose script-global root has no alias writes", () => {
    const result = resolve(`
      var J = [1, 2];
      function run() {
        const U = J;
        var s = 0;
        while (true) {
          switch (U[s]) {
            case 1: s = 1; continue;
            case 2: return "done";
          }
        }
      }
    `);

    expectReject(
      result,
      JUMP_REASONS.MUTABLE_BINDING,
      JUMP_CODES.GLOBAL_ALIAS_WRITE
    );
  });

  it("refuses a table declared after the dispatcher may run", () => {
    const result = resolve(`
      function run() {
        var s = 0;
        while (true) {
          switch (J[s]) {
            case 1: s = 1; continue;
            case 2: return "done";
          }
        }
      }
      run();
      const J = [1, 2];
    `);

    expectReject(
      result,
      JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      JUMP_CODES.UNSAFE_TABLE
    );
  });

  it("accepts a script-global const table initialized before the call", () => {
    const result = resolve(`
      const J = [1, 2];
      function run() {
        var s = 0;
        while (true) {
          switch (J[s]) {
            case 1: s = 1; continue;
            case 2: return "done";
          }
        }
      }
      run();
    `);

    expectAccept(result, "selector-table");
  });
});

describe("indirect jump resolver: index, case, graph and budget guards", () => {
  for (const { title, source, reason, code } of [
    {
      title: "refuses a dynamic call index",
      source: `
      function run() {
        const J = [1, 2, 3];
        var s = 0;
        while (true) {
          switch (s) {
            case 0: s = J[f()]; continue;
            case 1: return "done";
          }
        }
      }
    `,
      reason: JUMP_REASONS.SIDE_EFFECTFUL_KEY,
      code: JUMP_CODES.CALL_INDEX,
    },
    {
      title: "refuses an update expression index",
      source: `
      function run() {
        const J = [1, 2, 3];
        var s = 0;
        while (true) {
          switch (s) {
            case 0: s = J[s++]; continue;
            case 1: return "done";
          }
        }
      }
    `,
      reason: JUMP_REASONS.SIDE_EFFECTFUL_KEY,
      code: JUMP_CODES.ASSIGNMENT_INDEX,
    },
    {
      title: "refuses an unsafe case body",
      source: `
      function run() {
        const J = [1, 2, 3];
        var s = 0;
        while (true) {
          switch (J[s]) {
            case 1: let x = 1; s = 1; continue;
            case 2: s = 2; continue;
            case 3: return "done";
          }
        }
      }
    `,
      reason: JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      code: JUMP_CODES.UNSAFE_CASE_BODY,
    },
    {
      title: "refuses a falling-through case",
      source: `
      function run() {
        const J = [1, 2, 3];
        var s = 0;
        while (true) {
          switch (J[s]) {
            case 1: log.push("a");
            case 2: s = 2; continue;
            case 3: return "done";
          }
        }
      }
    `,
      reason: JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      code: JUMP_CODES.FALLTHROUGH,
    },
  ]) {
    it(title, () => {
      expectReject(resolve(source), reason, code);
    });
  }

  it("refuses a table larger than the configured budget", () => {
    const result = resolve(
      `
        function run() {
          const J = [1, 2, 3];
          var s = 0;
          while (true) {
            switch (J[s]) {
              case 1: s = 1; continue;
              case 2: s = 2; continue;
              case 3: return "done";
            }
          }
        }
      `,
      { budgets: { maxTableEntries: 2 } }
    );

    expectReject(result, JUMP_REASONS.BUDGET, JUMP_CODES.BUDGET_EXHAUSTED);
  });
});

describe("indirect jump resolver: dynamic scope", () => {
  for (const { title, source, reason, code } of [
    {
      title: "refuses direct eval",
      source: tableDispatcher(`eval("var x = 1");
        const J = [1, 2, 3];`),
      reason: JUMP_REASONS.DYNAMIC_SCOPE,
      code: JUMP_CODES.DIRECT_EVAL,
    },
    {
      title: "refuses a dispatcher inside with",
      source: `
      function run(scope) {
        const J = [1, 2, 3];
        var s = 0;
        with (scope) {
          while (true) {
            switch (J[s]) {
              case 1: s = 1; continue;
              case 2: s = 2; continue;
              case 3: return "done";
            }
          }
        }
      }
    `,
      reason: JUMP_REASONS.DYNAMIC_SCOPE,
      code: JUMP_CODES.WITH_STATEMENT,
    },
    {
      title: "refuses the Function constructor",
      source: `
      var J = [1, 2];
      Function("J[0] = 2")();
      function run() {
        var s = 0;
        while (true) {
          switch (J[s]) {
            case 1: s = 1; continue;
            case 2: return "done";
          }
        }
      }
    `,
      reason: JUMP_REASONS.DYNAMIC_SCOPE,
      code: JUMP_CODES.FUNCTION_CONSTRUCTOR,
    },
    {
      title: "refuses indirect eval",
      source: `
      var J = [1, 2];
      (0, eval)("J[0] = 2");
      function run() {
        var s = 0;
        while (true) {
          switch (J[s]) {
            case 1: s = 1; continue;
            case 2: return "done";
          }
        }
      }
    `,
      reason: JUMP_REASONS.DYNAMIC_SCOPE,
      code: JUMP_CODES.FUNCTION_CONSTRUCTOR,
    },
  ]) {
    it(title, () => {
      expectReject(resolve(source), reason, code);
    });
  }
});

describe("indirect jump resolver: script global alias writes", () => {
  for (const { title, source, reason, code } of [
    {
      title: "refuses a table binding written through globalThis",
      source: `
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
    `,
      reason: JUMP_REASONS.MUTABLE_BINDING,
      code: JUMP_CODES.GLOBAL_ALIAS_WRITE,
    },
    {
      title: "refuses a state binding written through globalThis",
      source: `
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
    `,
      reason: JUMP_REASONS.MUTABLE_BINDING,
      code: JUMP_CODES.GLOBAL_ALIAS_WRITE,
    },
    {
      title: "refuses a table alias whose root is written through globalThis",
      source: `
      var J = [1, 2];
      globalThis.J = [2, 1];
      function run() {
        const U = J;
        var s = 0;
        while (true) {
          switch (U[s]) {
            case 1: s = 1; continue;
            case 2: return "done";
          }
        }
      }
    `,
      reason: JUMP_REASONS.MUTABLE_BINDING,
      code: JUMP_CODES.GLOBAL_ALIAS_WRITE,
    },
  ]) {
    it(title, () => {
      expectReject(resolve(source), reason, code);
    });
  }
});

describe("indirect jump resolver: P2-C corpus alignment", () => {
  it("reconstructs diamond-through-table branches without throwing", () => {
    const result = resolveVariant("diamond-through-table");
    const target = expectAccept(result, "selector-table");

    expect(target.cases.list.some((entry) => entry.kind === "branch")).toBe(
      true
    );
    expect(
      target.statements.some((statement) => statement.type === "IfStatement")
    ).toBe(true);
  });

  it("maps a dynamic call index to side-effectful-key / call-index", () => {
    const result = resolveVariant("refuse-dynamic-index");

    expectReject(
      result,
      JUMP_REASONS.SIDE_EFFECTFUL_KEY,
      JUMP_CODES.CALL_INDEX
    );
  });

  it("treats a single conditional entry write as unprovable, not multiple defs", () => {
    const result = resolveVariant("refuse-uninitialized-entry");

    expectReject(
      result,
      JUMP_REASONS.UNINITIALIZED,
      JUMP_CODES.ENTRY_NOT_PROVABLE
    );
  });

  it("exposes entryProjected so accept code maps only for entry-through-table", () => {
    const linear = resolveVariant("selector-table-linear");
    const entryThrough = resolveVariant("entry-through-table");
    const transition = resolveVariant("transition-table-linear");

    expectAccept(linear, "selector-table");

    expect(linear.evidence.entryProjected).toBe(false);
    expect(linear.evidence.checks).not.toContain("entry-projected");

    expectAccept(entryThrough, "selector-table");

    expect(entryThrough.evidence.entryProjected).toBe(true);
    expect(entryThrough.evidence.checks).toContain("entry-projected");

    expectAccept(transition, "transition-table");

    expect(transition.evidence.entryProjected).toBe(false);
    expect(transition.evidence.checks).not.toContain("entry-projected");
  });
});

describe("indirect jump resolver: determinism and shape", () => {
  it("returns the same target, reason and evidence for the same input", () => {
    const code = `
      function run() {
        const J = [1, 2, 3];
        var s = 0;
        while (true) {
          switch (s) {
            case 0: s = J[s]; continue;
            case 1: s = J[s]; continue;
            case 2: return "done";
          }
        }
      }
    `;

    const first = resolve(code);
    const second = resolve(code);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);

    if (!first.ok || !second.ok) {
      throw new Error("expected deterministic accepted resolutions");
    }

    expect(first.reason).toBe(second.reason);
    expect(first.evidence).toEqual(second.evidence);
    expect(first.target.entryKey).toBe(second.target.entryKey);
    expect(first.target.cases).toEqual(second.target.cases);

    expect(JSON.stringify(first.target.cases)).toBe(
      JSON.stringify(second.target.cases)
    );
  });

  it("returns a stable refusal when the path is missing", () => {
    // SAFETY: an empty program has no loop, so the assertion yields the `null`
    // the resolver expects for its MISSING_PATH branch.
    const result = resolveIndirectJump(assumeLoopPath(loopPathOf("")), {});

    expectReject(
      result,
      JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      JUMP_CODES.MISSING_PATH
    );
  });

  it("keeps evidence JSON-only on accepts", () => {
    const result = resolve(`
      function run() {
        const J = [1, 2, 3];
        var s = 0;
        ${linearLoop}
      }
    `);

    expectAccept(result, "selector-table");

    const evidence = JSON.parse(JSON.stringify(result.evidence));

    expect(evidence).toEqual(result.evidence);
    expect(evidence.snapshotId).toBeTypeOf("string");
    expect(Array.isArray(evidence.checks)).toBe(true);
  });
});
