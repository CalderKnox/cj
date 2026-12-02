import vm from "node:vm";

import { describe, expect, it } from "vitest";

import { deobfuscate } from "../src/index.js";

function normalize(code) {
  return code.replaceAll(/\s+/g, " ").trim();
}

function transform(code) {
  return normalize(deobfuscate(code));
}

function execute(code) {
  try {
    return { ok: true, value: vm.runInNewContext(code) };
  } catch (error) {
    return { ok: false, error: error.name };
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
