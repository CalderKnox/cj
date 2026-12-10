import { verifyEquivalence } from "@cj/engine/equivalence.js";
import { deobfuscate } from "@cj/restore/deobfuscate.js";
import { describe, expect, it } from "vitest";

/**
 * 内联数组字面量的 `flat` / `concat` 端点投影：
 *
 *     [1,[2,[3]]].flat()[1]      → 2
 *     [1].concat([2,3],4)[2]     → 3
 *
 * 结果数组身份可观测，因此只有继续静态索引 / 读 length 且终点是原始值时
 * 才折。原型方法被改写、动态 / spread 实参、非内联数组接收者一律拒绝。
 */
describe("inline array flat/concat projections", () => {
  it("folds terminal index and length reads", () => {
    const pairs: [string, string][] = [
      ["console.log([1,[2,[3]]].flat()[1]);", "console.log(2)"],
      ["console.log([1,[2,[3]]].flat().length);", "console.log(3)"],
      ["console.log([1,[2,[3]]].flat(2)[2]);", "console.log(3)"],
      ["console.log([1].concat([2,3],4)[2]);", "console.log(3)"],
      ["console.log([1].concat([2,3]).length);", "console.log(3)"],
      ["console.log([1,,3].flat()[1]);", "console.log(3)"],
    ];

    for (const [source, expected] of pairs) {
      expect(deobfuscate(source)).toContain(expected);
    }
  });

  it("never folds an exposed result array", () => {
    for (const source of [
      "console.log([1,[2]].flat());",
      "console.log([1].concat([2]));",
      "const F=[1].concat([2]); console.log(F.length);",
    ]) {
      expect(deobfuscate(source)).toContain(
        source.includes("flat") ? ".flat(" : ".concat("
      );
    }
  });

  it("refuses rewritten Array.prototype.flat/concat", () => {
    for (const source of [
      "Array.prototype.flat=function(){return [9]}; console.log([1,[2]].flat()[0]);",
      "Array.prototype.concat=function(){return [9]}; console.log([1].concat([2])[0]);",
      "const A=Array; A.prototype.flat=function(){return [9]}; console.log([1,[2]].flat()[0]);",
      'Object.defineProperty(Array.prototype,"flat",{value:function(){return [9]}}); console.log([1,[2]].flat()[0]);',
      'Reflect.set(Array.prototype,"concat",function(){return [9]}); console.log([1].concat([2])[0]);',
    ]) {
      expect(deobfuscate(source)).toContain(
        source.includes(".flat(") ? ".flat(" : ".concat("
      );
    }
  });

  it("refuses dynamic/spread args, non-inline receivers and write targets", () => {
    for (const source of [
      "function f(d){ console.log([1,[2]].flat(d)[0]); }",
      "console.log([1].concat(...x)[0]);",
      "function f(T){ console.log(T.flat()[0]); }",
      "console.log([1,[2]].flat()[0]++);",
      "for ([1,[2]].flat()[0] in obj) {}",
    ]) {
      expect(deobfuscate(source)).toContain(
        source.includes("flat") ? "flat" : "concat"
      );
    }
  });

  it("keeps the program behavior equivalent", async () => {
    const source = "console.log([1,[2,[3]]].flat(2)[2]);";
    const output = deobfuscate(source);
    const equivalence = await verifyEquivalence(source, output, {
      replays: 2,
    });

    expect(equivalence.status).toBe("equivalent");
  });
});
