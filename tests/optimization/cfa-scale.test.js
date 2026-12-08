import { performance } from "node:perf_hooks";

import { describe, expect, it } from "vitest";

import { analyzeControlFlow } from "../../src/insights/cfa.js";
import { buildDiamondChain } from "./cfa-scale-benchmark.js";

describe("CFA scale", () => {
  it("analyzes a 20000-node diamond chain completely in seconds", () => {
    const blocks = 5000;
    const fixture = buildDiamondChain(blocks);
    const started = performance.now();
    const result = analyzeControlFlow(fixture, {
      callgraph: fixture.callgraph,
    });
    const elapsed = performance.now() - started;
    const entry = result.functions[0];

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
