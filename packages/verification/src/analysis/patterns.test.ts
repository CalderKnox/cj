import { scanPatterns } from "@cj/analysis/patterns.js";
import { describe, expect, it } from "vitest";

import { buildFixture } from "./helpers.js";

/** 取 fixture 的 Program 路径；Program CFG 的根路径必定是 Program。 */
function programPathOf(fixture: ReturnType<typeof buildFixture>) {
  const path = fixture.program.path;

  if (!path?.isProgram()) {
    throw new Error("fixture has no Program path");
  }

  return path;
}

const CODE = `
  function run() {
    eval("1");
    new Function("return 1");
    with (window) { x = 1; }
    Array.prototype.fill = function () {};
    Reflect.set(target, "a", 1);
    child_process.exec("id");
    if (/(a+)+$/.test(input)) { debugger; }
    try { work(); } catch (error) {}
  }
`;

describe(scanPatterns, () => {
  it("finds the known static patterns", () => {
    const fixture = buildFixture(CODE);
    const result = scanPatterns(programPathOf(fixture), {
      programCFG: fixture,
    });
    const codes = new Set<string>(result.findings.map((entry) => entry.code));

    for (const code of [
      "pattern/dynamic-code",
      "pattern/prototype-mutation",
      "pattern/reflective-mutation",
      "pattern/dangerous-call",
      "pattern/regex-dos",
      "pattern/debugger",
      "pattern/empty-catch",
    ]) {
      expect(codes.has(code), code).toBe(true);
    }

    expect(result.complete).toBe(true);
    expect(result.findings.every((entry) => Number.isInteger(entry.line))).toBe(
      true
    );
  });

  it("attaches CFG node ids when a site matches", () => {
    const fixture = buildFixture(CODE);
    const result = scanPatterns(programPathOf(fixture), {
      programCFG: fixture,
    });
    const dynamic = result.findings.find(
      (entry) => entry.code === "pattern/dynamic-code"
    );

    if (!dynamic) {
      throw new Error("fixture has no dynamic-code finding");
    }

    expect(dynamic.nodeId === null || Number.isInteger(dynamic.nodeId)).toBe(
      true
    );
  });

  it("honours the finding budget and is deterministic", () => {
    const fixture = buildFixture(CODE);
    const bounded = scanPatterns(programPathOf(fixture), {
      programCFG: fixture,
      maxFindings: 1,
    });
    const first = scanPatterns(programPathOf(fixture), { programCFG: fixture });
    const second = scanPatterns(programPathOf(fixture), {
      programCFG: fixture,
    });

    expect(bounded.findings).toHaveLength(1);
    expect(bounded.truncated).toBe(true);
    expect(bounded.limitations).toContain("pattern-budget");
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
  });

  it("rejects non-Program input", () => {
    expect(() => scanPatterns(null)).toThrow(TypeError);
  });
});
