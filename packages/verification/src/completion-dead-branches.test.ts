import vm from "node:vm";

import { cleanBundle } from "@cj/restore";
import { rebuildBundle } from "@cj/restore/rebuild.js";
import { deobfuscate } from "cj";
import { describe, expect, it } from "vitest";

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
    // SAFETY: this clean input never reverts, so the merged audit keeps the
    // restore equivalence evidence.
    const audit = result.audit as Extract<
      typeof result.audit,
      { equivalence: unknown }
    >;

    expect(audit.equivalence.status).toBe("equivalent");
    expect(observe(result.code)).toEqual(
      observe("var a; a = 1; if (false) {}")
    );
  }, 30_000);
});
