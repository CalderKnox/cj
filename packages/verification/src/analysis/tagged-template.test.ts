import { parseExpression } from "@babel/parser";
import { buildCallGraph } from "@cj/analysis/callgraph.js";
import { classifyExpressionEffects } from "@cj/analysis/effect-model.js";
import { buildProgramIR } from "@cj/analysis/ir.js";
import { describe, expect, it } from "vitest";

import { buildFixture } from "./helpers.js";

const defined = <T>(value: T | null | undefined) => {
  if (value == null) {
    throw new Error("expected a defined value");
  }

  return value;
};

describe("js.tagged_template", () => {
  it("builds a tagged-template op alongside call ops", () => {
    const fixture = buildFixture("function tag() {} tag`x`;");
    const ir = buildProgramIR(fixture);
    const tagged = ir.ops.filter((op) => op.opName === "js.tagged_template");

    expect(tagged).toHaveLength(1);

    const first = defined(tagged[0]);

    expect(first).toMatchObject({
      form: "tagged-template",
      calleeKind: "tagged",
      name: "tag",
      effects: ["call"],
    });
    expect(ir.byNode.get(defined(first.node))).toBe(first);
  });

  it("exposes tagged templates as unresolved call sites", () => {
    const graph = buildCallGraph(buildFixture("function tag() {} tag`x`;"));
    const call = graph.calls.find((entry) => entry.name === "tag");

    expect(call).toMatchObject({
      resolution: "unresolved",
      reason: "unsupported-callee",
      resolved: [],
    });
    expect(graph.unresolvedCalls.some((entry) => entry.name === "tag")).toBe(
      true
    );
  });

  it("classifies eval and host tagged templates with meta/env effects", () => {
    expect(classifyExpressionEffects(parseExpression("eval`1`"))).toEqual([
      "read",
      "call",
      "meta",
    ]);
    expect(
      classifyExpressionEffects(parseExpression("console.log`x`"))
    ).toEqual(["read", "call", "env"]);
  });
});
