import { deobfuscate } from "@cj/restore/deobfuscate.js";
import { describe, expect, it } from "vitest";

import {
  expectOutputFragments,
  expectRetained,
} from "./transform-assertions.js";

/**
 * 字面量数组上的其他只读、原语返回方法：
 *
 *     const T = ["a", "b", "c"];
 *     T.join("-")     → "a-b-c"
 *     T.at(-1)        → "c"
 *     T.indexOf("b")  → 1
 *     T.includes("z") → false
 *
 * 与 slice 同一信任边界：原始常量元素、常量实参、原型方法未被改写、
 * 结果是原始值。非白名单方法、动态实参、对象元素、间接 `.call` 都保持原样。
 */
describe("literal table read-only array methods", () => {
  it("folds join/at/indexOf/lastIndexOf/includes to primitives", () => {
    expectOutputFragments([
      [
        'const T=["a","b","c"]; console.log(T.join("-"));',
        'console.log("a-b-c")',
      ],
      ["const T=[1,2,3]; console.log(T.join());", 'console.log("1,2,3")'],
      ['const T=["a","b","c"]; console.log(T.at(-1));', 'console.log("c")'],
      ['const T=["a","b","c"]; console.log(T.indexOf("b"));', "console.log(1)"],
      ["const T=[1,2,1]; console.log(T.lastIndexOf(1));", "console.log(2)"],
      [
        'const T=["a","b","c"]; console.log(T.includes("z"));',
        "console.log(false)",
      ],
      [
        'const T=["a","b","c"]; console.log(T.includes("b"));',
        "console.log(true)",
      ],
    ]);
  });

  it("refuses rewritten prototype methods", () => {
    expectRetained("T.", [
      'Array.prototype.join=function(){return "x";}; const T=["a","b"]; console.log(T.join("-"));',
      'Array.prototype.indexOf=function(){return 99;}; const T=["a"]; console.log(T.indexOf("a"));',
    ]);
  });

  it("refuses dynamic arguments, object elements and non-array tables", () => {
    expectRetained("T.", [
      'function f(s){ const T=["a","b"]; console.log(T.join(s)); }',
      'const T=[{a:1}]; console.log(T.join("-"));',
      'const T={a:"x"}; console.log(T.join("-"));',
    ]);
  });

  it("refuses non-whitelisted methods and indirect calls", () => {
    expectRetained("T.", [
      'const T=["a","b"]; console.log(T.map((x)=>x).length);',
      'const T=["a","b"]; console.log(T.join.call(T,"-"));',
    ]);
  });

  it("refuses a mutated table", () => {
    const output = deobfuscate(
      'const T=["a","b"]; T[0]="z"; console.log(T.join("-"));'
    );

    expect(output).toContain("T.join");
  });

  it("refuses tagged-template and indirect member invocations", () => {
    expectRetained("T.a", [
      'Object.prototype.x=function(){this.a=2;return "";}; const T={a:1}; T.x`tag`; console.log(T.a);',
      'Object.prototype.x=function(){return "";}; const T={a:1}; T.x.call(null); console.log(T.a);',
    ]);
    expectRetained("T.c", [
      'const T={a:{b:1},c:"v"}; T.a.x(); console.log(T.c);',
      'const T={a:{b:1},c:"v"}; T.a.hasOwnProperty.call(null); console.log(T.c);',
      'const T={a:{b:1},c:"v"}; T.a.toString`tag`; console.log(T.c);',
    ]);
  });

  it("refuses prototype accessor reads that can rewrite the table", () => {
    expectRetained("T.a", [
      'Object.defineProperty(Object.prototype,"x",{get(){this.a=2;return 0;},configurable:true}); const T={a:1}; T.x; console.log(T.a);',
      'Object.defineProperty(Object.prototype,"x",{get(){this.a=2;return 0;},configurable:true}); const T={a:1}; const U=T; U.x; console.log(T.a);',
    ]);
  });
});
