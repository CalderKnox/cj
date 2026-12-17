import { parse } from "@babel/parser";
import traverse from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { hashJson } from "@cj/engine/hash.js";
import { deobfuscate } from "@cj/restore/deobfuscate.js";
import { buildContract, checkContract } from "@cj/restore/model/contract.js";
import type { ContractCheck } from "@cj/restore/model/contract.js";
import {
  createDecisionLog,
  recordDecision,
} from "@cj/restore/model/decision.js";
import type { DecisionInput, DecisionLog } from "@cj/restore/model/decision.js";
import { collectSandboxCandidates } from "@cj/restore/transformer/expression/execute-decoder.js";
import { isStaticInitializer } from "@cj/restore/transformer/expression/static-initializer.js";
import {
  collectCandidates,
  reduceVerified,
} from "@cj/restore/verified-reduction.js";
import { describe, expect, it } from "vitest";

function sandboxCandidates(code: string) {
  const ast = parse(code, { sourceType: "script" });
  let count = 0;

  traverse(ast, {
    Program(path: NodePath<t.Program>) {
      count = collectSandboxCandidates(path, 50_000, 50_000).length;
      path.stop();
    },
  });

  return count;
}

function expression(source: string) {
  const ast = parse(source, { sourceType: "script" });
  const statement = ast.program.body[0];

  if (!statement || !t.isExpressionStatement(statement)) {
    throw new Error("expected expression statement");
  }

  return statement.expression;
}

function parseScript(code: string) {
  return parse(code, {
    sourceType: "script",
    allowReturnOutsideFunction: true,
  });
}

function checkExportRemoval(before: string, after: string) {
  return checkContract(
    buildContract(parseScript(before), {
      internalBindings: { removed: ["secret"] },
    }),
    parseScript(after)
  );
}

function failureOf(result: ContractCheck) {
  if (result.failure === null) {
    throw new Error("expected a contract failure");
  }

  return result.failure;
}

function stubCandidate(code: string, label: string) {
  return collectCandidates(code).find(
    (candidate) =>
      candidate.kind === "stub-function-body" && candidate.label === label
  );
}

function decision(overrides: Partial<DecisionInput> = {}) {
  const base: DecisionInput = {
    pass: "test",
    kind: "statement",
    nodeType: "ExpressionStatement",
    start: 1,
    end: 2,
    ordinal: 0,
    verdict: "accept",
    check: "check",
    code: null,
    ...overrides,
  };

  return base;
}

function firstEntry(log: DecisionLog) {
  const entry = log.entries[0];

  if (!entry) {
    throw new Error("expected a recorded decision");
  }

  return entry;
}

describe("wave8 decoder deterministic builtins", () => {
  it("accepts exact-spec Math members and rejects transcendental or locale members", () => {
    for (const member of [
      "floor",
      "ceil",
      "abs",
      "max",
      "min",
      "imul",
      "clz32",
    ]) {
      const code = `function dec() { return Math.${member}(1, 2); } var out = dec();`;

      expect(sandboxCandidates(code), member).toBeGreaterThan(0);
    }

    for (const code of [
      "function dec() { return Math.sin(0); } var out = dec();",
      "function dec() { return Math.cos(0); } var out = dec();",
      'function dec() { return Math["pow"](2, 3); } var out = dec();',
      "function dec() { return Math.random(); } var out = dec();",
      'function dec(s) { return s.toLocaleLowerCase(); } var out = dec("A");',
      'function dec(s) { return s.toLocaleUpperCase(); } var out = dec("a");',
      'function dec(s) { return s.toLocaleString(); } var out = dec("a");',
      'function dec(s) { return s.localeCompare("b"); } var out = dec("a");',
    ]) {
      expect(sandboxCandidates(code), code).toBe(0);
    }
  });
});

describe("wave8 decoder helper parameter freshness", () => {
  it("rejects helper member writes on shared table arguments", () => {
    const code = `
      const TABLE = [1, 2];
      function helper(arr, i, v) { arr[i] = v; }
      function dec(i) { helper(TABLE, i, 9); return TABLE[i]; }
      var out = dec(0);
    `;

    expect(sandboxCandidates(code)).toBe(0);
  });

  it("allows helper member writes on fresh literal arguments", () => {
    const code = `
      function helper(arr, i, v) { arr[i] = v; return arr[i]; }
      function dec(i) { return helper([0, 0], i, 5); }
      var out = dec(0);
    `;
    const local = `
      function helper(arr, i, v) { arr[i] = v; return arr[i]; }
      function dec(i) { var arr = [0, 0]; return helper(arr, i, 5); }
      var out = dec(0);
    `;

    expect(sandboxCandidates(code)).toBeGreaterThan(0);
    expect(sandboxCandidates(local)).toBeGreaterThan(0);
  });

  it("preserves the arguments alias local allowance", () => {
    const code = `
      function dec() {
        var d = arguments;
        d[0] = "x";
        return d.length;
      }
      var out = dec();
    `;

    expect(sandboxCandidates(code)).toBeGreaterThan(0);
  });
});

describe("wave8 decoder function and Error provenance", () => {
  it("rejects function source and Error stack bypasses", () => {
    for (const code of [
      `
        function dec() {
          function inner(a) { return a; }
          var holder = { f: inner };
          return holder.f + "";
        }
        var out = dec();
      `,
      `
        function dec() {
          function inner(a) { return a; }
          var list = [];
          list.push(inner);
          return list[0].toString();
        }
        var out = dec();
      `,
      `
        function dec() {
          try {
            throw new Error("x");
          } catch (error) {
            var key = "stack";
            return error[key];
          }
        }
        var out = dec();
      `,
      `
        function dec() {
          function inner(a) { return a; }
          var alias;
          alias = inner;
          return alias.toString();
        }
        var out = dec();
      `,
      `
        function dec() {
          function inner(a) { return a; }
          var holder = {};
          holder.f = inner;
          return holder.f + "";
        }
        var out = dec();
      `,
      `
        function dec() {
          function inner(a) { return a; }
          var list = [];
          list[0] = inner;
          return list[0] + "";
        }
        var out = dec();
      `,
      `
        function dec() {
          var key = "stack";
          var error = new Error("x");
          return error[key];
        }
        var out = dec();
      `,
      `
        function dec() {
          var key = "stack";
          var holder = {};
          holder.error = new Error("x");
          return holder.error[key];
        }
        var out = dec();
      `,
      `
        function dec() {
          function inner(a) { return a; }
          var alias = inner;
          var key = "toString";
          return alias[key]();
        }
        var out = dec();
      `,
      `
        function dec() {
          return (function inner(a) { return a; }) + "";
        }
        var out = dec();
      `,
    ]) {
      expect(sandboxCandidates(code), code).toBe(0);
    }
  });

  it("keeps legitimate calls and static Error fields accepted", () => {
    for (const code of [
      `
        function dec() {
          function inner(a) { return a; }
          var alias = inner;
          return alias("x");
        }
        var out = dec();
      `,
      `
        function dec() {
          var error = new Error("x");
          return error.message;
        }
        var out = dec();
      `,
    ]) {
      expect(sandboxCandidates(code), code).toBeGreaterThan(0);
    }
  });
});

describe("wave8 static initializer this guard", () => {
  it("rejects this in merged let initializers", () => {
    expect(isStaticInitializer(expression("this"))).toBe(false);
    expect(isStaticInitializer(expression("typeof this"))).toBe(false);
    expect(isStaticInitializer(expression("({ value: this })"))).toBe(false);
  });

  it("keeps safe closures and literals static", () => {
    expect(isStaticInitializer(expression("() => this"))).toBe(true);
    expect(isStaticInitializer(expression("1 + 2"))).toBe(true);
  });

  it("does not merge a this assignment into let", () => {
    const input =
      "class B {} class D extends B { constructor() { let a; a = this; return a; } }";
    const output = deobfuscate(input);

    expect(output).toContain("let a;");
  });
});

describe("wave8 contract program binding kinds", () => {
  it("collects hoisted vars and block functions from the program scope", () => {
    const contract = buildContract(
      parseScript(
        "if (flag) var hoisted = 1; for (var i = 0; i < 1; i++) {} try { var caught = 2; } catch (error) {} { function blockFn() {} }"
      )
    );

    expect(contract.programBindings).toEqual([
      "blockFn",
      "caught",
      "hoisted",
      "i",
    ]);
  });

  it("rejects declaration-kind and global-property changes without a plan", () => {
    const letToVar = checkContract(
      buildContract(parseScript("let helper = 1;")),
      parseScript("var helper = 1;")
    );
    const varToLet = checkContract(
      buildContract(parseScript("var helper = 1;")),
      parseScript("let helper = 1;")
    );
    const letToConst = checkContract(
      buildContract(parseScript("let helper = 1;")),
      parseScript("const helper = 1;")
    );

    expect(letToVar.ok).toBe(false);
    expect(failureOf(letToVar).check).toBe("programBindings");
    expect(varToLet.ok).toBe(false);
    expect(letToConst.ok).toBe(false);
  });

  it("still accepts identical declaration kinds", () => {
    expect(
      checkContract(
        buildContract(parseScript("let helper = 1;")),
        parseScript("let helper = 2;")
      ).ok
    ).toBe(true);
  });
});

describe("wave8 contract CJS export safety", () => {
  it.each([
    [
      "bare defineProperty",
      'let secret = 1; Object.defineProperty(exports, "x", { value: secret });',
      'Object.defineProperty(exports, "x", { value: 1 });',
    ],
    [
      "Object.assign",
      "let secret = 1; Object.assign(exports, { x: secret });",
      "Object.assign(exports, { x: 1 });",
    ],
    [
      "exports alias",
      "let secret = 1; const e = exports; e.x = secret;",
      "const e = exports; e.x = 1;",
    ],
    [
      "value alias",
      "let secret = 1; const alias = secret; Object.assign(module.exports, { x: alias });",
      "const alias = 1; Object.assign(module.exports, { x: alias });",
    ],
    [
      "dynamic key",
      'let secret = 1; const key = "x"; Object.defineProperty(exports, key, { value: secret });',
      'const key = "x"; Object.defineProperty(exports, key, { value: 1 });',
    ],
    [
      "descriptor alias",
      'let secret = 1; const descriptor = { value: secret }; Object.defineProperty(exports, "x", descriptor);',
      'const descriptor = { value: 1 }; Object.defineProperty(exports, "x", descriptor);',
    ],
    [
      "computed exports member",
      'let secret = 1; const key = "x"; exports[key] = secret;',
      'const key = "x"; exports[key] = 1;',
    ],
  ])("marks %s as exported and refuses removal", (_name, before, after) => {
    const result = checkExportRemoval(before, after);

    expect(result.ok).toBe(false);
    expect(failureOf(result).reason).toBe("internal-binding-exported");
  });
});

describe("wave8 reduction observability hidden accessors", () => {
  it("tracks assignment object-literal accessors", () => {
    const code = `
      var sink = {};
      var holder;
      holder = {
        get trap() {
          Object.defineProperty(sink, "secret", { value: 1 });
          return 2;
        },
      };
      function wrapper() {
        const value = holder.trap;
        return value + 1;
      }
      wrapper();
      sink.visible = 1;
      "done";
    `;

    expect(stubCandidate(code, "wrapper")).toBeUndefined();
  });

  it("tracks returned object-literal accessors", () => {
    const code = `
      var sink = {};
      function makeHolder() {
        return {
          get trap() {
            Object.defineProperty(sink, "secret", { value: 1 });
            return 2;
          },
        };
      }
      var holder = makeHolder();
      function wrapper() {
        const value = holder.trap;
        return value + 1;
      }
      wrapper();
      sink.visible = 1;
      "done";
    `;

    expect(stubCandidate(code, "wrapper")).toBeUndefined();
  });

  it("tracks computed object-literal accessor keys", () => {
    const code = `
      var sink = {};
      var key = "trap";
      var holder = {
        get [key]() {
          Object.defineProperty(sink, "secret", { value: 1 });
          return 2;
        },
      };
      function wrapper() {
        const value = holder.trap;
        return value + 1;
      }
      wrapper();
      sink.visible = 1;
      "done";
    `;

    expect(stubCandidate(code, "wrapper")).toBeUndefined();
  });

  it("rejects unresolvedHiddenCall candidates when hidden writes exist", async () => {
    const code = `
      var sink = {};
      var helpers = {
        install: function () {
          Object.defineProperty(sink, "secret", { value: 42 });
          return 0;
        },
        run: function () {
          return 1;
        },
      };
      function wrapper(api) {
        const value = api.run();
        return value + 1;
      }
      wrapper(helpers);
      sink.visible = 1;
      "done";
    `;
    const log = createDecisionLog();
    const result = await reduceVerified(code, {
      original: code,
      decisions: log,
    });

    expect(result.audit.attempts).not.toContainEqual(
      expect.objectContaining({
        kind: "stub-function-body",
        label: "wrapper",
        status: "accepted",
      })
    );
    expect(log.entries).toContainEqual(
      expect.objectContaining({
        kind: "stub-function-body",
        verdict: "reject",
        code: "unresolved-hidden-effect",
      })
    );
  });
});

describe("wave8 decision evidence hashes and conflicts", () => {
  it("derives the evidence hash from evidence and normalizes mismatches", () => {
    const derived = `sha256:${hashJson({ reason: { nested: 1 } })}`;
    const log = createDecisionLog();

    recordDecision(log, decision({ evidence: { reason: { nested: 1 } } }));

    expect(firstEntry(log).evidenceHash).toBe(derived);

    const mismatched = createDecisionLog();

    recordDecision(
      mismatched,
      decision({
        evidence: { reason: { nested: 1 } },
        evidenceHash: `sha256:${"a".repeat(64)}`,
      })
    );

    expect(firstEntry(mismatched).evidenceHash).toBe(derived);
  });

  it("merges same-verdict evidence conflicts deterministically", () => {
    const first = createDecisionLog();
    const second = createDecisionLog();
    const left = decision({
      check: "a",
      code: "one",
      evidence: { x: 1 },
    });
    const right = decision({
      check: "b",
      code: "two",
      evidence: { y: 2 },
    });

    recordDecision(first, left);
    recordDecision(first, right);
    recordDecision(second, right);
    recordDecision(second, left);

    expect(first.entries).toEqual(second.entries);
    expect(first.conflicts).toBeGreaterThan(0);
    expect(firstEntry(first).evidence).toEqual({ x: 1, y: 2 });
    expect(firstEntry(first).evidenceHash).toBe(
      `sha256:${hashJson({ x: 1, y: 2 })}`
    );
  });
});
