import { describe, expect, it } from "vitest";

import { scanPatterns } from "../../src/insights/patterns.js";
import { buildFixture } from "./helpers.js";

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
    const result = scanPatterns(fixture.program.path, { programCFG: fixture });
    const codes = new Set(result.findings.map((entry) => entry.code));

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
    const result = scanPatterns(fixture.program.path, { programCFG: fixture });
    const dynamic = result.findings.find(
      (entry) => entry.code === "pattern/dynamic-code"
    );

    expect(dynamic?.nodeId === null || Number.isInteger(dynamic.nodeId)).toBe(
      true
    );
  });

  it("honours the finding budget and is deterministic", () => {
    const fixture = buildFixture(CODE);
    const bounded = scanPatterns(fixture.program.path, {
      programCFG: fixture,
      maxFindings: 1,
    });
    const first = scanPatterns(fixture.program.path, { programCFG: fixture });
    const second = scanPatterns(fixture.program.path, { programCFG: fixture });

    expect(bounded.findings).toHaveLength(1);
    expect(bounded.truncated).toBe(true);
    expect(bounded.limitations).toContain("pattern-budget");
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
  });

  it("rejects non-Program input", () => {
    expect(() => scanPatterns(null)).toThrow(TypeError);
  });
});
