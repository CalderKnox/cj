import vm from "node:vm";

import { parse } from "@babel/parser";
import type { NodePath } from "@babel/traverse";
import traverseModule from "@babel/traverse";
import type * as t from "@babel/types";
import { cleanBundle } from "@cj/restore";
import { rebuildBundle } from "@cj/restore/rebuild.js";
import { isProgramCompletionPosition } from "@cj/restore/transformer/statement/completion-value.js";
import { deobfuscate } from "cj";
import { describe, expect, it } from "vitest";

const traverse = traverseModule;

/**
 * 观察脚本的完成值。`vm.runInNewContext` 返回脚本的 completion value，
 * 与宿主（eval / REPL）观察到的值一致；抛错时记录错误信息。
 */
function observe(code: string) {
  try {
    return {
      status: "normal",
      value: vm.runInNewContext(code, {}, { timeout: 1000 }),
    };
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
  } catch (error) {
    return {
      status: "throw",
      value: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * 每个条目都包含一段“声明 + 赋值”的 var 合并候选。`naive` 是把候选直接
 * 合并后的版本：其完成值必须与输入不同，才能证明该条目真的能捕获回归。
 */
const COMPLETION_CASES = [
  {
    id: "top-level trailing variable declaration",
    code: "var a; a = 1; var b;",
    naive: "var a = 1; var b;",
  },
  {
    id: "top-level trailing empty statement",
    code: "var a; a = 1; ;",
    naive: "var a = 1; ;",
  },
  {
    id: "top-level trailing function declaration",
    code: "var a; a = 1; function g() {}",
    naive: "var a = 1; function g() {}",
  },
  {
    id: "top-level trailing class declaration",
    code: "var a; a = 1; class C {}",
    naive: "var a = 1; class C {}",
  },
  {
    id: "top-level trailing debugger",
    code: "var a; a = 1; debugger;",
    naive: "var a = 1; debugger;",
  },
  {
    id: "top-level trailing empty block",
    code: "var a; a = 1; {}",
    naive: "var a = 1; {}",
  },
  { id: "block with trailing declaration", code: "{ var a; a = 1; var b; }" },
  { id: "nested blocks", code: "{{ var a; a = 1; var b; }}" },
  { id: "if consequent", code: "if (true) { var a; a = 1; var b; }" },
  { id: "if alternate", code: "if (false) {} else { var a; a = 1; var b; }" },
  { id: "if without else", code: "if (false) { var a; a = 1; var b; }" },
  { id: "if branch throws", code: "if (true) { var a; a = 1; throw 0; }" },
  {
    id: "while (one iteration)",
    code: "var i = 0; while (i++ < 1) { var a; a = 1; var b; }",
  },
  {
    id: "while (zero iterations)",
    code: "var i = 0; while (false) { var a; a = i; var b; }",
  },
  { id: "do-while", code: "do { var a; a = 1; var b; } while (false);" },
  {
    id: "do-while with break",
    code: "do { var a; a = 1; break; } while (true);",
  },
  {
    id: "for",
    code: "for (var i = 0; i < 1; i++) { var a; a = i; var b; }",
  },
  {
    id: "for (many iterations)",
    code: "for (var i = 0; i < 3; i++) { var a; a = i; var b; }",
  },
  {
    id: "for followed by declaration",
    code: "for (var i = 0; i < 1; i++) { var a; a = 1; } var c;",
  },
  { id: "for with break", code: "for (;;) { var a; a = 1; break; }" },
  {
    id: "for with continue",
    code: "for (var i = 0; i < 2; i++) { var a; a = 1; continue; }",
  },
  { id: "for-in", code: "for (var k in { x: 1 }) { var a; a = 1; var b; }" },
  { id: "for-of", code: "for (var v of [7]) { var a; a = 1; var b; }" },
  {
    id: "labeled break",
    code: "outer: for (;;) { var a; a = 1; break outer; }",
  },
  {
    id: "labeled continue",
    code: "outer: for (var i = 0; i < 2; i++) { var a; a = 1; continue outer; }",
  },
  {
    id: "switch as last statement",
    code: "switch (1) { case 1: var a; a = 1; }",
  },
  {
    id: "switch with trailing declaration",
    code: "switch (1) { case 1: var a; a = 1; var b; }",
  },
  {
    id: "switch with trailing empty statement",
    code: "switch (1) { case 1: var a; a = 1; ; }",
  },
  {
    id: "switch fallthrough into declaration",
    code: "switch (1) { case 1: var a; a = 1; case 2: var b; }",
  },
  {
    id: "switch fallthrough after break",
    code: "switch (1) { case 1: var a; a = 1; break; }",
  },
  {
    id: "switch default clause",
    code: "switch (2) { case 1: 0; default: var a; a = 1; var b; }",
  },
  {
    id: "switch followed by declaration",
    code: "switch (1) { case 1: var a; a = 1; } var c;",
  },
  {
    id: "try block with trailing declaration",
    code: "try { var a; a = 1; var b; } finally {}",
  },
  {
    id: "catch block with trailing declaration",
    code: "try { throw 0; } catch (e) { var a; a = 1; var b; }",
  },
  {
    id: "try block with catch",
    code: "try { var a; a = 1; var b; } catch (e) {}",
  },
  {
    id: "finally block (value is discarded)",
    code: "try { throw 0; } finally { var a; a = 1; var b; }",
  },
  {
    id: "finally overridden by normal finally",
    code: "try { var a; a = 1; } finally { 0; }",
  },
  {
    id: "finally abrupt throw",
    code: "try { var a; a = 1; } finally { throw 2; }",
  },
  {
    id: "try followed by declaration",
    code: "try { var a; a = 1; } finally {} var c;",
  },
  { id: "labeled block", code: "foo: { var a; a = 1; var b; }" },
  {
    id: "labeled declaration after assignment",
    code: "var a; a = 1; foo: var b;",
  },
  { id: "with block", code: "with ({}) { var a; a = 1; var b; }" },
  { id: "with statement after assignment", code: "var a; a = 1; with ({}) {}" },
  {
    id: "move-to-assignment: sequence tail",
    code: "var x; (0, x = 1); var y;",
    naive: "var x; 0; var x = 1; var y;",
  },
  {
    id: "move-to-assignment: nested block",
    code: "var x; { x = 1; var y; }",
    naive: "var x; { var x = 1; var y; }",
  },
  {
    id: "move-to-assignment: if consequent",
    code: "var x; if (true) { x = 1; var y; }",
    naive: "var x; if (true) { var x = 1; var y; }",
  },
  {
    id: "move-to-assignment: single-statement if",
    code: "var x; if (true) x = 1; var y;",
    naive: "var x; if (true) var x = 1; var y;",
  },
];

describe("script completion value", () => {
  it.each(COMPLETION_CASES)("preserves $id", ({ code, naive }) => {
    const input = observe(code);

    // 该条目确实是完成值敏感的：直接合并会改变宿主可见的完成值。
    if (naive) {
      expect(observe(naive)).not.toEqual(input);
    }

    const output = deobfuscate(code);
    expect(observe(output), `--- output ---\n${output}`).toEqual(input);

    const rebuilt = rebuildBundle(code);
    expect(rebuilt.audit.status).toBe("verified");
    expect(observe(rebuilt.code), `--- rebuilt ---\n${rebuilt.code}`).toEqual(
      input
    );
  });

  it("folds the create/assign pair when a later expression overwrites the value", () => {
    const output = deobfuscate("var a; a = 1; 0;");
    expect(output).toContain("var a = 1;");
    expect(observe(output)).toEqual(observe("var a; a = 1; 0;"));
  });

  it("folds when a later control statement overwrites with non-empty undefined", () => {
    const codes = [
      "var a; a = 1; if (false) {}",
      "var a; a = 1; var b; 0;",
      "var a; a = 1; function g() {} 0;",
    ];

    for (const code of codes) {
      const output = deobfuscate(code);
      expect(output, code).toContain("var a = 1;");
      expect(observe(output)).toEqual(observe(code));
    }
  });

  it("still moves a declaration when the sequence has trailing expressions", () => {
    const code = "var x; (x = 1, (function () {})()); var y;";
    const output = deobfuscate(code);
    expect(output).toContain("var x = 1;");
    expect(observe(output)).toEqual(observe(code));
  });

  it("still merges inside a function body", () => {
    const code = "function f() { var a; a = 1; var b; } f();";
    const output = deobfuscate(code);
    expect(output).toContain("var a = 1;");
    expect(observe(output)).toEqual(observe(code));
  });

  it("still merges inside arrow / method / getter bodies", () => {
    const codes = [
      "var f = () => { var a; a = 1; var b; return a; }; f();",
      "var o = { m() { var a; a = 1; var b; return a; } }; o.m();",
      "var o = { get x() { var a; a = 1; var b; return a; } }; o.x;",
      "class C { m() { var a; a = 1; var b; return a; } } new C().m();",
    ];

    for (const code of codes) {
      const output = deobfuscate(code);
      expect(output, code).toContain("var a = 1;");
      expect(observe(output)).toEqual(observe(code));
    }
  });

  it("still merges inside a class static block", () => {
    const code = "class C { static { var a; a = 1; var b; } }";
    const output = deobfuscate(code);
    expect(output).toContain("var a = 1;");
    expect(observe(output)).toEqual(observe(code));
  });

  it("allows merges in module source (no script completion value)", () => {
    const code = "var a; a = 1; var b;";
    const output = deobfuscate(code, { sourceType: "module" });
    expect(output).toContain("var a = 1;");

    const rebuilt = rebuildBundle(code, { sourceType: "module" });
    expect(rebuilt.audit.status).toBe("verified");
    expect(rebuilt.code).toContain("var a = 1;");
  });

  it("clean verifies a top-level declaration + assignment", async () => {
    const result = await cleanBundle("var a; a = 1;");

    expect(result.audit.status).toBe("verified");
    // SAFETY: this clean input never reverts, so the merged audit keeps the
    // restore equivalence evidence.
    const audit = result.audit as Extract<
      typeof result.audit,
      { equivalence: unknown }
    >;

    expect(audit.equivalence.status).toBe("equivalent");
    expect(observe(result.code)).toEqual({ status: "normal", value: 1 });
  }, 30_000);
});

/** 直接对守卫做位置判定，避免依赖某个 pass 是否恰好触发。 */
function guardFlags(
  code: string,
  options: { sourceType?: "script" | "module" | "unambiguous" } = {}
) {
  const ast = parse(code, {
    sourceType: options.sourceType ?? "unambiguous",
  });

  const flags: boolean[] = [];

  traverse(ast, {
    ExpressionStatement(path: NodePath<t.ExpressionStatement>) {
      if (path.node.expression.type === "AssignmentExpression") {
        flags.push(isProgramCompletionPosition(path));
      }
    },
  });

  return flags;
}

describe("completion guard position matrix", () => {
  it.each([
    ["top-level last statement", "var a; a = 1;", true],
    ["top-level followed by expression", "var a; a = 1; 0;", false],
    ["top-level followed by declaration", "var a; a = 1; var b;", true],
    ["top-level followed by function", "var a; a = 1; function g() {}", true],
    ["top-level followed by if", "var a; a = 1; if (false) {}", false],
    [
      "top-level followed by declaration then expression",
      "var a; a = 1; var b; 0;",
      false,
    ],
    [
      "top-level followed by function then expression",
      "var a; a = 1; function g() {} 0;",
      false,
    ],
    ["block followed by expression", "{ var a; a = 1; 0; } 0;", false],
    ["nested block", "{{ var a; a = 1; var b; }}", true],
    ["if consequent", "if (true) a = 1;", true],
    ["if alternate", "if (false) {} else a = 1;", true],
    ["while body", "while (true) a = 1;", true],
    ["for body", "for (;;) a = 1;", true],
    ["do-while body", "do a = 1; while (false);", true],
    ["for-in body", "for (var k in {}) a = 1;", true],
    ["for-of body", "for (var v of []) a = 1;", true],
    ["switch case", "switch (1) { case 1: a = 1; }", true],
    [
      "switch case trailing declaration",
      "switch (1) { case 1: a = 1; var b; }",
      true,
    ],
    ["try block", "try { a = 1; } finally {}", true],
    ["catch block", "try { throw 0; } catch (e) { a = 1; }", true],
    ["finally block", "try {} finally { a = 1; }", true],
    ["labeled statement", "foo: a = 1;", true],
    ["with statement", "with ({}) a = 1;", true],
    ["function body", "function f() { var a; a = 1; var b; }", false],
    ["function body last", "function f() { var a; a = 1; }", false],
    ["arrow body", "var f = () => { var a; a = 1; var b; };", false],
    [
      "class static block",
      "class C { static { var a; a = 1; var b; } }",
      false,
    ],
  ])("%s", (_label, code, expected) => {
    expect(guardFlags(code)).toEqual([expected]);
  });

  it("returns false for module programs", () => {
    expect(
      guardFlags("var a; a = 1; var b;", { sourceType: "module" })
    ).toEqual([false]);
  });
});
