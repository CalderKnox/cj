import fs from "node:fs";

import { parseExpression } from "@babel/parser";
import * as t from "@babel/types";
import { intrinsicCallEffects } from "@cj/analysis/call-op.js";
import { isCallNode } from "@cj/analysis/call-shape.js";
import type { EffectCategory } from "@cj/analysis/eff.js";
import { classifyExpressionEffects } from "@cj/analysis/effect-model.js";
import { describe, expect, it } from "vitest";

const golden: Record<string, readonly EffectCategory[]> = JSON.parse(
  fs.readFileSync(
    new URL("fixtures/call-effect-golden.json", import.meta.url),
    "utf8"
  )
);

function callOf(code: string) {
  const node = parseExpression(code);

  if (!isCallNode(node)) {
    throw new Error(`not a call expression: ${code}`);
  }

  return node;
}

describe("call-op: intrinsic call effects", () => {
  it("keeps the intrinsic set free of read and operand effects", () => {
    expect(intrinsicCallEffects(callOf("f()"))).toEqual(["call"]);
    expect(intrinsicCallEffects(callOf("a.b()"))).toEqual(["call"]);
    expect(intrinsicCallEffects(callOf("f(...xs)"))).toEqual(["call"]);
  });

  it("classifies direct eval and the Function constructor as meta", () => {
    expect(intrinsicCallEffects(callOf("eval('1')"))).toEqual(["call", "meta"]);
    expect(intrinsicCallEffects(callOf("Function('1')"))).toEqual([
      "call",
      "meta",
    ]);
    expect(intrinsicCallEffects(callOf("Function.prototype('1')"))).toEqual([
      "call",
      "meta",
    ]);
    expect(
      intrinsicCallEffects(callOf("Function.prototype.constructor('1')"))
    ).toEqual(["call"]);
    expect(intrinsicCallEffects(callOf("(0, eval)('1')"))).toEqual(["call"]);
    expect(intrinsicCallEffects(callOf("window.eval('1')"))).toEqual(["call"]);
  });

  it("classifies host-environment calls without over-matching", () => {
    expect(intrinsicCallEffects(callOf("setTimeout(f, 1)"))).toEqual([
      "call",
      "env",
    ]);
    expect(intrinsicCallEffects(callOf("console.log(1)"))).toEqual([
      "call",
      "env",
    ]);
    expect(intrinsicCallEffects(callOf("console['log']()"))).toEqual(["call"]);
    expect(intrinsicCallEffects(callOf("Math.random()"))).toEqual([
      "call",
      "env",
    ]);
    expect(intrinsicCallEffects(callOf("Math.max()"))).toEqual(["call"]);
  });

  it("treats super calls as plain calls", () => {
    expect(intrinsicCallEffects(t.callExpression(t.super(), []))).toEqual([
      "call",
    ]);
  });

  it.each(Object.entries(golden))(
    "preserves the frozen effect set for %s",
    (code, expected) => {
      expect(classifyExpressionEffects(parseExpression(code))).toEqual(
        expected
      );
    }
  );
});
