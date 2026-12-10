import { verifyEquivalence } from "@cj/engine/equivalence.js";
import { deobfuscate } from "@cj/restore/deobfuscate.js";
import { describe, expect, it } from "vitest";

/**
 * 纯数值内建调用：
 *
 *     Math.max(1, 2)        → 2
 *     Math.pow(2, 10)       → 1024
 *     parseInt("10", 10)    → 10
 *     Number("5")           → 5
 *
 * 只接受：未遮蔽 / 未被改写的全局；`Math` 的确定性方法（排除 random）；
 * 常量原始实参；结果为可表示的有限数值或布尔。
 */
describe("pure numeric builtin calls", () => {
  it("folds deterministic Math methods", () => {
    const pairs: [string, string][] = [
      ["console.log(Math.max(1,2));", "console.log(2)"],
      ["console.log(Math.min(3,1));", "console.log(1)"],
      ["console.log(Math.floor(1.9));", "console.log(1)"],
      ["console.log(Math.ceil(1.1));", "console.log(2)"],
      ["console.log(Math.pow(2,10));", "console.log(1024)"],
      ["console.log(Math.abs(-5));", "console.log(5)"],
      ["console.log(Math.trunc(-1.9));", "console.log(-1)"],
      ["console.log(Math.imul(2,3));", "console.log(6)"],
      ['console.log(Math["max"](1,2));', "console.log(2)"],
    ];

    for (const [source, expected] of pairs) {
      expect(deobfuscate(source)).toContain(expected);
    }
  });

  it("folds parseInt/parseFloat/Number/isNaN/isFinite", () => {
    const pairs: [string, string][] = [
      ['console.log(parseInt("10",10));', "console.log(10)"],
      ['console.log(parseFloat("1.5"));', "console.log(1.5)"],
      ['console.log(Number("5"));', "console.log(5)"],
      ["console.log(Number(true));", "console.log(1)"],
      ["console.log(isNaN(1));", "console.log(false)"],
      ["console.log(isFinite(1));", "console.log(true)"],
    ];

    for (const [source, expected] of pairs) {
      expect(deobfuscate(source)).toContain(expected);
    }
  });

  it("keeps the program behavior equivalent", async () => {
    const source = "console.log(Math.max(1, Math.pow(2,3)));";
    const output = deobfuscate(source);
    const equivalence = await verifyEquivalence(source, output, {
      replays: 2,
    });

    expect(equivalence.status).toBe("equivalent");
  });

  it("refuses shadowed or rewritten globals", () => {
    const cases: [string, string][] = [
      ["function f(Math){ return Math.max(1,2); }", "Math.max"],
      ['function f(parseInt){ return parseInt("10",10); }', "parseInt"],
      [
        "Math.max=function(){return 9}; console.log(Math.max(1,2));",
        "Math.max",
      ],
      [
        "globalThis.Math={max(){return 9}}; console.log(Math.max(1,2));",
        "Math.max",
      ],
      ['Number=function(){return 9}; console.log(Number("5"));', "Number"],
    ];

    for (const [source, marker] of cases) {
      expect(deobfuscate(source)).toContain(marker);
    }
  });

  it("refuses nondeterminism, non-constant args and unrepresentable results", () => {
    const cases: [string, string][] = [
      ["console.log(Math.random());", "Math.random"],
      ["function f(a){ return Math.max(a,2); }", "Math.max"],
      ["console.log(Math.max(f(),2));", "Math.max"],
      ['console.log(Math.max("1",2));', "Math.max"],
      ["console.log(Math.sqrt(-1));", "Math.sqrt"],
      ["console.log(Math.max());", "Math.max"],
      ["console.log(Math.log(0));", "Math.log"],
      ['console.log(Number("x"));', "Number"],
    ];

    for (const [source, marker] of cases) {
      expect(deobfuscate(source)).toContain(marker);
    }
  });

  it("refuses aliased, defined, deleted or reflected Math method writes", () => {
    for (const source of [
      "const M=Math; M.max=function(){return 9}; console.log(Math.max(1,2));",
      'Object.defineProperty(Math,"max",{value:function(){return 9}}); console.log(Math.max(1,2));',
      "delete Math.max; console.log(Math.max(1,2));",
      'Reflect.set(Math,"max",function(){return 9}); console.log(Math.max(1,2));',
      "const M=globalThis.Math; M.max=function(){return 9}; console.log(Math.max(1,2));",
      'Math["m"+"ax"]=function(){return 9}; console.log(Math.max(1,2));',
    ]) {
      expect(deobfuscate(source)).toContain("Math.max");
    }
  });

  it("allows read-only Math constants to coexist with folding", () => {
    const output = deobfuscate(
      "console.log(Math.PI); console.log(Math.max(1,2));"
    );

    expect(output).toContain("Math.PI");
    expect(output).toContain("console.log(2)");
  });
});
