import { deobfuscate } from "@cj/restore/deobfuscate.js";
import { describe, expect, it } from "vitest";

/**
 * 字面量数组上的只读 `slice` 投影：
 *
 *     const T = ["a", "b", "c"];
 *     T.slice(0, 2)[1]      → "b"
 *     T.slice(1).length     → 2
 *
 * 只折叠“终点是原始值”的投影；元素必须是原始常量（对象引用在 slice 后
 * 仍与源表共享，身份/后续写入可观测）。`Array.prototype.slice` 被改写、
 * 动态实参、结果数组整体暴露，都保持原样。
 */
describe("literal table slice projection", () => {
  it("folds slice index and length reads to primitives", () => {
    const pairs: [string, string][] = [
      [
        'const T=["a","b","c"]; console.log(T.slice(0,2)[1]);',
        'console.log("b")',
      ],
      [
        'const T=["a","b","c"]; console.log(T.slice(1).length);',
        "console.log(2)",
      ],
      ["const T=[1,2,3]; console.log(T.slice(-2)[0]);", "console.log(2)"],
      [
        'const T=["a","b","c"]; console.log(T.slice(1,2)[0]);',
        'console.log("b")',
      ],
      ['const T=["a","b","c"]; console.log(T.slice()[0]);', 'console.log("a")'],
    ];

    for (const [source, expected] of pairs) {
      expect(deobfuscate(source)).toContain(expected);
    }
  });

  it("never folds an exposed slice array (identity is observable)", () => {
    for (const source of [
      'const T=["a","b","c"]; console.log(T.slice(0,2));',
      'const T=["a","b","c"]; consume(T.slice(0,2));',
    ]) {
      expect(deobfuscate(source)).toContain("T.slice");
    }
  });

  it("refuses dynamic arguments and non-primitive elements", () => {
    for (const source of [
      'function f(s){ const T=["a","b","c"]; console.log(T.slice(s)[0]); }',
      "const T=[{a:1}]; console.log(T.slice(0)[0].a);",
      "const T=[[1]]; console.log(T.slice(0)[0][0]);",
    ]) {
      expect(deobfuscate(source)).toContain("T.slice");
    }
  });

  it("refuses a rewritten Array.prototype.slice", () => {
    for (const source of [
      'Array.prototype.slice=function(){ return []; }; const T=["a","b"]; console.log(T.slice(0,1)[0]);',
      'Object.defineProperty(Array.prototype,"slice",{value:function(){ return []; }}); const T=["a","b"]; console.log(T.slice(0,1)[0]);',
    ]) {
      expect(deobfuscate(source)).toContain("T.slice");
    }
  });

  it("refuses a mutated table", () => {
    const output = deobfuscate(
      'const T=["a","b"]; T[0]="z"; console.log(T.slice(0,2)[0]);'
    );

    expect(output).toContain("T.slice");
  });
});
