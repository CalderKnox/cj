import { deobfuscate } from "@cj/restore/deobfuscate.js";
import { describe, expect, it } from "vitest";

import {
  expectOutputFragments,
  expectRetained,
  expectEquivalentOutput,
} from "./transform-assertions.js";

/**
 * `Object.keys/values/entries(<纯字面量对象>)` 的终点原始值投影：
 *
 *     Object.keys({a:1,b:2}).length   → 2
 *     Object.keys({a:1,b:2})[0]       → "a"
 *     Object.entries({a:1})[0][1]     → 1
 *
 * 结果数组本身可被观测（身份 / 后续 mutation），因此只有整条链继续
 * 索引 / 读 length 且终点是原始值时才折；实参必须是内联纯字面量对象。
 */
describe("Object literal global projections", () => {
  it("folds terminal primitive reads", () => {
    expectOutputFragments([
      ["console.log(Object.keys({a:1,b:2}).length);", "console.log(2)"],
      ["console.log(Object.keys({a:1,b:2})[0]);", 'console.log("a")'],
      ["console.log(Object.values({a:1,b:2})[1]);", "console.log(2)"],
      ["console.log(Object.entries({a:1})[0][0]);", 'console.log("a")'],
      ["console.log(Object.entries({a:1})[0][1]);", "console.log(1)"],
      ['console.log(Object.keys({2:"x",1:"y"})[0]);', 'console.log("1")'],
    ]);
  });

  it("never folds an exposed result array", () => {
    expectRetained("Object.", [
      "console.log(Object.keys({a:1}));",
      "console.log(Object.entries({a:1}));",
      "const K=Object.keys({a:1}); console.log(K.length);",
    ]);
  });

  it("refuses shadowed or rewritten Object and non-literal arguments", () => {
    expectRetained("Object.", [
      "function f(Object){ return Object.keys({a:1}).length; }",
      "Object.keys=function(){return []}; console.log(Object.keys({a:1}).length);",
      "globalThis.Object={keys(){return []}}; console.log(Object.keys({a:1}).length);",
      "const T={a:1}; console.log(Object.keys(T).length);",
      "console.log(Object.keys({get a(){return 1;}}).length);",
      "console.log(Object.keys({...x}).length);",
    ]);
  });

  it("keeps the program behavior equivalent", async () => {
    const source = "console.log(Object.entries({a:1,b:2})[1][1]);";
    await expectEquivalentOutput(source);
  });

  it("preserves array holes during own-property enumeration", () => {
    expect(deobfuscate("console.log(Object.keys([1,,3]).length);")).toContain(
      "console.log(2)"
    );
    expect(deobfuscate("console.log(Object.values([1,,3]).length);")).toContain(
      "console.log(2)"
    );
    expect(deobfuscate("console.log(Object.entries([1,,3])[1][0]);")).toContain(
      'console.log("2")'
    );

    const nested = deobfuscate("console.log(Object.values({a:[1,,3]})[0][1]);");

    expect(nested).not.toContain("console.log(null)");
  });

  it("refuses aliased, defined, deleted or reflected Object method writes", () => {
    expectRetained("Object.", [
      "const O=Object; O.keys=function(){return []}; console.log(Object.keys({a:1}).length);",
      "const O=globalThis.Object; O.keys=function(){return []}; console.log(Object.keys({a:1}).length);",
      'Object.defineProperty(Object,"keys",{value:function(){return []}}); console.log(Object.keys({a:1}).length);',
      "delete Object.keys; console.log(Object.keys({a:1}).length);",
      'Reflect.set(Object,"keys",function(){return []}); console.log(Object.keys({a:1}).length);',
      'Object["ke"+"ys"]=function(){return []}; console.log(Object.keys({a:1}).length);',
    ]);
  });

  it("never folds for-in or update targets", () => {
    expectRetained("Object.keys", [
      "for (Object.keys({a:1})[0] in obj) {}",
      "Object.keys({a:1})[0]++;",
    ]);
  });
});
