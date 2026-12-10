import { deobfuscate } from "@cj/restore/deobfuscate.js";
import { describe, expect, it } from "vitest";

/**
 * 嵌套字面量表的**静态成员链**：
 *
 *     const T = { a: { b: "x" } };
 *     console.log(T.a.b);          → "x"
 *
 * 只折叠“链的终点是原始值”的情况：中间对象从未被暴露，因此替换终点的
 * 原始值不会改变任何对象身份。任一引用暴露中间对象 / 动态键 / 写入 /
 * getter / 越界 / 非原始终点，都让整张表的嵌套折叠保守失效。
 */
describe("nested literal table chains", () => {
  it("folds nested object and array chains to a primitive", () => {
    const pairs: [string, string][] = [
      ['const T={a:{b:"x"}}; console.log(T.a.b);', 'console.log("x")'],
      [
        'const T=[["a","b"],["c","d"]]; console.log(T[0][1]);',
        'console.log("b")',
      ],
      ['const T={a:["x","y"]}; console.log(T.a[1]);', 'console.log("y")'],
      ['const T={a:[{b:"z"}]}; console.log(T.a[0].b);', 'console.log("z")'],
    ];

    for (const [source, expected] of pairs) {
      const output = deobfuscate(source);

      expect(output).toContain(expected);
    }
  });

  it("never folds an object/array terminal (identity is observable)", () => {
    for (const source of [
      'const T={a:{b:"x"}}; console.log(T.a);',
      'const T=[["a"]]; console.log(T[0]);',
    ]) {
      const output = deobfuscate(source);

      expect(output).toContain("console.log(T");
    }
  });

  it("refuses when an intermediate object escapes or is written", () => {
    for (const source of [
      'const T={a:{b:"x"}}; const O=T.a; O.b="y"; console.log(T.a.b);',
      'const T={a:{b:"x"}}; T.a.b="y"; console.log(T.a.b);',
      'const T={a:{b:"x"}}; delete T.a.b; console.log(T.a.b);',
    ]) {
      const output = deobfuscate(source);

      expect(output).toContain("T.a.b");
    }
  });

  it("refuses dynamic keys, getters, __proto__ and out-of-range steps", () => {
    for (const source of [
      'function f(k){ const T={a:{b:"x"}}; console.log(T[k].b); }',
      'const T={get a(){ return {b:"x"}; }}; console.log(T.a.b);',
      'const T={a:{__proto__:{b:"x"}}}; console.log(T.a.b);',
      'const T=[["a"]]; console.log(T[0][2]);',
    ]) {
      const output = deobfuscate(source);

      expect(output).not.toContain('console.log("x")');
    }
  });
});
