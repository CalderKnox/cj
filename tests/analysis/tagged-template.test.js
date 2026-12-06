import { parseExpression } from "@babel/parser";
import { describe, expect, it } from "vitest";

import { buildCallGraph } from "../../src/insights/callgraph.js";
import { classifyExpressionEffects } from "../../src/insights/effect-model.js";
import { buildProgramIR } from "../../src/insights/ir.js";
import { buildFixture } from "./helpers.js";

describe("js.tagged_template", () => {
  it("builds a tagged-template op alongside call ops", () => {
    const fixture = buildFixture("function tag() {} tag`x`;");
    const ir = buildProgramIR(fixture);
    const tagged = ir.ops.filter((op) => op.opName === "js.tagged_template");

    expect(tagged).toHaveLength(1);
    expect(tagged[0]).toMatchObject({
      form: "tagged-template",
      calleeKind: "tagged",
      name: "tag",
      effects: ["call"],
    });
    expect(ir.byNode.get(tagged[0].node)).toBe(tagged[0]);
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
