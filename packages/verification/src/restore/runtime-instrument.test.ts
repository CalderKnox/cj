import { investigate } from "@cj/analysis/insight.js";
import { restoreProgram } from "@cj/restore";
import { rebuildBundle } from "@cj/restore/rebuild.js";
import { runFuzzing } from "@cj/restore/runtime-fuzz.js";
import {
  collectRuntimeTrace,
  instrumentProgram,
} from "@cj/restore/runtime-instrument.js";
import { describe, expect, it } from "vitest";

type RestoreAudit = Awaited<ReturnType<typeof restoreProgram>>["audit"];

function auditWithRuntimeTrace(audit: RestoreAudit) {
  if (!("runtimeTrace" in audit)) {
    throw new Error("restore audit has no runtimeTrace");
  }

  return audit;
}

function auditWithFuzz(audit: RestoreAudit) {
  if (!("fuzz" in audit)) {
    throw new Error("restore audit has no fuzz evidence");
  }

  return audit;
}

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

  it("always emits the probe preamble even when the budget is zero", () => {
    const result = instrumentProgram("function f() { return 1; } f();", {
      maxProbes: 1,
    });

    expect(result.probes).toBe(1);
    expect(result.truncated).toBe(true);
    expect(result.code).toContain("globalThis.__cj_events = []");
    expect(result.code).not.toContain("__cj_test(");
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
    expect(trace.taint[0]?.matchedBy).toBe("value-flow");
  });

  it("records method-style storage reads without breaking the receiver", async () => {
    const trace = await collectRuntimeTrace(`
      localStorage.setItem("token", "secret");
      var value = localStorage.getItem("token");
      document.write(value);
    `);

    expect(trace.complete).toBe(true);
    expect(
      trace.taint.some(
        (entry) =>
          entry.source.name === "localStorage.getItem" &&
          entry.sink.name === "write"
      )
    ).toBe(true);
  });

  it("instruments optional-chain storage reads and sink calls", async () => {
    const trace = await collectRuntimeTrace(`
      localStorage.setItem("token", "secret");
      var value = localStorage?.getItem("token");
      document?.write(value);
    `);

    expect(trace.complete).toBe(true);
    expect(
      trace.taint.some(
        (entry) =>
          entry.source.name === "localStorage.getItem" &&
          entry.sink.name === "write"
      )
    ).toBe(true);
  });

  it("instruments optional-chain member source reads", async () => {
    const trace = await collectRuntimeTrace(
      `
        var value = window?.name;
        document?.write(value);
      `,
      { seed: 1, globals: { name: "secret" } }
    );

    expect(trace.complete).toBe(true);
    expect(
      trace.taint.some(
        (entry) =>
          entry.source.name === "window.name" && entry.sink.name === "write"
      )
    ).toBe(true);
  });

  it("instruments computed static sink property assignments", async () => {
    const trace = await collectRuntimeTrace(
      `
        var el = {};
        el["innerHTML"] = window.name;
        el['outerHTML'] = window.name;
      `,
      { seed: 1, globals: { name: "secret" } }
    );

    expect(trace.complete).toBe(true);
    expect(
      trace.taint.some(
        (entry) =>
          entry.source.name === "window.name" && entry.sink.name === "innerHTML"
      )
    ).toBe(true);
    expect(
      trace.taint.some(
        (entry) =>
          entry.source.name === "window.name" && entry.sink.name === "outerHTML"
      )
    ).toBe(true);
  });

  it("does not treat a dynamic computed key as a static sink property", async () => {
    const trace = await collectRuntimeTrace(
      `
        var el = {};
        var key = "innerHTML";
        el[key] = window.name;
      `,
      { seed: 1, globals: { name: "secret" } }
    );

    expect(trace.complete).toBe(true);
    expect(trace.taint).toHaveLength(0);
  });

  it("preserves optional-chain short-circuit semantics when wrapping", async () => {
    const trace = await collectRuntimeTrace(`
      (function (localStorage) {
        var value = localStorage?.getItem("token").length;
        document.write(String(value));
      })(null);
    `);

    expect(trace.complete).toBe(true);
    expect(
      trace.taint.some((entry) => entry.source.name === "localStorage.getItem")
    ).toBe(false);
  });

  it("only matches sources that execute before the sink", async () => {
    const trace = await collectRuntimeTrace(`
      document.write("secret");
      localStorage.setItem("token", "secret");
      var value = localStorage.getItem("token");
    `);

    expect(trace.taint).toHaveLength(0);
  });

  it("does not match a string source by numeric prefix", async () => {
    const trace = await collectRuntimeTrace(`
      localStorage.setItem("digit", "1");
      var value = localStorage.getItem("digit");
      document.write(10);
    `);

    expect(trace.taint).toHaveLength(0);
  });

  it("reads more than one serializer chunk of events", async () => {
    const code = Array.from(
      { length: 1_050 },
      (_, index) => `if (true) { var v${index} = ${index}; }`
    ).join("\n");
    const trace = await collectRuntimeTrace(code);

    expect(trace.eventCount).toBeGreaterThan(1_000);
    expect(trace.complete).toBe(true);
    expect(trace.limitations).not.toContain(
      "runtime-trace-serializer-truncated"
    );
  });

  it("drains timer callbacks before reading events", async () => {
    const trace = await collectRuntimeTrace(`
      setTimeout(function () {
        if (true) { return 1; }
      }, 0);
    `);

    expect(trace.branches.length).toBeGreaterThan(0);
    expect(trace.limitations).toContain("runtime-trace-timers-drained");
  });

  it("binds a real QuickJS trace to investigate and rejects a stale copy", async () => {
    const code = "function f(x) { if (x) { return flag; } return null; } f(1);";
    const trace = await collectRuntimeTrace(code, { globals: { flag: true } });
    const evidence = {
      sourceHash: trace.sourceHash,
      complete: trace.complete,
      branches: trace.branches,
      taint: trace.taint,
      inputs: { globals: { flag: true } },
    };
    const bound = investigate(code, { dynamic: evidence });

    expect(trace.complete).toBe(true);
    expect(bound.model.types.stats.runtime).toBeGreaterThanOrEqual(1);
    expect(bound.model.types.stats.runtimeRejected).toBe(0);
    expect(bound.limitations).not.toContain("types-dynamic-stale");

    const stale = investigate(code, {
      dynamic: { ...evidence, sourceHash: "0000000000000000" },
    });

    expect(stale.model.types.stats.runtime).toBe(0);
    expect(stale.model.types.stats.runtimeRejected).toBe(1);
    expect(stale.limitations).toContain("types-dynamic-stale");

    // 真实 QuickJS 重放与等价守卫仍是唯一接受条件；洞察证据只读，不改变结论。
    const restored = await restoreProgram(code, { replays: 2, insight: true });

    expect(restored.audit.status).toBe("verified");
    expect(restored.audit.equivalence.status).toBe("equivalent");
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

  it("applies a target function's fuzz arguments", async () => {
    const result = await runFuzzing(
      'function target(x) { if (x === 7) { throw new Error("boom"); } return x; }',
      {
        cases: [
          { id: "crash", targetName: "target", args: [7] },
          { id: "safe", targetName: "target", args: [1] },
        ],
      },
      { seed: 1 }
    );

    expect(result.cases[0]?.failureKind).toBe("program");
    expect(result.cases[1]?.ok).toBe(true);
    expect(result.crashed).toBe(1);
    expect(result.complete).toBe(true);
    expect(result.limitations).not.toContain("runtime-fuzz-args-not-applied");
  });

  it("accounts for planned, executed, skipped, and empty differential samples", async () => {
    const result = await runFuzzing(
      "function f(p) { return p + 1; }",
      {
        cases: [
          { targetName: "f", args: [1] },
          { id: "no-input" },
          { targetName: "f", args: [2] },
        ],
      },
      {
        seed: 1,
        maxCases: 4,
        maxDifferentialRuns: 2,
        candidateCode: "function f(p) { return p + 2; }",
        feedback: false,
      }
    );

    expect(result.differential.planned).toBe(3);
    expect(result.differential.executed).toBe(2);
    expect(result.differential.skipped).toBe(1);
    expect(result.differential.empty).toBe(1);
    expect(result.differential.counterexamples).toHaveLength(1);
  });

  it("reports when a target cannot be invoked", async () => {
    const result = await runFuzzing(
      "var value = 1;",
      { cases: [{ id: "missing", targetName: "target", args: [7] }] },
      { seed: 1 }
    );

    expect(result.cases[0]?.ok).toBe(true);
    expect(result.complete).toBe(false);
    expect(result.limitations).toContain("runtime-fuzz-args-not-applied");
  });

  // Reading the full 20k-event buffer after the 50ms guest timeout dominates
  // runtime; give the regression headroom under parallel CI load.
  it("marks a timeout as incomplete rather than completed", async () => {
    const result = await runFuzzing(
      "while (true) {}",
      { cases: [{ id: "hang", targetName: null }] },
      { seed: 1, limits: { timeoutMs: 50 } }
    );

    expect(result.timeouts).toBe(1);
    expect(result.status).toBe("inconclusive");
    expect(result.complete).toBe(false);
    expect(result.limitations).toContain("runtime-fuzz-timeout");
  }, 30_000);

  it("reports when arguments cannot be applied", async () => {
    const result = await runFuzzing(
      "var value = 1;",
      { cases: [{ id: "orphan", args: [1] }] },
      { seed: 1 }
    );

    expect(result.cases[0]?.ok).toBe(true);
    expect(result.limitations).toContain("runtime-fuzz-args-not-applied");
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

    const runtimeTrace = auditWithRuntimeTrace(result.audit).runtimeTrace;

    if (!runtimeTrace || !("calls" in runtimeTrace)) {
      throw new Error("expected runtime trace calls");
    }

    expect(runtimeTrace.engine).toBe("cj-runtime-trace");
    expect(runtimeTrace.calls.length).toBeGreaterThan(0);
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

    const fuzz = auditWithFuzz(result.audit).fuzz;

    if (!fuzz || !("status" in fuzz)) {
      throw new Error("expected completed fuzz evidence");
    }

    expect(fuzz.engine).toBe("cj-runtime-fuzz");
    expect(fuzz.status).toBe("crashed");
    expect(fuzz.crashed).toBe(1);
    expect(fuzz.differential).toMatchObject({
      planned: expect.any(Number),
      executed: expect.any(Number),
      skipped: expect.any(Number),
      empty: expect.any(Number),
    });
  });
});
