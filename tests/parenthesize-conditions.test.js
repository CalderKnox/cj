import vm from "node:vm";

import { describe, expect, it } from "vitest";

import { deobfuscate } from "../src/index.js";
import { rebuildBundle } from "../src/restore/rebuild.js";

function run(code) {
  return vm.runInNewContext(code, {}, { timeout: 1000 });
}

describe("parenthesize conditions", () => {
  it("restores explicit parens around an assignment used as an if test", () => {
    const code = `
      var e;
      function f() { return 1; }
      if ((e = f())) { e; }
    `;

    const output = deobfuscate(code);

    expect(output).toMatch(/if \(\(e = [^)]+\)\)/);
    expect(run(output)).toBe(1);
  });

  it("covers while / do-while / for / conditional tests", () => {
    const whileCode = "var e; while ((e = 0)) { break; } e;";
    const forCode = "var e; for (; (e = 1); ) { break; } e;";
    const ternaryCode = "var e; var x = (e = 1) ? 2 : 3; [e, x];";

    expect(deobfuscate(whileCode)).toContain("while ((e = 0))");
    expect(deobfuscate(forCode)).toContain("for (; (e = 1);)");
    expect(deobfuscate(ternaryCode)).toContain("(e = 1) ?");
  });

  it("also protects assignments that were not explicitly parenthesized", () => {
    const code = "var e; if (e = 1) { e; }";
    const output = deobfuscate(code);

    expect(output).toContain("if ((e = 1))");
    expect(run(output)).toBe(1);
  });

  it("is idempotent and stable under a second pipeline round", () => {
    const code = "var e; if ((e = 1)) { e; }";
    const once = deobfuscate(code);
    const twice = deobfuscate(once);

    expect(twice).toBe(once);
  });

  it("applies to rebuilt output as well", () => {
    const code = "var e; function f() { return 1; } if ((e = f())) { e; }";
    const result = rebuildBundle(code);

    expect(result.audit.status).toBe("verified");
    expect(result.code).toMatch(/if \(\(e = [^)]+\)\)/);
  });

  it("leaves non-assignment tests untouched", () => {
    expect(deobfuscate("var x = 1; if (x) { x; }")).not.toContain("(x)");
  });
});
