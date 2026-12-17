import { parseExpression } from "@babel/parser";
import * as t from "@babel/types";
import {
  isFunctionNode,
  isClassNode,
  isExpressionFunction,
  mayBeObject,
  staticKeyOf,
} from "@cj/analysis/op-ast.js";
import { describe, expect, it } from "vitest";

/** 只带 `type` 的替身节点；被测谓词只读取 `node.type`。 */
function nodeOfType(type: t.Node["type"]) {
  // SAFETY: the predicates under test inspect only `node.type`; every real
  // node type is assignable to this shape and vice versa.
  return { type } as t.Node;
}

describe("op-ast", () => {
  it("classifies function and class nodes without drift", () => {
    for (const type of [
      "FunctionDeclaration",
      "FunctionExpression",
      "ArrowFunctionExpression",
      "ObjectMethod",
      "ClassMethod",
      "ClassPrivateMethod",
    ] as const) {
      expect(isFunctionNode(nodeOfType(type))).toBe(true);
    }

    expect(isFunctionNode(nodeOfType("ClassDeclaration"))).toBe(false);
    expect(isClassNode(nodeOfType("ClassDeclaration"))).toBe(true);
    expect(isClassNode(nodeOfType("ClassExpression"))).toBe(true);
    expect(isClassNode(nodeOfType("FunctionDeclaration"))).toBe(false);
    expect(isExpressionFunction(nodeOfType("FunctionExpression"))).toBe(true);
    expect(isExpressionFunction(nodeOfType("ArrowFunctionExpression"))).toBe(
      true
    );
    expect(isExpressionFunction(nodeOfType("FunctionDeclaration"))).toBe(false);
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

    for (const code of ["1", "'x'", "true", "null", "1n"]) {
      expect(mayBeObject(parseExpression(code)), code).toBe(false);
    }

    // 未知标识符 / 调用结果可能为对象：fail-closed 归入 possible object。
    for (const code of ["a", "f()"]) {
      expect(mayBeObject(parseExpression(code)), code).toBe(true);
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
