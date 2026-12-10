import { verifyEquivalence } from "@cj/engine/equivalence.js";
import { deobfuscate } from "@cj/restore/deobfuscate.js";
import { describe, expect, it } from "vitest";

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
    const pairs: [string, string][] = [
      ["console.log(Object.keys({a:1,b:2}).length);", "console.log(2)"],
      ["console.log(Object.keys({a:1,b:2})[0]);", 'console.log("a")'],
      ["console.log(Object.values({a:1,b:2})[1]);", "console.log(2)"],
      ["console.log(Object.entries({a:1})[0][0]);", 'console.log("a")'],
      ["console.log(Object.entries({a:1})[0][1]);", "console.log(1)"],
      ['console.log(Object.keys({2:"x",1:"y"})[0]);', 'console.log("1")'],
    ];

    for (const [source, expected] of pairs) {
      expect(deobfuscate(source)).toContain(expected);
    }
  });

  it("never folds an exposed result array", () => {
    for (const source of [
      "console.log(Object.keys({a:1}));",
      "console.log(Object.entries({a:1}));",
      "const K=Object.keys({a:1}); console.log(K.length);",
    ]) {
      expect(deobfuscate(source)).toContain("Object.");
    }
  });

  it("refuses shadowed or rewritten Object and non-literal arguments", () => {
    for (const source of [
      "function f(Object){ return Object.keys({a:1}).length; }",
      "Object.keys=function(){return []}; console.log(Object.keys({a:1}).length);",
      "globalThis.Object={keys(){return []}}; console.log(Object.keys({a:1}).length);",
      "const T={a:1}; console.log(Object.keys(T).length);",
      "console.log(Object.keys({get a(){return 1;}}).length);",
      "console.log(Object.keys({...x}).length);",
    ]) {
      expect(deobfuscate(source)).toContain("Object.");
    }
  });

  it("keeps the program behavior equivalent", async () => {
    const source = "console.log(Object.entries({a:1,b:2})[1][1]);";
    const output = deobfuscate(source);
    const equivalence = await verifyEquivalence(source, output, {
      replays: 2,
    });

    expect(equivalence.status).toBe("equivalent");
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
    for (const source of [
      "const O=Object; O.keys=function(){return []}; console.log(Object.keys({a:1}).length);",
      "const O=globalThis.Object; O.keys=function(){return []}; console.log(Object.keys({a:1}).length);",
      'Object.defineProperty(Object,"keys",{value:function(){return []}}); console.log(Object.keys({a:1}).length);',
      "delete Object.keys; console.log(Object.keys({a:1}).length);",
      'Reflect.set(Object,"keys",function(){return []}); console.log(Object.keys({a:1}).length);',
      'Object["ke"+"ys"]=function(){return []}; console.log(Object.keys({a:1}).length);',
    ]) {
      expect(deobfuscate(source)).toContain("Object.");
    }
  });

  it("never folds for-in or update targets", () => {
    for (const source of [
      "for (Object.keys({a:1})[0] in obj) {}",
      "Object.keys({a:1})[0]++;",
    ]) {
      expect(deobfuscate(source)).toContain("Object.keys");
    }
  });
});
