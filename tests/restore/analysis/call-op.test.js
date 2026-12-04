import fs from "node:fs";

import { parseExpression } from "@babel/parser";
import * as t from "@babel/types";
import { describe, expect, it } from "vitest";

import { intrinsicCallEffects } from "../../../src/restore/analysis/call-op.js";
import { classifyExpressionEffects } from "../../../src/restore/analysis/effect-model.js";

const golden = JSON.parse(
  fs.readFileSync(
    new URL("fixtures/call-effect-golden.json", import.meta.url),
    "utf8"
  )
);

describe("call-op: intrinsic call effects", () => {
  it("keeps the intrinsic set free of read and operand effects", () => {
    expect(intrinsicCallEffects(parseExpression("f()"))).toEqual(["call"]);
    expect(intrinsicCallEffects(parseExpression("a.b()"))).toEqual(["call"]);
    expect(intrinsicCallEffects(parseExpression("f(...xs)"))).toEqual(["call"]);
  });

  it("classifies direct eval and the Function constructor as meta", () => {
    expect(intrinsicCallEffects(parseExpression("eval('1')"))).toEqual([
      "call",
      "meta",
    ]);
    expect(intrinsicCallEffects(parseExpression("Function('1')"))).toEqual([
      "call",
      "meta",
    ]);
    expect(
      intrinsicCallEffects(parseExpression("Function.prototype('1')"))
    ).toEqual(["call", "meta"]);
    expect(
      intrinsicCallEffects(
        parseExpression("Function.prototype.constructor('1')")
      )
    ).toEqual(["call"]);
    expect(intrinsicCallEffects(parseExpression("(0, eval)('1')"))).toEqual([
      "call",
    ]);
    expect(intrinsicCallEffects(parseExpression("window.eval('1')"))).toEqual([
      "call",
    ]);
  });

  it("classifies host-environment calls without over-matching", () => {
    expect(intrinsicCallEffects(parseExpression("setTimeout(f, 1)"))).toEqual([
      "call",
      "env",
    ]);
    expect(intrinsicCallEffects(parseExpression("console.log(1)"))).toEqual([
      "call",
      "env",
    ]);
    expect(intrinsicCallEffects(parseExpression("console['log']()"))).toEqual([
      "call",
    ]);
    expect(intrinsicCallEffects(parseExpression("Math.random()"))).toEqual([
      "call",
      "env",
    ]);
    expect(intrinsicCallEffects(parseExpression("Math.max()"))).toEqual([
      "call",
    ]);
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
