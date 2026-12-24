import { parse } from "@babel/parser";
import traverse from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import {
  EFFECT_CATEGORIES,
  classifyExpression,
  classifyExpressionEffects,
  classifyStatement,
  isPureExpression,
} from "@cj/analysis/effect-model.js";
import { describe, expect, it } from "vitest";

import { parseExpression, parseStatement } from "./helpers.js";

const required: <T>(value: T | undefined, label: string) => T = (
  value,
  label
) => {
  if (value === undefined) {
    throw new Error(`missing ${label}`);
  }

  return value;
};

type EffectCategory = (typeof EFFECT_CATEGORIES)[number];

/** 按 severity 顺序排序，用于断言 `classifyExpressionEffects` 的稳定顺序。 */
function effectOrder(categories: readonly EffectCategory[]) {
  return [...categories].sort(
    (left, right) =>
      EFFECT_CATEGORIES.indexOf(left) - EFFECT_CATEGORIES.indexOf(right)
  );
}

describe("effect model: MECE taxonomy", () => {
  it("exposes a closed, ordered category set", () => {
    expect(EFFECT_CATEGORIES).toEqual([
      "none",
      "read",
      "bind",
      "module",
      "call",
      "env",
      "write",
      "async",
      "control",
      "meta",
    ]);
    expect(new Set(EFFECT_CATEGORIES).size).toBe(EFFECT_CATEGORIES.length);
  });

  it.each([
    ["1", "none"],
    ['"x"', "none"],
    ["null", "none"],
    ["1 + 2 * 3", "none"],
    ["`a${1}b`", "none"],
    ["[1, 2, 3]", "none"],
    ["({ a: 1 })", "none"],
    ["function () {}", "none"],
    ["() => 1", "none"],
    ["x", "read"],
    ["a.b", "read"],
    ["a[b]", "call"],
    ["f()", "call"],
    ["new C()", "call"],
    ["tag`x`", "call"],
    ["[...x]", "call"],
    ["({ [k]: 1 })", "call"],
    ["a = 1", "write"],
    ["a += 1", "write"],
    ["a++", "write"],
    ["delete a.b", "write"],
    ["await x", "async"],
    ["yield 1", "async"],
    ["import('x')", "async"],
    ["eval('1')", "meta"],
    ["new Function('1')", "meta"],
    ["setTimeout(f, 1)", "env"],
    ["console.log(1)", "env"],
    ["Math.random()", "env"],
    ["fetch('x')", "env"],
    ["typeof x", "read"],
    // 对象 → 原始值转换会调用用户 valueOf / toString，绝不能归入 none。
    ["+{ valueOf() { return 1; } }", "call"],
    ["-{ valueOf() { return 1; } }", "call"],
    ["1 + { valueOf() { return 1; } }", "call"],
    ['`${ { toString() { return "x"; } } }`', "call"],
    ["({ [ { toString() { return 'k'; } } ]: 1 })", "call"],
    ["[1][{ toString() { return 0; } }]", "call"],
    // 常量操作数上抛异常的运算符属于 control，而不是 none。
    ["1n + 1", "control"],
    ["+1n", "control"],
    ["0n / 0n", "control"],
    ["1 in 1", "control"],
    // `in` / `instanceof` 可能抛异常或触发 Proxy trap / @@hasInstance。
    ["a in b", "call"],
    ["1 instanceof f", "call"],
    ["({}) instanceof ({})", "call"],
  ])("classifies %s as %s", (source, expected) => {
    const node = parseExpression(source);

    expect(classifyExpression(node)).toBe(expected);
  });

  it.each([
    ["var x = 1;", "bind"],
    ["function f() {}", "bind"],
    ["class C {}", "bind"],
    ["if (a) b();", "control"],
    ["for (;;) break;", "control"],
    ["try { f(); } finally {}", "control"],
    ["throw 1;", "control"],
    ["return 1;", "control"],
    ["break;", "control"],
    ["continue;", "control"],
    ["import x from 'm';", "module"],
    ["export const x = 1;", "module"],
    ["export default 1;", "module"],
    ["export default f();", "call"],
    ["with (o) {}", "meta"],
    ["debugger;", "meta"],
    [";", "none"],
    // for 头部是表达式而不是语句；for-in/of 左值也可以是声明。
    ["for (i = 0; i < 1; i++) break;", "control"],
    ["for (const k in o) break;", "control"],
    ["for (var k of o) break;", "control"],
  ])("classifies statement %s as %s", (source, expected) => {
    const node = source.startsWith("export")
      ? parse(source, { sourceType: "module" }).program.body[0]
      : parseStatement(source);

    expect(classifyStatement(node)).toBe(expected);
  });

  it("is total and single-valued for every probe", () => {
    const sources = [
      "1",
      "x",
      "a.b",
      "a?.[b]",
      "f()",
      "f?.()",
      "new C()",
      "tag`x`",
      "class {}",
      "class { static x = f(); }",
      "class { static { f(); } }",
      "({ get x() { return 1; } })",
      "({ ...o })",
      "[...o]",
      "({ [k]: f() })",
      "`${f()}`",
      "a = 1",
      "delete a.b",
      "a++",
      "await x",
      "yield 1",
      "import('m')",
      "eval('1')",
      "new Function('1')",
      "Math.random()",
      "typeof x",
      "({}) instanceof ({})",
      "1n + 1",
    ];

    for (const source of sources) {
      const node = parseExpression(source);
      const effects = classifyExpressionEffects(node);
      const category = classifyExpression(node);

      expect(effects.length, source).toBeGreaterThan(0);
      expect(new Set(effects).size, source).toBe(effects.length);

      for (const effect of effects) {
        expect(EFFECT_CATEGORIES, source).toContain(effect);
      }

      expect(effectOrder(effects), source).toEqual(effects);
      expect(category, source).toBe(effects.at(-1));
      expect(EFFECT_CATEGORIES, source).toContain(category);
    }
  });

  it("never classifies a user-observable effect as none", () => {
    const effectful = [
      "x",
      "a.b",
      "a?.[b]",
      "f()",
      "f?.()",
      "new C()",
      "tag`x`",
      "[...o]",
      "({ ...o })",
      "a = 1",
      "delete a.b",
      "a++",
      "await x",
      "yield 1",
      "import('m')",
      "eval('1')",
      "with (o) {}",
      "+{ valueOf() { return 1; } }",
      "1 + { valueOf() { return 1; } }",
      '`${ { toString() { return "x"; } } }`',
      "({ [ { toString() { return 'k'; } } ]: 1 })",
      "1n + 1",
      "+1n",
      "1 in 1",
      "({}) instanceof ({})",
    ];

    for (const source of effectful) {
      const isStatement = source.startsWith("with ");

      const category = isStatement
        ? classifyStatement(parseStatement(source))
        : classifyExpression(parseExpression(source));

      expect(category, source).not.toBe("none");
    }
  });

  it("takes the highest-severity category for compound expressions", () => {
    expect(classifyExpression(parseExpression("a + f()"))).toBe("call");
    expect(classifyExpression(parseExpression("f() + (a = 1)"))).toBe("write");
    expect(classifyExpression(parseExpression("eval(f())"))).toBe("meta");
    expect(classifyExpression(parseExpression("await f()"))).toBe("async");
  });
});

describe("effect model: purity", () => {
  it.each([
    "1",
    '"x"',
    "1 + 2",
    "!0",
    "`a${1}b`",
    "[1, 2, 3]",
    "({ a: 1, b: 2 })",
    "function () {}",
    "() => 1",
    "void 0",
  ])("treats %s as pure", (source) => {
    expect(isPureExpression(parseExpression(source))).toBe(true);
  });

  it.each([
    "x",
    "a.b",
    "f()",
    "a = 1",
    "a++",
    "delete a.b",
    "await x",
    "yield 1",
    "[...x]",
    "({ [k]: 1 })",
    "({ ...x })",
    "new C()",
    "tag`x`",
    "class {}",
    "this",
  ])("treats %s as effectful", (source) => {
    expect(isPureExpression(parseExpression(source))).toBe(false);
  });

  it("rejects typeof of an unbound identifier (global accessor hazard)", () => {
    const ast = parse(
      "function f() { var local; typeof local; typeof __missing__; }"
    );

    const expressions: NodePath<t.Expression>[] = [];

    traverse(ast, {
      ExpressionStatement(path) {
        expressions.push(path.get("expression"));
      },
    });

    const declared = required(expressions[0], "declared expression");
    const unbound = required(expressions[1], "unbound expression");

    // 已初始化的 var 绑定在作用域入口即存在，读取不会抛异常，也没有 getter。
    expect(isPureExpression(declared.node, declared)).toBe(true);
    // 未绑定标识符可能解析到 globalThis 上的访问器属性：
    // Object.defineProperty(globalThis, "x", { get() { ... } }); typeof x
    // 会触发 getter，因此必须 fail-closed。
    expect(isPureExpression(unbound.node, unbound)).toBe(false);
  });
});
