import vm from "node:vm";

import { EFFECT_CATEGORIES } from "@cj/analysis/effect-model.js";
import { rebuildBundle } from "@cj/restore/rebuild.js";
import { describe, expect, it } from "vitest";

import { SEMANTIC_CASES } from "./fixtures.js";
import { expectSameBehavior } from "./helpers.js";

const squeeze = (code: string) => code.replaceAll(/\s+/g, " ").trim();

const required: <T>(value: T | undefined, label: string) => T = (
  value,
  label
) => {
  if (value === undefined) {
    throw new Error(`missing ${label}`);
  }

  return value;
};

describe("adversarial: every kept construct survives rebuild", () => {
  it.each(SEMANTIC_CASES)("$id", (testCase) => {
    const result = rebuildBundle(testCase.code);
    const output = squeeze(result.code);

    for (const needle of testCase.keep ?? []) {
      expect(
        output,
        `expected keep ${needle}\n--- output ---\n${output}`
      ).toContain(needle);
    }

    for (const needle of testCase.drop ?? []) {
      expect(
        output,
        `expected drop ${needle}\n--- output ---\n${output}`
      ).not.toContain(needle);
    }

    expectSameBehavior(testCase.code, result.code, testCase.id);
  });
});

describe("adversarial: effect categories are independently guarded", () => {
  it("read: getter access in an expression statement is not pure", () => {
    const input =
      '(function () { var log = []; var o = { get x() { log.push("g"); return 1; } }; o.x; return log.length; })();';

    const result = rebuildBundle(input);

    expect(squeeze(result.code)).toContain("o.x");
  });

  it("call: a discarded call is still executed", () => {
    const input =
      "(function () { var n = 0; (function () { n++; })(); return n; })();";

    const result = rebuildBundle(input);
    expectSameBehavior(input, result.code, "call/discarded");

    expect(result.code).toContain("n++");
  });

  it("write: assignment expression statement is kept", () => {
    const input = "(function () { var n = 0; n = 1; return n; })();";
    const result = rebuildBundle(input);

    expect(squeeze(result.code)).toContain("n = 1");
  });

  it("control: throw / return / break ordering is preserved", () => {
    const input =
      '(function () { var log = []; for (var i = 0; i < 2; i++) { try { if (i === 0) continue; log.push("x"); } finally { log.push("f"); } } return log.join(","); })();';

    const result = rebuildBundle(input);
    expectSameBehavior(input, result.code, "control/ordering");
  });

  it("bind: destructuring declarations are never treated as pure", () => {
    const input =
      '(function () { var log = []; var { x } = { get x() { log.push("g"); return 1; } }; var [y] = [log.push("i")]; return log.length; })();';

    const result = rebuildBundle(input);
    const output = squeeze(result.code);

    expectSameBehavior(input, result.code, "bind/destructuring-getter");

    expect(output).toContain("get x()");
    expect(result.audit.refusals.map((entry) => entry.code)).toContain(
      "destructuring-declaration"
    );
  });

  it("bind: duplicate function declarations keep last-wins semantics", () => {
    const input =
      "(function () { function f() { return 1; } var x = f(); function f() { return 2; } return x; })();";

    const result = rebuildBundle(input);
    expectSameBehavior(input, result.code, "bind/duplicate");

    expect(squeeze(result.code)).toContain("return 2");
  });

  it("bind: unreachable var hoisting survives", () => {
    const input =
      "(function () { if (false) { var x = 1; } return typeof x + '#' + x; })();";

    const result = rebuildBundle(input);
    expectSameBehavior(input, result.code, "bind/hoisted-var");

    expect(squeeze(result.code)).toContain("if (false)");
  });

  it("module: import/export clauses are byte-identical in structure", () => {
    const input =
      "import def, { a as b } from 'm'; export { b }; export * from 'n'; export const c = 1;";

    const result = rebuildBundle(input, { sourceType: "module" });
    const output = squeeze(result.code);

    expect(output).toContain('import def, { a as b } from "m"');
    expect(output).toContain("export { b }");
    expect(output).toContain('export * from "n"');
    expect(result.audit.contract.moduleLinkage).toBe("pass");
  });

  it("async: await / yield expressions are never folded or dropped", () => {
    const input =
      "(function () { async function f() { await 1; return 2; } function* g() { yield 3; } return typeof f + typeof g; })();";

    const result = rebuildBundle(input);
    const output = squeeze(result.code);

    expect(output).toContain("await 1");
    expect(output).toContain("yield 3");
  });

  it("env: calls to host APIs are reported and kept", () => {
    const input =
      "(function () { return Math.random() + Number(setTimeout); })();";

    const result = rebuildBundle(input);

    expect(squeeze(result.code)).toContain("Math.random()");
    expect(result.audit.effects.atoms.env).toBeGreaterThanOrEqual(2);
  });

  it("meta: direct eval disables structural rewriting", () => {
    const input =
      '(function () { var x = 1; eval("x = 2"); var unused; 0; return x; })();';

    const result = rebuildBundle(input);
    const output = squeeze(result.code);

    expect(output).toContain("var unused");
    expect(output).toContain("0;");
    expect(result.audit.refusals.map((entry) => entry.code)).toContain(
      "direct-eval"
    );
    expect(result.audit.transforms.deadBindingRemoval).toBe(0);
  });

  it("meta: with statement disables structural rewriting", () => {
    const input =
      "(function (o) { var unused; with (o) { return x; } })({ x: 1 });";

    const result = rebuildBundle(input);
    const output = squeeze(result.code);

    expect(output).toContain("with (o)");
    expect(output).toContain("var unused");
    expect(result.audit.refusals.map((entry) => entry.code)).toContain(
      "with-statement"
    );
  });

  it("meta: Function.prototype.toString observations are declared unverifiable", () => {
    const input =
      "(function () { var unused; return (function () { return 1; }).toString(); })();";

    const result = rebuildBundle(input);

    expect(result.audit.limitations).toContain("source-text-introspection");
    // 仍然可以删除，因为删除本身有证明；只是“与真实浏览器逐字节一致”不可证。
    expect(result.audit.status).toBe("verified");
  });

  it("directive: a prologue blocker is never removed alone", () => {
    const input =
      '(function () { ("x"); "use strict"; return typeof this; })();';

    const result = rebuildBundle(input);
    const output = squeeze(result.code);

    // 允许两者都保留，或两者都删除；禁止只删 blocker 而让 "use strict"
    // 变成真正的 directive（那会改变 this 的语义）。
    expect(output.includes('"use strict"') && !output.includes('0, "x"')).toBe(
      false
    );

    expectSameBehavior(input, result.code, "directive/parenthesized");
  });

  it("completion: top-level statements are never removed", () => {
    const input = '1; "x"; void 0;';
    const result = rebuildBundle(input);
    const output = squeeze(result.code);

    expect(output).toBe('1; "x"; void 0;');
    expect(result.audit.transforms.pureStatementRemoval).toBe(0);
  });

  it("TDZ: typeof a lexical binding is not treated as pure", () => {
    const input =
      "(function () { var out; try { typeof x; } catch (e) { out = e.name; } let x = 1; return out; })();";

    const result = rebuildBundle(input);

    expect(squeeze(result.code)).toContain("typeof x");

    expectSameBehavior(input, result.code, "tdz/typeof");
  });

  it("annexB: block-level function declarations are never hoisted away", () => {
    const input =
      "(function () { var out; if (false) { function f() {} } try { out = typeof f + '#' + f; } catch (e) { out = e.name; } return out; })();";

    const result = rebuildBundle(input);

    expect(squeeze(result.code)).toContain("function f");

    expectSameBehavior(input, result.code, "annexb/function");
  });
});

describe("adversarial: deletion guards are recorded and behavior-preserving", () => {
  const GUARDED = [
    [
      "destructuring-declaration",
      '(function () { var log = []; var { x } = { get x() { log.push("g"); return 1; } }; return log.length; })();',
    ],
    ["annex-b-function", "(function () { { function f() {} } return 1; })();"],
    [
      "hoisted-binding-in-branch",
      "(function () { var a; if (false) a = 1; return typeof a + '#' + String(a); })();",
    ],
    [
      "for-head-binding",
      "(function () { for (var i = 0; ; ) break; return 1; })();",
    ],
    [
      "effectful-initializer",
      "(function () { var calls = 0; var unused = (function () { calls++; })(); return calls; })();",
    ],
    [
      "class-declaration",
      "(function () { var marker = 0; class C { static { marker = 1; } } return marker; })();",
    ],
    [
      "direct-eval",
      '(function () { var x = 1; eval("x = 2"); var unused; 0; return x; })();',
    ],
    [
      "with-statement",
      "(function (o) { var unused; with (o) { return x; } })({ x: 1 });",
    ],
  ];

  it.each(GUARDED)("records refusal %s", (code, input) => {
    const result = rebuildBundle(input);
    const refusal = result.audit.refusals.find((entry) => entry.code === code);

    expect(refusal, `missing refusal ${code}`).toBeDefined();

    if (!refusal) {
      throw new Error(`missing refusal ${code}`);
    }

    expect(EFFECT_CATEGORIES).toContain(refusal.category);
    expect(refusal.reason).toBeTypeOf("string");
    expect(refusal.reason.length).toBeGreaterThan(0);

    expectSameBehavior(input, result.code, code);
  });

  it.each([
    [
      "direct-eval",
      '(function () { var x = 1; eval("x = 2"); var unused; 0; return x; })();',
    ],
    [
      "with-statement",
      "(function (o) { var unused; 0; with (o) { return x; } })({ x: 1 });",
    ],
  ])("disables every structural transform for %s", (code, input) => {
    const result = rebuildBundle(input);

    expect(result.audit.transforms).toEqual({
      pureStatementRemoval: 0,
      deadBranchFold: 0,
      deadBindingRemoval: 0,
    });
    expect(result.audit.refusals.map((entry) => entry.code)).toContain(code);

    expectSameBehavior(input, result.code, code);
  });

  it("dead-branch guard inspects the branch root, not only descendants", () => {
    // declaration merge moves `var a` into the dead branch as the branch root:
    // (function(){ var a; if (false) a = 1; }) → if (false) var a = 1;
    const input =
      "(function () { var a; if (false) { a = 1; } return typeof a + '#' + String(a); })();";

    const result = rebuildBundle(input);
    const codes = result.audit.refusals.map((entry) => entry.code);

    expect(codes).toContain("hoisted-binding-in-branch");
    expect(squeeze(result.code)).toContain("if (false)");

    expectSameBehavior(input, result.code, "dead-branch/merged-var-root");
  });

  it("keeps class static blocks and fields", () => {
    const input =
      '(function () { var log = []; class C { static a = log.push("field"); static { log.push("block"); } } return log.join(","); })();';

    const result = rebuildBundle(input);

    expect(squeeze(result.code)).toContain("static");

    expectSameBehavior(input, result.code, "class/static-effects");
  });

  it("removes typeof of an initialized var binding but keeps unbound typeof", () => {
    const safe =
      "(function () { var initialized; typeof initialized; return 1; })();";

    const safeResult = rebuildBundle(safe, {
      transforms: { es6Syntax: false },
    });

    expect(squeeze(safeResult.code)).not.toContain("typeof initialized");

    expectSameBehavior(safe, safeResult.code, "read/typeof-var-removable");

    // 未绑定标识符可能命中 globalThis 上的访问器属性；删除会丢掉 getter 调用。
    const risky =
      '(function () { Object.defineProperty(globalThis, "__cj_typeof_getter", { get: function () { console.log("G"); return 1; }, configurable: true }); function probe() { typeof __cj_typeof_getter; } probe(); delete globalThis.__cj_typeof_getter; return 1; })();';

    const riskyResult = rebuildBundle(risky);

    expect(squeeze(riskyResult.code)).toContain("typeof __cj_typeof_getter");

    const { before, after } = expectSameBehavior(
      risky,
      riskyResult.code,
      "read/unbound-typeof"
    );

    expect(after.logs).toEqual(before.logs);
    expect(before.logs.length).toBeGreaterThan(0);
  });
});

describe("adversarial: audit proofs and refusals are complete", () => {
  it("every proof carries id / guard / effect / status / laws / count", () => {
    const result = rebuildBundle(
      '(function () { var unused; 0; if (false) { log.push("dead"); } return 1; })();'
    );

    const { proofs } = result.audit;
    const ids = new Set();

    expect(proofs).toHaveLength(3);

    for (const proof of proofs) {
      expect(proof.id).toBeTypeOf("string");
      expect(proof.guard).toBeTypeOf("string");
      expect(EFFECT_CATEGORIES).toContain(proof.effect);
      expect(proof.status).toBe("pass");
      expect(Number.isInteger(proof.count)).toBe(true);
      expect(Array.isArray(proof.laws)).toBe(true);
      expect(proof.laws.length).toBeGreaterThan(0);

      ids.add(proof.id);
    }

    expect([...ids].sort()).toEqual([
      "dead-binding-removal",
      "dead-branch-fold",
      "pure-statement-removal",
    ]);

    const byId = Object.fromEntries(proofs.map((proof) => [proof.id, proof]));

    expect(byId["pure-statement-removal"]).toMatchObject({
      guard: "no-observable-effect",
      effect: "none",
      laws: ["L1a-effect-order", "L1b-effect-count"],
    });
    expect(byId["dead-branch-fold"]).toMatchObject({
      guard: "constant-test-no-hoisting",
      effect: "control",
      laws: ["L2a-branch-true", "L2b-branch-false"],
    });
    expect(byId["dead-binding-removal"]).toMatchObject({
      guard: "unreferenced-binding-pure-init",
      effect: "bind",
      laws: ["L3-read-closure"],
    });

    // proof.count 必须与 audit.transforms 的计数一致，不能只写“已证明”。
    expect(
      required(byId["pure-statement-removal"], "pure-statement-removal").count
    ).toBe(result.audit.transforms.pureStatementRemoval);
    expect(required(byId["dead-branch-fold"], "dead-branch-fold").count).toBe(
      result.audit.transforms.deadBranchFold
    );
    expect(
      required(byId["dead-binding-removal"], "dead-binding-removal").count
    ).toBe(result.audit.transforms.deadBindingRemoval);
  });

  it("refusals are unique, structured and JSON-safe", () => {
    const input =
      "(function () { var { x } = { get x() { return 1; } }; if (false) { var a = 1; } return typeof a; })();";

    const result = rebuildBundle(input);
    const codes = result.audit.refusals.map((entry) => entry.code);

    expect(codes).toContain("destructuring-declaration");
    expect(codes).toContain("hoisted-binding-in-branch");
    expect(new Set(codes).size).toBe(codes.length);

    expect(() => JSON.stringify(result.audit.refusals)).not.toThrow();

    for (const entry of result.audit.refusals) {
      expect(Object.keys(entry).sort()).toEqual(["category", "code", "reason"]);
      expect(EFFECT_CATEGORIES).toContain(entry.category);
    }
  });

  // Regression for the delete-target fold: substituting a binding into a
  // `delete` target changes `delete a` (false for a declared var) into
  // `delete 1` (true). The evaluator now refuses to fold the delete argument.
  it("does not constant-fold a delete target", () => {
    const input =
      '(function () { var a = 1; var x = delete a; return x + "#" + typeof a; })();';

    const result = rebuildBundle(input);
    expectSameBehavior(input, result.code, "delete-target");
  });
});

/** 观察脚本完成值（宿主可见），抛错时记录错误信息。 */
function observeCompletion(code: string) {
  try {
    return {
      status: "normal",
      value: vm.runInNewContext(code, {}, { timeout: 1000 }),
    };
  } catch (error) {
    return {
      status: "throw",
      value: String(error instanceof Error ? error.message : error),
    };
  }
}

describe("adversarial: rebuild preserves the script completion value", () => {
  const COMPLETION_CASES: readonly (readonly [string, string])[] = [
    ["top-level trailing declaration", "var a; a = 1; var b;"],
    ["top-level trailing empty statement", "var a; a = 1; ;"],
    ["top-level trailing function", "var a; a = 1; function g() {}"],
    ["top-level trailing class", "var a; a = 1; class C {}"],
    ["block trailing declaration", "{ var a; a = 1; var b; }"],
    ["nested blocks", "{{ var a; a = 1; var b; }}"],
    ["if consequent", "if (true) { var a; a = 1; var b; }"],
    ["while body", "var i = 0; while (i++ < 1) { var a; a = 1; var b; }"],
    ["do-while body", "do { var a; a = 1; var b; } while (false);"],
    ["for body", "for (var i = 0; i < 1; i++) { var a; a = i; var b; }"],
    ["for-in body", "for (var k in { x: 1 }) { var a; a = 1; var b; }"],
    ["for-of body", "for (var v of [7]) { var a; a = 1; var b; }"],
    [
      "loop followed by declaration",
      "for (var i = 0; i < 1; i++) { var a; a = 1; } var c;",
    ],
    ["labeled break", "outer: for (;;) { var a; a = 1; break outer; }"],
    [
      "switch trailing declaration",
      "switch (1) { case 1: var a; a = 1; var b; }",
    ],
    [
      "switch fallthrough",
      "switch (1) { case 1: var a; a = 1; case 2: var b; }",
    ],
    ["try block", "try { var a; a = 1; var b; } finally {}"],
    ["catch block", "try { throw 0; } catch (e) { var a; a = 1; var b; }"],
    ["labeled block", "foo: { var a; a = 1; var b; }"],
    ["with block", "with ({}) { var a; a = 1; var b; }"],
  ];

  it.each(COMPLETION_CASES)("%s", (_label, code) => {
    const result = rebuildBundle(code);

    expect(result.audit.status).toBe("verified");
    expect(
      observeCompletion(result.code),
      `--- rebuilt ---\n${result.code}`
    ).toEqual(observeCompletion(code));
  });

  it("still merges inside a function body", () => {
    const code = "function f() { var a; a = 1; var b; } f();";
    const result = rebuildBundle(code);

    expect(result.audit.status).toBe("verified");
    expect(observeCompletion(result.code)).toEqual(observeCompletion(code));
  });

  it("still merges inside a class static block", () => {
    const code = "class C { static { var a; a = 1; var b; } }";
    const result = rebuildBundle(code);

    expect(result.audit.status).toBe("verified");
    expect(observeCompletion(result.code)).toEqual(observeCompletion(code));
  });

  it("allows merges in module source (no script completion value)", () => {
    const result = rebuildBundle("var a; a = 1; var b;", {
      sourceType: "module",
    });

    expect(result.audit.status).toBe("verified");
    expect(result.code).toContain("var a = 1;");
  });
});
