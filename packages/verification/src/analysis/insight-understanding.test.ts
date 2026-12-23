import { sourceHash } from "@cj/analysis/dynamic.js";
import { investigate } from "@cj/analysis/insight.js";
import { describe, expect, it } from "vitest";

const code = "function f(x){let y=x;if(y===1)return 1;return 0}";
const insight = { understanding: true };

describe("bounded understanding", () => {
  it("links definitions, successors and predicted counterexamples without executing them", () => {
    const result = investigate(code, { insight });
    const model = result.understanding;

    expect(investigate(code)).not.toHaveProperty("understanding");
    expect(model?.origins).toMatchObject([
      { kind: "declaration" },
      { kind: "param" },
    ]);
    expect(model?.origins[1]?.to).toBe(model?.origins[0]?.from);

    const question = model?.questions[0];

    expect(question?.nodeId).toBe(model?.origins[0]?.to);
    expect(question?.probeId).toBe(result.branches?.[0]?.probeId);
    expect(question?.outcomes.map((edge) => edge.direction)).toEqual([
      "true",
      "false",
    ]);
    expect(question?.hypotheses).toContainEqual({
      only: "false",
      falsifier: "true",
      verdict: "challenged",
      seedIndex: 0,
    });
    expect(result.probePlan.seeds[0]?.args).toEqual([1]);
    expect(JSON.stringify(model)).toBe(
      JSON.stringify(investigate(code, { insight }).understanding)
    );
  });

  it("keeps repeated local definition IDs separate across functions", () => {
    const result = investigate(
      "function f(x){if(x){} if(x){}} function g(x){if(x){}}",
      { insight }
    );

    expect(result.understanding?.sharedOrigins).toHaveLength(1);
    expect(result.understanding?.sharedOrigins[0]?.probeIds).toHaveLength(2);
  });

  it("refutes both constant hypotheses only on trusted opposing observations", () => {
    const source = "function f(x){if(x){}}";
    function check(hash: string) {
      return investigate(source, {
        insight,
        dynamic: {
          complete: true,
          sourceHash: hash,
          branches: [
            { line: 1, taken: true },
            { line: 1, taken: false },
          ],
        },
      }).understanding?.questions[0];
    }

    expect(check(sourceHash(source))?.revision).toBe("both-observed");
    expect(
      check("stale")?.hypotheses.some((h) => h.verdict === "refuted")
    ).toBe(false);
  });

  it("only signals truncation for omitted edges and rejects invalid budgets", () => {
    const run = (maxOrigins: number) =>
      investigate(code, { insight: { ...insight, maxOrigins } });

    expect(run(2).understanding?.complete).toBe(true);

    const partial = run(1);

    expect(partial.understanding?.origins).toHaveLength(1);
    expect(partial.limitations).toContain("origin-budget");
    expect(partial.complete).toBe(false);
    expect(() => run(0)).toThrow(/maxOrigins/);
  });
});
