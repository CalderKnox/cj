import { verifyEquivalence } from "@cj/engine/equivalence.js";
import { deobfuscate } from "@cj/restore/deobfuscate.js";
import { describe, expect, it } from "vitest";

/**
 * 字符串字面量的 `split` 端点投影：
 *
 *     "a,b,c".split(",")[1]     → "b"
 *     "a,b,c".split(",").length → 3
 *
 * `split` 返回新数组（身份可观测），因此只有整条链继续静态索引 / 读
 * length 且终点是原始值时才折；字符串实参必须是常量，原型 split 不得被改写。
 */
describe("String.prototype.split projections", () => {
  it("folds terminal index and length reads", () => {
    const pairs: [string, string][] = [
      ['console.log("a,b,c".split(",")[1]);', 'console.log("b")'],
      ['console.log("a,b,c".split(",").length);', "console.log(3)"],
      ['console.log("abc".split("")[0]);', 'console.log("a")'],
      ['console.log("a,b".split(",",1)[0]);', 'console.log("a")'],
      ['console.log("abc".split()[0]);', 'console.log("abc")'],
    ];

    for (const [source, expected] of pairs) {
      expect(deobfuscate(source)).toContain(expected);
    }
  });

  it("never folds an exposed split array", () => {
    for (const source of [
      'console.log("a,b".split(","));',
      'const S="a,b".split(","); console.log(S.length);',
    ]) {
      expect(deobfuscate(source)).toContain(".split(");
    }
  });

  it("refuses rewritten String.prototype.split", () => {
    for (const source of [
      'String.prototype.split=function(){return ["x"]}; console.log("a,b".split(",")[0]);',
      'const S=String; S.prototype.split=function(){return ["x"]}; console.log("a,b".split(",")[0]);',
      'Object.defineProperty(String.prototype,"split",{value:function(){return ["x"]}}); console.log("a,b".split(",")[0]);',
      'Reflect.set(String.prototype,"split",function(){return ["x"]}); console.log("a,b".split(",")[0]);',
    ]) {
      expect(deobfuscate(source)).toContain(".split(");
    }
  });

  it("refuses dynamic args, regex separators and non-const receivers", () => {
    for (const source of [
      'function f(s){ console.log("a,b".split(s)[0]); }',
      'console.log("a1b".split(/\\d/)[0]);',
      'function f(T){ console.log(T.split(",")[0]); }',
      'console.log("a,b".split(",")[0]++);',
      'for ("a,b".split(",")[0] in obj) {}',
    ]) {
      expect(deobfuscate(source)).toContain("split");
    }
  });

  it("keeps the program behavior equivalent", async () => {
    const source = 'console.log("a,b,c".split(",")[2]);';
    const output = deobfuscate(source);
    const equivalence = await verifyEquivalence(source, output, {
      replays: 2,
    });

    expect(equivalence.status).toBe("equivalent");
  });

  it("refuses prototype aliases that rewrite split", () => {
    const output = deobfuscate(
      'Object.getPrototypeOf("").split=function(){return ["x"]}; console.log("a,b".split(",")[0]);'
    );

    expect(output).toContain(".split(");
  });
});
