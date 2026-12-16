import fs from "node:fs";

import { parse, parseExpression } from "@babel/parser";
import * as t from "@babel/types";
import { analyzeProgram } from "@cj/analysis";
import { intrinsicCallEffects } from "@cj/analysis/call-op.js";
import { isCallNode } from "@cj/analysis/call-shape.js";
import type { EffectCategory } from "@cj/analysis/eff.js";
import {
  classifyExpressionEffects,
  classifyStatement,
} from "@cj/analysis/effect-model.js";
import { buildProgramIR } from "@cj/analysis/ir.js";
import { describe, expect, it } from "vitest";

import { buildFixture } from "./helpers.js";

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

  it("attributes tagged template ops to their caller function", () => {
    const fixture = buildFixture(
      "function tag() {} function caller() { tag`x`; }"
    );
    const ir = buildProgramIR(fixture);
    const tagged = ir.ops.find((op) => op.opName === "js.tagged_template");
    const caller = fixture.functions.find((cfg) => cfg.name === "caller");

    expect(tagged).toBeDefined();
    expect(caller).toBeDefined();
    expect(tagged?.caller).toBe(
      ir.context.functionIdByCfgId.get(caller?.id ?? -1)
    );
    expect(tagged?.caller).not.toBeNull();
    expect(
      analyzeProgram("function tag() {} function caller() { tag`x`; }", {
        analyses: ["callgraph"],
      }).callgraph?.complete
    ).toBe(true);
  });

  it.each(Object.entries(golden))(
    "preserves the frozen effect set for %s",
    (code, expected) => {
      expect(classifyExpressionEffects(parseExpression(code))).toEqual(
        expected
      );
    }
  );

  it("models destructuring evaluation and computed write keys", () => {
    const effects = (code: string) =>
      classifyExpressionEffects(parseExpression(code));
    const statement = (code: string) => {
      const parsed = parse(code, { sourceType: "script" });
      const first = parsed.program.body[0];

      if (!first) {
        throw new Error(`missing statement: ${code}`);
      }

      return classifyStatement(first);
    };

    // 写入目标的动态计算键同样触发 ToPropertyKey。
    expect(effects('o[{ toString() { return "k"; } }] = 1')).toContain("call");
    expect(effects('o["k"] = 1')).not.toContain("call");

    // 解构声明中的计算键与默认值在声明时求值。
    expect(statement("const { [key()]: x = fallback() } = init();")).toBe(
      "call"
    );
    expect(statement("const { a: x = 1 } = source;")).toBe("bind");

    // catch 绑定模式中的求值（含 meta 调用）不能被 try 的 control 掩盖。
    expect(statement('try {} catch ({ [eval("k")]: e }) {}')).toBe("meta");
    expect(statement("try {} catch ({ [key]: e }) {}")).toBe("control");
  });
});
