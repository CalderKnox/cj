import { parse } from "@babel/parser";
import {
  EFFECT_CATEGORIES,
  SEVERITY,
  rankOf,
  highest,
} from "@cj/analysis/eff.js";
import {
  classifyExpression,
  classifyExpressionEffects,
  classifyStatement,
} from "@cj/analysis/effect-model.js";
import { describe, expect, it } from "vitest";

describe("eff: closed effect lattice", () => {
  it("exposes the closed ordered category set", () => {
    expect(EFFECT_CATEGORIES).toEqual([
      "none",
      "read",
      "bind",
      "module",
      "call",
      "env",
      "write",
      "async",
      "control",
      "meta",
    ]);
    expect(new Set(EFFECT_CATEGORIES).size).toBe(10);
    expect([...SEVERITY.entries()]).toEqual(
      EFFECT_CATEGORIES.map((category, index) => [category, index])
    );
  });

  it("ranks categories and never throws on unknown input", () => {
    expect(rankOf("none")).toBe(0);
    expect(rankOf("meta")).toBe(9);
    expect(rankOf("bogus")).toBe(-1);
  });

  it("picks the highest category", () => {
    expect(highest(["none", "read"])).toBe("read");
    expect(highest(["read", "call", "env"])).toBe("env");
    expect(highest([])).toBe("none");
  });
});

describe("effect-model class extends boundary", () => {
  const firstStatement = (code: string) =>
    parse(code, { sourceType: "script" }).program.body[0];

  it("classifies a dynamic superclass prototype read as call", () => {
    expect(classifyStatement(firstStatement("class C extends base {}"))).toBe(
      "call"
    );

    const expressionStatement = parse("(class extends base {})", {
      sourceType: "script",
    }).program.body[0];

    expect(
      classifyExpression(
        expressionStatement?.type === "ExpressionStatement"
          ? expressionStatement.expression
          : null
      )
    ).toBe("call");
  });

  it("does not add call for a null superclass", () => {
    expect(classifyStatement(firstStatement("class C extends null {}"))).toBe(
      "bind"
    );
  });
});

describe("effect-model dynamic object membership", () => {
  const expressionOf = (code: string) => {
    const statement = parse(code, { sourceType: "script" }).program.body[0];

    return statement?.type === "ExpressionStatement"
      ? statement.expression
      : null;
  };

  it("classifies `in` against a dynamic object as a call", () => {
    expect(classifyExpression(expressionOf('"key" in target'))).toBe("call");
  });

  it("does not classify primitive `in` operands as a call", () => {
    expect(classifyExpressionEffects(expressionOf('"key" in 1'))).not.toContain(
      "call"
    );
  });
});
