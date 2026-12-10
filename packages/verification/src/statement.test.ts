import vm from "node:vm";

import { deobfuscate } from "cj";
import { describe, expect, it } from "vitest";

function normalize(code: string) {
  return code.replaceAll(/\s+/g, " ").trim();
}

function transform(code: string) {
  return normalize(deobfuscate(code));
}

function execute(code: string) {
  try {
    return { ok: true, value: vm.runInNewContext(code) };
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
  } catch (error) {
    // SAFETY: vm.runInNewContext throws Error instances.
    return { ok: false, error: (error as Error).name };
  }
}

describe("expression statements to if", () => {
  it("converts && and || in statement position", () => {
    expect(transform("a && b(); 0;")).toBe("if (a) b(); 0;");
    expect(transform("a || b(); 0;")).toBe("if (!a) b(); 0;");
  });

  it("converts ternaries to if / else", () => {
    expect(transform("c ? a() : b(); 0;")).toBe("if (c) a();else b(); 0;");
  });

  it("keeps the left operand's short-circuit value in the test", () => {
    expect(transform("a() && b(); 0;")).toBe("if (a()) b(); 0;");
    expect(transform("a() || b(); 0;")).toBe("if (!a()) b(); 0;");
    expect(transform("a.b ? c() : d(); 0;")).toBe("if (a.b) c();else d(); 0;");
  });

  it("recursively converts branches", () => {
    expect(transform("a && (b ? c() : d()); 0;")).toBe(
      "if (a) if (b) c();else d(); 0;"
    );
    expect(transform("a ? b || c() : d(); 0;")).toBe(
      "if (a) { if (!b) c(); } else d(); 0;"
    );
  });

  it("adds braces when a nested if would capture the else", () => {
    expect(transform("a ? b && c() : d(); 0;")).toBe(
      "if (a) { if (b) c(); } else d(); 0;"
    );
    expect(transform("if (x) a && b(); else c(); 0;")).toBe(
      "if (x) { if (a) b(); } else c(); 0;"
    );
  });

  it("splits comma expressions while keeping evaluation order", () => {
    expect(transform("a(), b && c(), d();")).toBe("a(); if (b) c(); d();");
    expect(transform("a(), b ? c() : d(), e();")).toBe(
      "a(); if (b) c();else d(); e();"
    );
  });

  it("does not convert when the value is used", () => {
    expect(transform("var x = a && b;")).toBe("var x = a && b;");
    expect(transform("x = a ? b : c;")).toBe("x = a ? b : c;");
    expect(transform("function f(a, b) { return a && b; }")).toBe(
      "function f(a, b) { return a && b; }"
    );
  });

  it("leaves nullish coalescing unchanged", () => {
    expect(transform("a ?? b();")).toBe("a ?? b();");
  });

  it("skips the rewrite when direct eval can observe completion values", () => {
    expect(transform('eval("x"); a && b();')).toBe('eval("x"); a && b();');
    expect(transform('eval("x"); c ? a() : b();')).toBe(
      'eval("x"); c ? a() : b();'
    );
  });

  it("preserves a parenthesized prologue string when splitting", () => {
    const code = '"use strict"; ("use strict", a());';
    const output = transform(code);
    expect(output).toBe('"use strict"; "use strict", a();');
    expect(execute(output)).toEqual(execute(code));
  });

  it("may split a leading string once the prologue has ended", () => {
    expect(transform('a(); ("use strict", b && c()); 0;')).toBe(
      'a(); "use strict"; if (b) c(); 0;'
    );
  });

  it("matches runtime behavior for side effects and branch order", () => {
    const cases = [
      `
        var log = [];
        var a = 0, b = 1;
        a && log.push("a-and");
        b && log.push("b-and");
        a || log.push("a-or");
        b || log.push("b-or");
        (a ? log.push("a-true") : log.push("a-false"));
        (b ? log.push("b-true") : log.push("b-false"));
        log.join(",");
      `,
      `
        var log = [];
        function t(name, value) { log.push(name); return value; }
        t("left", false) && t("right", true);
        t("left2", true) || t("right2", true);
        t("test", true) ? t("consequent", 1) : t("alternate", 2);
        log.join(",");
      `,
      `
        var log = [];
        var pick = true;
        pick && (log.push("a"), log.push("b"));
        pick ? (log.push("c"), log.push("d")) : log.push("e");
        log.join(",");
      `,
    ];

    for (const code of cases) {
      expect(execute(deobfuscate(code))).toEqual(execute(code));
    }
  });
});

describe("drop unused catch bindings", () => {
  it("removes an unused catch parameter", () => {
    expect(transform("try { a(); } catch (error) { b(); }")).toBe(
      "try { a(); } catch { b(); }"
    );
  });

  it("keeps used, written or destructured catch parameters", () => {
    for (const code of [
      "try { a(); } catch (error) { b(error); }",
      "try { a(); } catch (error) { error = 1; b(); }",
      "try { a(); } catch ({ message }) { b(); }",
    ]) {
      expect(transform(code)).toContain("catch");
      expect(transform(code)).not.toContain("catch {");
    }
  });

  it("keeps the parameter when the body redeclares it with var or function", () => {
    for (const code of [
      "function f() { try { throw 7; } catch (e) { var e = 5; } return e; }",
      "try { a(); } catch (e) { var e; b(); }",
      "try { a(); } catch (e) { for (var e in obj) b(); }",
      "try { a(); } catch (e) { var { x: e } = obj; b(); }",
    ]) {
      expect(transform(code)).toContain("catch (e)");
    }

    const code =
      "(function () { var e = 1; try { throw 2; } catch (e) { var e = 5; } return e; })()";
    expect(execute(transform(code))).toEqual(execute(code));
  });

  it("still removes the parameter when only a nested function redeclares it", () => {
    const output = transform(
      "try { a(); } catch (e) { function f() { var e; } b(); }"
    );
    expect(output).not.toContain("catch (e)");
  });

  it("keeps the parameter when a closure captures it", () => {
    const code =
      "try { a(); } catch (error) { var f = function () { return error; }; }";
    expect(transform(code)).toContain("catch (error)");
  });

  it("skips programs with direct eval or with", () => {
    for (const code of [
      'try { a(); } catch (error) { eval("error"); }',
      "with (obj) { try { a(); } catch (error) { b(); } }",
    ]) {
      expect(transform(code)).toContain("catch (error)");
    }
  });
});
