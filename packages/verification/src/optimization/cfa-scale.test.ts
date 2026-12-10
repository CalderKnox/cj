import { performance } from "node:perf_hooks";

import { analyzeControlFlow } from "@cj/analysis/cfa.js";
import { describe, expect, it } from "vitest";

import { buildDiamondChain } from "./cfa-scale-benchmark.js";
import type { AnalyzeControlFlow } from "./cfa-scale-benchmark.js";

// SAFETY: the synthetic diamond fixture only omits AST fields the CFA never
// reads; `AnalyzableFixture` captures exactly the topology it does consume.
const analyze = analyzeControlFlow as AnalyzeControlFlow;

describe("CFA scale", () => {
  it("analyzes a 20000-node diamond chain completely in seconds", () => {
    const blocks = 5000;
    const fixture = buildDiamondChain(blocks);
    const started = performance.now();
    const result = analyze(fixture, {
      callgraph: fixture.callgraph,
    });
    const elapsed = performance.now() - started;
    const entry = result.functions[0];

    if (!entry) {
      throw new Error("expected a CFA function result");
    }

    expect(fixture.program.nodes).toHaveLength(blocks * 4 + 2);
    expect(result.complete).toBe(true);
    expect(entry.converged).toBe(true);
    expect(entry.complete).toBe(true);
    expect(entry.dominatorDepth[String(fixture.program.exit)]).toBe(
      blocks * 2 + 1
    );
    // 旧实现是 O(V²) 内存与 O(V²·depth) 时间，2 万节点上不可完成；
    // 新实现应在秒级内完成，5 秒上限同时容忍较慢的 CI 机器。
    expect(elapsed).toBeLessThan(5000);
  });
});
