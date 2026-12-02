import vm from "node:vm";

import { describe, expect, it } from "vitest";

import { deobfuscate } from "../src/index.js";
import { cleanBundle } from "../src/restore/index.js";
import { rebuildBundle } from "../src/restore/rebuild.js";

function observe(code) {
  try {
    return {
      status: "normal",
      value: vm.runInNewContext(code, {}, { timeout: 1000 }),
    };
  } catch (error) {
    return { status: "throw", value: String(error?.message ?? error) };
  }
}

describe("dead branch folding and script completion values", () => {
  const cases = [
    "var a; a = 1; if (false) {}",
    "var a; a = 1; if (true) {}",
    "var a; a = 1; if (true) { 1; }",
    "1; if (false) {}",
    "var a; a = 1; if (false) {} 0;",
    "var a; a = 1; if (false) {} var b;",
    "var i = 0; for (; i < 1;) { i++; var a; a = 1; if (true) break; }",
    "var i = 0; while (i++ < 1) { var a; a = 1; if (true) continue; }",
  ];

  it.each(cases)("preserves the completion value of %s", (code) => {
    const input = observe(code);
    expect(observe(deobfuscate(code))).toEqual(input);

    const rebuilt = rebuildBundle(code);
    expect(rebuilt.audit.status).toBe("verified");
    expect(observe(rebuilt.code)).toEqual(input);
  });

  it("clean verifies a completion-sensitive empty branch", async () => {
    const result = await cleanBundle("var a; a = 1; if (false) {}");

    expect(result.audit.status).toBe("verified");
    expect(result.audit.equivalence.status).toBe("equivalent");
    expect(observe(result.code)).toEqual(
      observe("var a; a = 1; if (false) {}")
    );
  }, 30_000);
});
