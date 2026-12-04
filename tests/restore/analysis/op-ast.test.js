import { parseExpression } from "@babel/parser";
import * as t from "@babel/types";
import { describe, expect, it } from "vitest";

import {
  isFunctionNode,
  isClassNode,
  isExpressionFunction,
  mayBeObject,
  staticKeyOf,
} from "../../../src/restore/analysis/op-ast.js";

describe("op-ast", () => {
  it("classifies function and class nodes without drift", () => {
    for (const type of [
      "FunctionDeclaration",
      "FunctionExpression",
      "ArrowFunctionExpression",
      "ObjectMethod",
      "ClassMethod",
      "ClassPrivateMethod",
    ]) {
      expect(isFunctionNode({ type })).toBe(true);
    }

    expect(isFunctionNode({ type: "ClassDeclaration" })).toBe(false);
    expect(isClassNode({ type: "ClassDeclaration" })).toBe(true);
    expect(isClassNode({ type: "ClassExpression" })).toBe(true);
    expect(isClassNode({ type: "FunctionDeclaration" })).toBe(false);
    expect(isExpressionFunction({ type: "FunctionExpression" })).toBe(true);
    expect(isExpressionFunction({ type: "ArrowFunctionExpression" })).toBe(
      true
    );
    expect(isExpressionFunction({ type: "FunctionDeclaration" })).toBe(false);
  });

  it("implements the three static-key modes", () => {
    expect(staticKeyOf(t.identifier("x"), false, "reference")).toBe("x");
    expect(
      staticKeyOf(t.privateName(t.identifier("x")), false, "reference")
    ).toBe("#x");
    expect(
      staticKeyOf(t.privateName(t.identifier("x")), false, "pattern")
    ).toBeNull();
    expect(staticKeyOf(t.stringLiteral("x"), true, "reference")).toBe("x");
    expect(staticKeyOf(t.stringLiteral("x"), false, "reference")).toBeNull();
    expect(staticKeyOf(t.stringLiteral("x"), false, "object-key")).toBe("x");
    expect(staticKeyOf(t.numericLiteral(0), true, "reference")).toBe("0");
    expect(staticKeyOf(t.numericLiteral(0), false, "object-key")).toBe("0");
    expect(staticKeyOf(t.identifier("x"), true, "reference")).toBeNull();
  });

  it("reports possible object-producing expressions", () => {
    for (const code of [
      "({})",
      "[]",
      "function () {}",
      "() => {}",
      "/a/",
      "class {}",
    ]) {
      expect(mayBeObject(parseExpression(code))).toBe(true);
    }

    for (const code of ["1", "'x'", "a", "f()", "true"]) {
      expect(mayBeObject(parseExpression(code))).toBe(false);
    }

    expect(
      mayBeObject({
        type: "ParenthesizedExpression",
        expression: t.objectExpression([]),
      })
    ).toBe(true);
    expect(
      mayBeObject({
        type: "SequenceExpression",
        expressions: [t.numericLiteral(1), t.objectExpression([])],
      })
    ).toBe(true);
    expect(
      mayBeObject({
        type: "ConditionalExpression",
        test: t.identifier("a"),
        consequent: t.objectExpression([]),
        alternate: t.numericLiteral(0),
      })
    ).toBe(true);
    expect(
      mayBeObject({
        type: "LogicalExpression",
        operator: "||",
        left: t.numericLiteral(0),
        right: t.objectExpression([]),
      })
    ).toBe(true);
  });
});
