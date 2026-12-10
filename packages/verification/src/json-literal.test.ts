import { verifyEquivalence } from "@cj/engine/equivalence.js";
import { deobfuscate } from "@cj/restore/deobfuscate.js";
import { describe, expect, it } from "vitest";

/**
 * `JSON.stringify(<纯字面量数据>)`：
 *
 *     JSON.stringify({a:1,b:"x"})  →  '{"a":1,"b":"x"}'
 *
 * 只接受：未遮蔽的全局 `JSON`、未被改写的 `JSON.stringify`、单个常量
 * 字面量实参（对象 / 数组 / 原始值，无 getter / spread / 函数 / 调用）。
 * 结果直接是字符串，没有对象身份问题。
 */
describe("JSON.stringify on literal data", () => {
  it("folds object, array and nested literal values", () => {
    for (const source of [
      'console.log(JSON.stringify({a:1,b:"x"}));',
      "console.log(JSON.stringify([1,2,3]));",
      "console.log(JSON.stringify({a:[1,{b:true}],c:null}));",
      'console.log(JSON.stringify({1:"a",b:2}));',
      "console.log(JSON.stringify([void 0,1]));",
      "function f(){ return JSON.stringify({a:1}); }",
    ]) {
      expect(deobfuscate(source)).not.toContain("JSON.stringify");
    }
  });

  it("keeps the program behavior equivalent", async () => {
    const source = 'console.log(JSON.stringify({a:[1,{b:"x"}],c:null}));';
    const output = deobfuscate(source);
    const equivalence = await verifyEquivalence(source, output, {
      replays: 2,
    });

    expect(equivalence.status).toBe("equivalent");
  });

  it("refuses shadowed, reassigned or aliased JSON", () => {
    for (const source of [
      "function f(JSON){ return JSON.stringify({a:1}); }",
      'const JSON={stringify(){return "x";}}; console.log(JSON.stringify({a:1}));',
      'JSON.stringify=function(){return "x";}; console.log(JSON.stringify({a:1}));',
      'globalThis.JSON={stringify(){return "x";}}; console.log(JSON.stringify({a:1}));',
    ]) {
      expect(deobfuscate(source)).toContain("stringify");
    }
  });

  it("refuses replacer/space, non-literal arguments, getters and spread", () => {
    for (const source of [
      "console.log(JSON.stringify({a:1}, null, 2));",
      "console.log(JSON.stringify(f()));",
      "console.log(JSON.stringify({get a(){return 1;}}));",
      "console.log(JSON.stringify({...x}));",
      "console.log(JSON.stringify({a: x}));",
    ]) {
      expect(deobfuscate(source)).toContain("JSON.stringify");
    }
  });

  it("refuses inherited toJSON on objects and arrays", () => {
    for (const source of [
      'Object.prototype.toJSON=function(){return "x"}; console.log(JSON.stringify({a:1}));',
      'Array.prototype.toJSON=function(){return "x"}; console.log(JSON.stringify([1,2]));',
      'Object.defineProperty(Object.prototype,"toJSON",{value:function(){return "x"}}); console.log(JSON.stringify({a:1}));',
      'Reflect.set(Array.prototype,"toJSON",function(){return "x"}); console.log(JSON.stringify([1,2]));',
    ]) {
      expect(deobfuscate(source)).toContain("JSON.stringify");
    }
  });

  it("refuses any write, alias, delete or indirect use of JSON", () => {
    for (const source of [
      'JSON.stringify=function(){return "x"}; console.log(JSON.stringify({a:1}));',
      'const J=JSON; J.stringify=function(){return "x"}; console.log(JSON.stringify({a:1}));',
      "delete JSON.stringify; console.log(JSON.stringify({a:1}));",
      'Object.defineProperty(JSON,"stringify",{value:function(){return "x"}}); console.log(JSON.stringify({a:1}));',
      'Reflect.set(JSON,"stringify",function(){return "x"}); console.log(JSON.stringify({a:1}));',
      "console.log(JSON.stringify.call(JSON,{a:1}));",
      'const J=JSON; J.parse("{}"); console.log(JSON.stringify({a:1}));',
    ]) {
      expect(deobfuscate(source)).toContain("stringify");
    }
  });

  it("refuses computed keys and unary expressions over identifiers", () => {
    for (const source of [
      'function f(){console.log("side");return "a"} console.log(JSON.stringify({[f()]:1}));',
      "function g(x){ return JSON.stringify(-x); } console.log(g(5));",
    ]) {
      expect(deobfuscate(source)).toContain("JSON.stringify");
    }

    expect(deobfuscate("console.log(JSON.stringify(-1));")).toContain(
      'console.log("-1")'
    );
  });
});

describe("JSON.parse literal projections", () => {
  it("folds primitive roots and terminal reads", () => {
    const cases: [string, string][] = [
      ['console.log(JSON.parse("{\\"a\\":1}").a);', "console.log(1)"],
      ['console.log(JSON.parse("[1,2]").length);', "console.log(2)"],
      ['console.log(JSON.parse("[1,2]")[1]);', "console.log(2)"],
      ['console.log(JSON.parse("1"));', "console.log(1)"],
      ['console.log(JSON.parse("\\"x\\""));', 'console.log("x")'],
      ['console.log(JSON.parse("true"));', "console.log(true)"],
      ['console.log(JSON.parse("null"));', "console.log(null)"],
    ];

    for (const [source, expected] of cases) {
      expect(deobfuscate(source)).toContain(expected);
    }
  });

  it("folds JSON.parse projections consumed by JSON.stringify", () => {
    const cases: [string, string][] = [
      [
        'console.log(JSON.stringify(JSON.parse("{\\"a\\":1}").a));',
        'console.log("1")',
      ],
      [
        'console.log(JSON.stringify(JSON.parse("[1,2]").length));',
        'console.log("2")',
      ],
      [
        'console.log(JSON.stringify(JSON.parse("[1,2]")[1]));',
        'console.log("2")',
      ],
      ['console.log(JSON.stringify(JSON.parse("1")));', 'console.log("1")'],
      [
        'console.log(JSON.stringify(JSON.parse("{\\"a\\":1}")));',
        'console.log("{\\"a\\":1}")',
      ],
    ];

    for (const [source, expected] of cases) {
      expect(deobfuscate(source)).toContain(expected);
    }
  });

  it("keeps stringify(parse) behavior equivalent", async () => {
    const source =
      'console.log(JSON.stringify(JSON.parse("{\\"a\\":[1,2]}").a[1]));';
    const output = deobfuscate(source);
    const equivalence = await verifyEquivalence(source, output, {
      replays: 2,
    });

    expect(equivalence.status).toBe("equivalent");
  });

  it("keeps root object stringify(parse) behavior equivalent", async () => {
    const source = `console.log(JSON.stringify(JSON.parse('{"a":[1,2]}')));`;
    const output = deobfuscate(source);
    const equivalence = await verifyEquivalence(source, output, {
      replays: 2,
    });

    expect(equivalence.status).toBe("equivalent");
  });

  it("refuses stringify(parse) with non-constant input or rewritten JSON", () => {
    for (const source of [
      "console.log(JSON.stringify(JSON.parse(x).a));",
      'JSON.parse=function(){return {a:1}}; console.log(JSON.stringify(JSON.parse("{\\"a\\":1}").a));',
      'Object.prototype.toJSON=function(){return "x"}; console.log(JSON.stringify(JSON.parse("{\\"a\\":1}").a));',
      'console.log(JSON.stringify(JSON.parse("{\\"a\\":1}").a, null, 2));',
      'console.log(JSON.stringify(JSON.parse("{\\"a\\":1}", function(){return {a:1}}).a));',
      `Object.getPrototypeOf({}).__defineGetter__("toJSON", function(){ return function(){ return "x"; }; }); console.log(JSON.stringify(JSON.parse('{"a":1}')));`,
      `Object.getPrototypeOf([]).__defineSetter__("toJSON", function(){}); console.log(JSON.stringify(JSON.parse('[1,2]')));`,
      `var k="toJSON"; Object.getPrototypeOf({})[k]=function(){return "x";}; console.log(JSON.stringify(JSON.parse('{"a":1}')));`,
      `var k="toJSON"; Object.getPrototypeOf([])[k]=function(){return "x";}; console.log(JSON.stringify(JSON.parse('[1,2]')));`,
      `var k="toJSON"; var p=Object.getPrototypeOf({}); p[k]=function(){return "x";}; console.log(JSON.stringify(JSON.parse('{"a":1}')));`,
      `var k="toJSON"; Reflect.getPrototypeOf({})[k]=function(){return "x";}; console.log(JSON.stringify(JSON.parse('{"a":1}')));`,
    ]) {
      expect(deobfuscate(source)).toContain("JSON.stringify");
    }
  });

  it("keeps the program behavior equivalent", async () => {
    const source = 'console.log(JSON.parse("{\\"a\\":[1,2]}").a[1]);';
    const output = deobfuscate(source);
    const equivalence = await verifyEquivalence(source, output, {
      replays: 2,
    });

    expect(equivalence.status).toBe("equivalent");
  });

  it("refuses exposed objects/arrays, malformed JSON and dynamic input", () => {
    for (const source of [
      'console.log(JSON.parse("{\\"a\\":1}"));',
      'console.log(JSON.parse("[1,2]"));',
      'console.log(JSON.parse("{"));',
      "function f(s){ console.log(JSON.parse(s).a); }",
      'JSON.parse=function(){return {}}; console.log(JSON.parse("{}").a);',
      'globalThis.JSON={parse(){return {}}}; console.log(JSON.parse("{}").a);',
      'const J=JSON; J.parse=function(){return {}}; console.log(JSON.parse("{}").a);',
    ]) {
      expect(deobfuscate(source)).toContain("JSON.parse");
    }
  });
});
