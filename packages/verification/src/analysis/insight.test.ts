import { sourceHash } from "@cj/analysis/dynamic.js";
import { investigate } from "@cj/analysis/insight.js";
import { describe, expect, it } from "vitest";

/** 在 investigate 结果中按 code 查找 insight。 */
function insightByCode(result: ReturnType<typeof investigate>, code: string) {
  return result.insights.find((insight) => insight.code === code) ?? null;
}

describe(investigate, () => {
  it("links opt-in branch synthesis to scheduled probes without changing the judgement", () => {
    const code = "if(true){} if(false){}";
    const baseline = investigate(code);
    const result = investigate(code, { insight: { branches: true } });

    expect(baseline).not.toHaveProperty("branches");
    expect(result.judgement).toEqual(baseline.judgement);
    expect(result.branches?.map((b) => b.probeId)).toEqual(
      result.probePlan.probes
        .filter((p) => p.kind === "branch")
        .map((p) => p.id)
    );
    expect(result.branches).toMatchObject([
      {
        static: { abstract: "true", constantPruned: ["false"] },
        status: "supported",
        confidence: "medium",
      },
      {
        static: { abstract: "false", constantPruned: ["true"] },
        status: "supported",
      },
    ]);

    const partial = investigate(code, {
      insight: { branches: true, maxProbes: 1 },
    });

    expect(partial.branches).toHaveLength(1);
    expect(partial.complete).toBe(false);
    expect(partial.limitations).toContain("probe-budget");
  });

  it("separates path-local pruning from constant tests", () => {
    const result = investigate("function f(a){if(a){if(!a)return 1}}", {
      insight: { branches: true },
    });

    expect(result.branches).toContainEqual(
      expect.objectContaining({
        static: { abstract: "false", constantPruned: [], pathPruned: ["true"] },
        status: "unresolved",
      })
    );
  });

  it("uses bound observations and keeps contrary observations even when the verdict degrades", () => {
    const code = "if(true){}";
    function observe(taken: string, hash = sourceHash(code)) {
      return investigate(code, {
        insight: { branches: true },
        dynamic: {
          sourceHash: hash,
          complete: true,
          branches: [{ line: 1, taken }],
        },
      }).branches?.[0];
    }

    expect(observe("true")).toMatchObject({
      status: "supported",
      confidence: "high",
      dynamic: { observed: ["true"], trusted: true },
    });
    expect(observe("false")).toMatchObject({
      status: "contradictory",
      evidence: expect.arrayContaining(["dynamic-contradiction"]),
    });
    expect(observe("false", "stale")).toMatchObject({
      status: "unresolved",
      dynamic: { observed: [], trusted: false },
      limitations: ["dynamic-untrusted"],
    });
  });

  it("does not guess which same-line test an observation refers to", () => {
    const code = "if(true){} if(false){}";
    const result = investigate(code, {
      insight: { branches: true },
      dynamic: {
        sourceHash: sourceHash(code),
        complete: true,
        branches: [{ line: 1, taken: "true" }],
      },
    });

    expect(result.branches?.map((b) => b.dynamic.observed)).toEqual([[], []]);
    expect(result.limitations).toContain("dynamic-branch-ambiguous");
  });

  it("returns the insight envelope with verbs, capabilities and judgement", () => {
    const result = investigate(`
      function f(a) {
        if (a) { return 1; }
        return 2;
      }
    `);

    expect(result.engine).toBe("cj-insight");
    expect(result.verbs).toHaveLength(8);
    expect(result.capabilities.length).toBeGreaterThan(10);
    expect(result.model.cpg).toBeTruthy();
    expect(result.model.controlFlow.stats.functions).toBeGreaterThan(0);
    expect(result.judgement.assessment).toMatch(
      /sound-within-bounds|degraded|contradictory/
    );
    expect(result.complete).toBe(
      result.judgement.complete && result.analysis.complete
    );
  });

  it("turns a taint finding into an explained insight with a slice", () => {
    const result = investigate(`
      function f() {
        var value = document.cookie;
        eval(value);
      }
    `);
    const insight = insightByCode(result, "tainted-flow");

    expect(insight).toBeTruthy();

    if (!insight) {
      throw new Error("tainted-flow insight missing");
    }

    expect(["confirmed", "probable"]).toContain(insight.verdict);
    expect(insight.evidence.some((entry) => entry.kind === "sink")).toBe(true);
    expect(insight.evidence.some((entry) => entry.kind === "slice")).toBe(true);
    expect(insight.explanation).toContain("taint");
  });

  it("mines constant branches, unreachable functions and recursion", () => {
    const result = investigate(`
      function used() { return 1; }
      function orphan() { return 2; }
      function recursive() { return recursive(); }
      if (false) { used(); }
      recursive();
    `);

    expect(insightByCode(result, "constant-branch")).toBeTruthy();
    expect(insightByCode(result, "unreachable-function")).toBeTruthy();
    expect(insightByCode(result, "recursive-call-cycle")).toBeTruthy();
  });

  it("deduces a non-callable binding from the type system", () => {
    const result = investigate(`
      function f() {
        let x = 1;
        x();
      }
    `);
    const insight = insightByCode(result, "type/call-non-function");

    expect(insight).toBeTruthy();

    if (!insight) {
      throw new Error("non-callable insight missing");
    }

    expect(insight.verb).toBe("deduce");
    expect(insight.subject.bindingKey).toBeTruthy();
  });

  it("renders the MLIR-shaped CPG when requested", () => {
    const result = investigate("function f() { return 1; }", {
      insight: { mlir: true },
    });

    expect(result.model.mlir).toContain('module @"cj.cpg"');
    expect(result.model.mlir).toContain("cpg.function");
  });

  it("uses injected runtime values to refine static types", () => {
    const code = "function f() { return flag; }";
    const result = investigate(code, {
      dynamic: {
        sourceHash: sourceHash(code),
        complete: true,
        inputs: { globals: { flag: true } },
      },
    });

    expect(result.model.types.stats.runtime).toBeGreaterThanOrEqual(1);
    expect(result.model.types.stats.runtimeRejected).toBe(0);
    expect(result.model.types.complete).toBe(true);
  });

  it("rejects stale dynamic evidence before it reaches the type layer", () => {
    const code = "function f() { return flag; }";
    const result = investigate(code, {
      dynamic: {
        sourceHash: "0000000000000000",
        complete: true,
        inputs: { globals: { flag: true } },
      },
    });
    const capability = result.capabilities.find(
      (entry) => entry.id === "analyze/type-effect"
    );

    if (!capability) {
      throw new Error("type-effect capability missing");
    }

    expect(result.model.types.stats.runtime).toBe(0);
    expect(result.model.types.stats.runtimeRejected).toBe(1);
    expect(result.model.types.complete).toBe(false);
    expect(result.limitations).toContain("types-dynamic-stale");
    expect(result.limitations).toContain("types-dynamic-evidence-incomplete");
    expect(result.judgement.reasons).toContain("type-system-incomplete");
    expect(capability.complete).toBe(false);
    expect(result.complete).toBe(false);
  });

  it("rejects dynamic evidence without a source fingerprint", () => {
    const code = "function f() { return flag; }";
    const result = investigate(code, {
      dynamic: {
        complete: true,
        inputs: { globals: { flag: true } },
      },
    });

    expect(result.model.types.stats.runtime).toBe(0);
    expect(result.model.types.stats.runtimeRejected).toBe(1);
    expect(result.limitations).toContain("dynamic-unbound");
    expect(result.limitations).toContain("types-dynamic-evidence-incomplete");
  });

  it("rejects incomplete dynamic evidence even with a correct fingerprint", () => {
    const code = "function f() { return flag; }";
    const result = investigate(code, {
      dynamic: {
        sourceHash: sourceHash(code),
        complete: false,
        inputs: { globals: { flag: true } },
      },
    });

    expect(result.model.types.stats.runtime).toBe(0);
    expect(result.model.types.stats.runtimeRejected).toBe(1);
    expect(result.model.types.complete).toBe(false);
    expect(result.limitations).toContain("types-dynamic-evidence-incomplete");
  });

  it("degrades collection, solving and verdict together at the constraint budget", () => {
    const code = "function f(x){if(x===1)return 2;return 3;}";
    const result = investigate(code, { insight: { maxConstraints: 1 } });
    const capability = result.capabilities.find(
      (entry) => entry.id === "analyze/constraint-solving"
    );

    if (!capability) {
      throw new Error("constraint-solving capability missing");
    }

    expect(result.model.constraints.collectionComplete).toBe(false);
    expect(result.limitations).toContain("constraints-budget");
    expect(result.limitations).toContain("constraints-collection-incomplete");
    expect(result.judgement.assessment).toBe("degraded");
    expect(result.judgement.complete).toBe(false);
    expect(result.judgement.reasons).toContain("constraint-solving-incomplete");
    expect(capability.complete).toBe(false);
    expect(result.complete).toBe(false);
  });

  it("does not emit proven deductions from a truncated fact set", () => {
    const code =
      "function f(a) { const b = 1; let c = 2; if (a === 3) { c = 4; return b; } return c; }";
    const partial = investigate(code, { insight: { maxConstraints: 4 } });
    const proven = partial.insights.filter((entry) =>
      entry.code.startsWith("proven-")
    );
    const budget = partial.insights.find(
      (entry) => entry.code === "constraint-budget"
    );

    // 缺失观察会让“全部一致”的推论可能为假；失败关闭，不输出 proven-*。
    expect(proven).toHaveLength(0);
    expect(budget).toMatchObject({
      confidence: "low",
      verdict: "inconclusive",
    });

    const complete = investigate(code);
    const completeProven = complete.insights.filter((entry) =>
      entry.code.startsWith("proven-")
    );

    expect(completeProven.some((entry) => entry.verdict === "probable")).toBe(
      true
    );
  });

  it("propagates incomplete constraint inputs into capabilities and judgement", () => {
    const code = "function f() { return flag; }";
    const result = investigate(code, {
      dynamic: {
        sourceHash: "0000000000000000",
        complete: true,
        inputs: { globals: { flag: true } },
      },
    });
    const capability = result.capabilities.find(
      (entry) => entry.id === "analyze/constraint-solving"
    );

    if (!capability) {
      throw new Error("constraint-solving capability missing");
    }

    expect(result.limitations).toContain("constraints-input-incomplete");
    expect(result.model.constraints.collectionComplete).toBe(false);
    expect(result.judgement.reasons).toContain("constraint-solving-incomplete");
    expect(capability.complete).toBe(false);
  });

  it("mines static patterns and produces a fuzz campaign", () => {
    const result = investigate(`
      function f(x) {
        eval("1");
        if (x === 5) { return 1; }
        return 2;
      }
    `);

    expect(
      result.insights.some((entry) => entry.code === "pattern/dynamic-code")
    ).toBe(true);
    expect(result.model.patterns.stats.findings).toBeGreaterThan(0);
    expect(result.fuzz.strategy).toBe("concolic-path-campaign");
    expect(result.fuzz.cases.length).toBeGreaterThan(0);
  });

  it("validates an injected runtime trace", () => {
    const code = "function f(x) { return x; }";
    const result = investigate(code, {
      trace: {
        sourceHash: sourceHash(code),
        complete: true,
        calls: [],
        values: [],
      },
    });

    if (!result.trace) {
      throw new Error("trace missing");
    }

    expect(result.trace.bound).toBe(true);
    expect(result.model.trace).toBeTruthy();
    expect(result.trace.complete).toBe(true);
  });

  it("keeps CPG optional and reports the capability as unavailable", () => {
    const result = investigate("function f() { return 1; }", { cpg: false });
    const capability = result.capabilities.find(
      (entry) => entry.id === "model/cpg"
    );

    if (!capability) {
      throw new Error("cpg capability missing");
    }

    expect(result.model.cpg).toBeNull();
    expect(capability.available).toBe(false);
    expect(capability.complete).toBeNull();
  });

  it("embeds the full report only when requested", () => {
    const without = investigate("function f() { return 1; }");
    const withReport = investigate("function f() { return 1; }", {
      insight: { includeReport: true },
    });

    expect(without.report).toBeUndefined();
    expect(withReport.report?.engine).toBe("cj-analysis");
  });

  it("is deterministic", () => {
    const code = `
      function f(a) {
        if (a) { return 1; }
        return 2;
      }
    `;

    expect(JSON.stringify(investigate(code))).toBe(
      JSON.stringify(investigate(code))
    );
  });
});
