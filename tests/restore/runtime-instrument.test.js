import { describe, expect, it } from "vitest";

import { restoreProgram } from "../../src/restore/index.js";
import { rebuildBundle } from "../../src/restore/rebuild.js";
import {
  collectRuntimeTrace,
  instrumentProgram,
  runFuzzing,
} from "../../src/restore/runtime-instrument.js";

const TRACE_CODE = `
  function f(x) {
    if (x) { document.write(window.name); }
    return 1;
  }
  f(true);
`;

describe(instrumentProgram, () => {
  it("instruments an in-memory copy with probes", () => {
    const result = instrumentProgram(TRACE_CODE);

    expect(result.code).toContain("__cj_probe");
    expect(result.code).toContain("__cj_test");
    expect(result.code).toContain("__cj_source");
    expect(result.probes).toBeGreaterThan(0);
  });
});

describe(collectRuntimeTrace, () => {
  it("executes the instrumented code and records calls, branches and taint", async () => {
    const trace = await collectRuntimeTrace(TRACE_CODE, {
      seed: 1,
      globals: { name: "secret" },
    });

    expect(trace.engine).toBe("cj-runtime-trace");
    expect(trace.complete).toBe(true);
    expect(trace.calls.some((entry) => entry.name === "f")).toBe(true);
    expect(trace.branches.some((entry) => entry.taken === true)).toBe(true);
    expect(trace.taint.length).toBeGreaterThan(0);
    expect(trace.taint[0].matchedBy).toBe("value-flow");
  });
});

describe(runFuzzing, () => {
  it("executes generated cases and detects exceptions", async () => {
    const result = await runFuzzing(
      'if (flag) { throw new Error("boom"); }',
      {
        cases: [
          { id: "safe", globals: { flag: false } },
          { id: "crash", globals: { flag: true } },
        ],
      },
      { seed: 1 }
    );

    expect(result.engine).toBe("cj-runtime-fuzz");
    expect(result.status).toBe("crashed");
    expect(result.crashed).toBe(1);
    expect(result.cases).toHaveLength(2);
    expect(result.complete).toBe(true);
  });

  it("honours the case budget", async () => {
    const result = await runFuzzing(
      "if (flag) { throw new Error('boom'); }",
      {
        cases: [
          { id: "a", globals: { flag: false } },
          { id: "b", globals: { flag: true } },
        ],
      },
      { maxCases: 1, seed: 1 }
    );

    expect(result.cases).toHaveLength(1);
    expect(result.truncated).toBe(true);
    expect(result.limitations).toContain("runtime-fuzz-case-budget");
  });
});

describe("restore runtime evidence", () => {
  it("rejects runtime execution options on rebuild", () => {
    expect(() => rebuildBundle("var a = 1;", { runtimeTrace: true })).toThrow(
      /closed runtime/
    );
    expect(() => rebuildBundle("var a = 1;", { fuzz: true })).toThrow(
      /closed runtime/
    );
  });

  it("attaches runtime trace evidence to the restore audit", async () => {
    const result = await restoreProgram(TRACE_CODE, {
      replays: 2,
      runtimeTrace: true,
    });

    expect(result.audit.runtimeTrace.engine).toBe("cj-runtime-trace");
    expect(result.audit.runtimeTrace.calls.length).toBeGreaterThan(0);
  });

  it("executes an injected fuzz campaign during restore", async () => {
    const result = await restoreProgram(
      'if (globalThis.flag) { throw new Error("boom"); }',
      {
        replays: 2,
        fuzz: {
          cases: [
            { id: "safe", globals: { flag: false } },
            { id: "crash", globals: { flag: true } },
          ],
        },
      }
    );

    expect(result.audit.fuzz.engine).toBe("cj-runtime-fuzz");
    expect(result.audit.fuzz.status).toBe("crashed");
    expect(result.audit.fuzz.crashed).toBe(1);
  });
});
