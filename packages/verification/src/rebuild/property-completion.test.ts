import vm from "node:vm";

import { rebuildBundle } from "@cj/restore/rebuild.js";
import { deobfuscate } from "cj";
import fc from "fast-check";
import type { Arbitrary } from "fast-check";
import { describe, expect, it } from "vitest";

import { describeValueDetailed } from "../vv/harness/stable.js";

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- pipeline output is untyped at this boundary
const sourceText: (value: unknown) => string = (value) => {
  if (typeof value !== "string") {
    throw new TypeError("expected source text");
  }

  return value;
};

/**
 * 顶层完成值（script completion value）差分搜索。
 *
 * `deobfuscate()` / `rebuildBundle()` 会把 `var a; a = <expr>;` 合并成
 * `var a = <expr>;`。在脚本顶层这种合并会改变外部可观察的完成值，因此
 * `packages/restore/src/transformer/statement/completion-value.ts` 会保护处于完成值
 * 位置的声明。这里的生成器专门构造“完成值来自最后一条语句”的脚本：
 *
 *   - `var` / `let` / `const` 声明 + 赋值 / 仅声明后引用；
 *   - if / else、while / do-while / for、switch fallthrough、try/catch/finally、
 *     labeled statement、嵌套 block、末尾表达式语句；
 *   - 表达式也会抛错（getter / 类型错误 / bigint 混算），错误同样进入指纹。
 *
 * 每个脚本都在全新的 `vm.runInNewContext` 上下文里执行，直接比较脚本自身
 * 的完成值、抛出的错误和超时，而不是只看日志。
 *
 * 生成器覆盖声明 + 赋值对之后仍可能保留完成值的形态：空语句、尾部 `var`
 * 声明、`break` / `continue`、switch case 与 labeled block。脚本 / 块 / case
 * 的完成值取最后一条非空值，所以这些语句不会覆盖前面的值。`if (...) break;`
 * 这类条件跳转也在生成器里，同时防止死分支折叠把它改写成裸 `break`。
 */

const VM_TIMEOUT_MS = 250;
const VM_FILENAME = "cj-completion-case.js";

const BINARY_OPS = [
  "+",
  "-",
  "*",
  "/",
  "%",
  "**",
  "|",
  "&",
  "^",
  "<<",
  ">>",
  ">>>",
  "<",
  ">",
  "<=",
  ">=",
  "==",
  "!=",
  "===",
  "!==",
];

const UNARY_OPS = ["+", "-", "!", "~", "typeof ", "void "];

const PRIMITIVES = [
  "null",
  "undefined",
  "true",
  "false",
  "NaN",
  "Infinity",
  "-0",
  "1n",
  "2n",
  '""',
  '"a"',
  '"ab"',
  '"10"',
  '"Hello"',
  '"\\u0000a"',
  '"😀a"',
];

function expressionArbitrary() {
  const { expr } = fc.letrec((tie) => ({
    expr: fc.oneof(
      { maxDepth: 3, depthSize: "small" },
      fc.constantFrom(...PRIMITIVES),
      fc.integer({ min: -50, max: 50 }).map(String),
      fc.string({ maxLength: 6 }).map((value) => JSON.stringify(value)),
      fc
        .tuple(tie("expr"), fc.constantFrom(...BINARY_OPS), tie("expr"))
        .map(([left, op, right]) => `((${left}) ${op} (${right}))`),
      fc
        .tuple(fc.constantFrom(...UNARY_OPS), tie("expr"))
        .map(([op, operand]) => `(${op}(${operand}))`),
      fc
        .tuple(tie("expr"), tie("expr"), tie("expr"))
        .map(
          ([test, whenTrue, whenFalse]) =>
            `((${test}) ? (${whenTrue}) : (${whenFalse}))`
        ),
      fc
        .tuple(tie("expr"), tie("expr"))
        .map(([left, right]) => `((${left}), (${right}))`),
      fc
        .tuple(tie("expr"), tie("expr"))
        .map(([left, right]) => `((${left}) && (${right}))`),
      fc
        .tuple(tie("expr"), tie("expr"))
        .map(([left, right]) => `((${left}) || (${right}))`),
      fc
        .tuple(tie("expr"), tie("expr"))
        .map(([left, right]) => `((${left}) ?? (${right}))`),
      fc.tuple(tie("expr")).map(([value]) => `String(${value})`),
      fc.tuple(tie("expr")).map(([value]) => `(+(${value}))`),
      fc.tuple(tie("expr")).map(([value]) => `[(${value})]`),
      fc
        .tuple(tie("expr"), tie("expr"))
        .map(([left, right]) => `[(${left}), (${right})]`),
      fc.tuple(tie("expr")).map(([value]) => `({ a: (${value}) })`),
      fc.tuple(tie("expr")).map(([value]) => `({ a: (${value}) }).a`),
      fc.tuple(tie("expr")).map(([value]) => `\`v=\${${value}}\``)
    ),
  }));

  return expr;
}

const EXPR = expressionArbitrary();

const BOOLEAN = fc.oneof(
  fc.boolean().map(String),
  fc.constantFrom(
    "0",
    "1",
    '""',
    '"x"',
    "null",
    "undefined",
    "NaN",
    "[]",
    "({})"
  ),
  fc.integer({ min: -2, max: 2 }).map((value) => `(${value} !== 0)`)
);

/**
 * 叶子形态：声明 / 赋值 / 末尾表达式。
 *
 * 每一处声明使用构造期唯一的名字，因此 `let` / `const` 在同一个 switch
 * 词法作用域里也不会重复声明。
 */
function leafForm(id: string) {
  const value = `v_${id}`;
  const other = `w_${id}`;

  return fc.oneof(
    // 顶层 `var a; a = e;`：经典的完成值形态。
    fc.tuple(EXPR).map(([expr]) => `var ${value}; ${value} = ${expr};`),
    // let / const 的相邻声明。
    fc.tuple(EXPR).map(([expr]) => `let ${value}; ${value} = ${expr};`),
    fc.tuple(EXPR).map(([expr]) => `const ${value} = ${expr}; ${value};`),
    fc.tuple(EXPR).map(([expr]) => `let ${value} = ${expr}; ${value};`),
    fc.tuple(EXPR).map(([expr]) => `var ${value} = ${expr}; ${value};`),
    // 末尾表达式语句：完成值来自表达式本身。
    fc.tuple(EXPR).map(([expr]) => `${expr};`),
    // 声明 + 赋值不再位于完成值位置（后面的表达式覆盖了它）。
    fc
      .tuple(EXPR, EXPR)
      .map(
        ([first, second]) => `var ${value}; ${value} = ${first}; ${second};`
      ),
    fc
      .tuple(EXPR, EXPR)
      .map(([first, second]) => `var ${value} = ${first}; ${second};`),
    // 多次写入：合并后仍应保持最后一次的值。
    fc
      .tuple(EXPR, EXPR)
      .map(
        ([first, second]) =>
          `var ${value}; ${value} = ${first}; ${other}; ${other} = ${second}; ${value} + ${other};`
      ),
    // 完成值为 undefined 的形态。
    fc.tuple(EXPR).map(([expr]) => `void (${expr});`)
  );
}

/**
 * 递归形态：包装器在子形态之后可能追加空完成值语句（空语句、`var` 声明、
 * `break` / `continue`），这正是完成值必须“穿透”后续空值语句的语义。
 */
function programArbitrary() {
  const form: (depth: number, id: string) => Arbitrary<string> = (
    depth,
    id
  ) => {
    if (depth <= 0) {
      return leafForm(id);
    }

    const child = (suffix: string) => form(depth - 1, `${id}${suffix}`);

    return fc.oneof(
      { arbitrary: leafForm(id), weight: 3 },
      // 嵌套 block。
      fc.tuple(child("B")).map(([inner]) => `{ ${inner} }`),
      fc.tuple(child("N")).map(([inner]) => `{ { ${inner} } }`),
      // 子形态后追加保证空完成值的语句：值必须继续传播。
      fc.tuple(child("ES")).map(([inner]) => `{ ${inner} ; }`),
      fc.tuple(child("EV")).map(([inner]) => `{ ${inner} var t_${id}; }`),
      fc.tuple(child("EB")).map(([inner]) => `{ ${inner} {} }`),
      // if / else 与仅有 then 分支。
      fc
        .tuple(BOOLEAN, child("T"), child("E"))
        .map(
          ([test, whenTrue, whenFalse]) =>
            `if (${test}) { ${whenTrue} } else { ${whenFalse} }`
        ),
      fc
        .tuple(BOOLEAN, child("I"))
        .map(([test, inner]) => `if (${test}) { ${inner} }`),
      // 有界循环：子形态后可以直接 break / continue。
      fc
        .tuple(child("W"))
        .map(
          ([inner]) =>
            `var i_${id} = 0; while (i_${id} < 1) { i_${id}++; ${inner} }`
        ),
      fc
        .tuple(child("WB"))
        .map(
          ([inner]) =>
            `var i_${id} = 0; while (i_${id} < 1) { i_${id}++; ${inner} break; }`
        ),
      fc
        .tuple(child("WC"))
        .map(
          ([inner]) =>
            `var i_${id} = 0; while (i_${id} < 1) { i_${id}++; ${inner} continue; }`
        ),
      // 条件 break / continue：死分支折叠不能把 `if (true) break;` 变成裸 break。
      fc
        .tuple(child("WI"), BOOLEAN)
        .map(
          ([inner, test]) =>
            `var i_${id} = 0; while (i_${id} < 1) { i_${id}++; ${inner} if (${test}) break; }`
        ),
      fc
        .tuple(child("WJ"), BOOLEAN)
        .map(
          ([inner, test]) =>
            `var i_${id} = 0; while (i_${id} < 1) { i_${id}++; ${inner} if (${test}) continue; }`
        ),
      fc.tuple(child("D")).map(([inner]) => `do { ${inner} } while (false);`),
      fc
        .tuple(child("DB"))
        .map(([inner]) => `do { ${inner} break; } while (true);`),
      fc
        .tuple(child("F"))
        .map(
          ([inner]) =>
            `for (var j_${id} = 0; j_${id} < 1; j_${id}++) { ${inner} }`
        ),
      fc
        .tuple(child("FB"))
        .map(
          ([inner]) =>
            `for (var j_${id} = 0; j_${id} < 1; j_${id}++) { ${inner} break; }`
        ),
      // labeled statement。
      fc.tuple(child("L")).map(([inner]) => `lab_${id}: { ${inner} }`),
      fc
        .tuple(child("LB"))
        .map(([inner]) => `labb_${id}: { ${inner} break labb_${id}; }`),
      fc
        .tuple(child("LI"), BOOLEAN)
        .map(
          ([inner, test]) =>
            `labi_${id}: { ${inner} if (${test}) break labi_${id}; }`
        ),
      fc
        .tuple(child("LF"))
        .map(
          ([inner]) =>
            `labf_${id}: for (var k_${id} = 0; k_${id} < 1; k_${id}++) { ${inner} }`
        ),
      // try / catch / finally。
      fc
        .tuple(child("C"))
        .map(
          ([inner]) =>
            `try { throw new Error("boom"); } catch (err_${id}) { ${inner} }`
        ),
      fc
        .tuple(child("TC"), EXPR)
        .map(
          ([inner, tail]) =>
            `try { throw new Error("boom"); } catch (err_${id}) { ${inner} } finally { ${tail}; }`
        ),
      fc
        .tuple(child("TF"), EXPR)
        .map(([inner, tail]) => `try { ${inner} } finally { ${tail}; }`),
      fc
        .tuple(child("TE"), EXPR)
        .map(([inner, tail]) => `try { ${inner} ; } finally { ${tail}; }`),
      fc
        .tuple(child("CE"))
        .map(
          ([inner]) =>
            `try { throw new Error("boom"); } catch (err_${id}) { ${inner} ; }`
        ),
      // switch fallthrough：每个 case 的子形态整体作为该 case 的 consequent。
      fc
        .tuple(
          fc.integer({ min: 0, max: 2 }),
          child("S0"),
          child("S1"),
          child("SD")
        )
        .map(
          ([which, first, second, fallback]) =>
            `var sw_${id} = ${which}; switch (sw_${id}) { case 0: ${first} case 1: ${second} default: ${fallback} }`
        ),
      // switch：case 值后跟 break；从 case 0 fallthrough 到 case 1 后 break。
      fc
        .tuple(
          fc.integer({ min: 0, max: 2 }),
          child("B0"),
          child("B1"),
          child("BD")
        )
        .map(
          ([which, first, second, fallback]) =>
            `var swb_${id} = ${which}; switch (swb_${id}) { case 0: ${first} case 1: ${second} break; default: ${fallback} }`
        ),
      // 每个 case 都以 break 结束。
      fc
        .tuple(
          fc.integer({ min: 0, max: 2 }),
          child("X0"),
          child("X1"),
          child("XD")
        )
        .map(
          ([which, first, second, fallback]) =>
            `var sxb_${id} = ${which}; switch (sxb_${id}) { case 0: ${first} break; case 1: ${second} break; default: ${fallback} }`
        ),
      // switch + break：break 前只放表达式语句。
      fc
        .tuple(fc.integer({ min: 0, max: 2 }), EXPR, EXPR, EXPR)
        .map(
          ([which, first, second, fallback]) =>
            `var sb_${id} = ${which}; switch (sb_${id}) { case 0: ${first}; case 1: ${second}; break; default: ${fallback}; }`
        ),
      // labeled break：前面只有表达式语句。
      fc
        .tuple(EXPR)
        .map(([expr]) => `lblb_${id}: { ${expr}; break lblb_${id}; }`)
    );
  };

  return form(2, "P");
}

const PROGRAM = programArbitrary();

/** 去掉堆栈位置信息，避免同样的语义错误因行列号变化被判为不同。 */
function sanitizeMessage(message: string) {
  return String(message)
    .replaceAll(/\(<anonymous>:\d+:\d+\)/g, "(<anonymous>)")
    .replaceAll(
      new RegExp(`${VM_FILENAME.replace(".", "\\.")}:\\d+:\\d+`, "g"),
      VM_FILENAME
    )
    .replaceAll(/\n\s+at .*/g, "");
}

/**
 * 直接执行脚本并返回完成值 / 异常指纹。
 *
 * 使用 `vm.runInNewContext`（而不是包一层函数再读日志），因此脚本真正的
 * completion value 会被宿主观察到，与规范一致。
 *
 * @param {string} code
 * @returns {{
 *   ok: boolean,
 *   value?: string,
 *   error?: { name: string, message: string, code: string | null },
 *   timedOut: boolean,
 * }}
 */
function runCompletion(code: string) {
  try {
    const completion = vm.runInNewContext(
      code,
      {},
      {
        filename: VM_FILENAME,
        displayErrors: false,
        timeout: VM_TIMEOUT_MS,
      }
    );

    return { ok: true, value: describeValueDetailed(completion).text };
  } catch (error) {
    const errorCode =
      typeof error === "object" && error !== null && "code" in error
        ? error.code
        : undefined;
    const codeValue = typeof errorCode === "string" ? errorCode : null;
    const name =
      typeof error === "object" &&
      error !== null &&
      "name" in error &&
      typeof error.name === "string"
        ? error.name
        : "Error";
    const message =
      typeof error === "object" &&
      error !== null &&
      "message" in error &&
      typeof error.message === "string"
        ? error.message
        : String(error);

    return {
      ok: false,
      error: {
        name,
        message: sanitizeMessage(message),
        code: codeValue,
      },
      timedOut: codeValue === "ERR_SCRIPT_EXECUTION_TIMEOUT",
    };
  }
}

function expectSameCompletion(output: string, input: string, label: string) {
  expect(
    runCompletion(output),
    `${label}\n--- input ---\n${input}\n--- output ---\n${output}`
  ).toEqual(runCompletion(input));
}

describe("property: top-level completion value survives deobfuscate()", () => {
  it("keeps the script completion value, thrown errors and timeouts", () => {
    fc.assert(
      fc.property(PROGRAM, (code) => {
        const output = sourceText(deobfuscate(code));
        expect(output).toBeTypeOf("string");
        expectSameCompletion(output, code, "deobfuscate");
      }),
      { numRuns: 200, seed: 0xc0_de_10_01 }
    );
  }, 60_000);
});

describe("property: top-level completion value survives rebuildBundle()", () => {
  it("keeps the script completion value, thrown errors and timeouts", () => {
    fc.assert(
      fc.property(PROGRAM, (code) => {
        const result = rebuildBundle(code);
        expect(["verified", "reverted"]).toContain(result.audit.status);

        if (result.audit.status === "reverted") {
          expect(result.code).toBe(code);
        }

        expectSameCompletion(sourceText(result.code), code, "rebuildBundle");
      }),
      { numRuns: 200, seed: 0xc0_de_10_02 }
    );
  }, 60_000);
});

// ---------------------------------------------------------------------------
// 确定性回归：生成器覆盖的每一类形态都要保持完成值。这些用例正常通过；
// 一旦完成值保护回退，它们会立即变红。
// ---------------------------------------------------------------------------

const PRESERVED_CASES: readonly (readonly [string, string])[] = [
  ["top-level var declaration + assignment", "var a; a = 1;"],
  ["top-level let declaration + assignment", "let b; b = 2;"],
  ["const declaration then reference", "const c = 3; c;"],
  ["var initializer then reference", "var d = 4; d;"],
  [
    "if/else branch value",
    "if (true) { var a; a = 5; } else { var a; a = 6; }",
  ],
  ["if without else (taken)", "if (true) { var a; a = 7; }"],
  ["while body value", "var i = 0; while (i < 1) { i++; var a; a = 8; }"],
  [
    "do-while body value",
    "var j = 0; do { j++; var a; a = 9; } while (j < 1);",
  ],
  ["for body value", "for (var k = 0; k < 1; k++) { var a; a = 10; }"],
  [
    "switch fallthrough value",
    "var s = 0; switch (s) { case 0: var a; a = 11; case 1: var b; b = 12; }",
  ],
  [
    "switch break keeps earlier value",
    "switch (0) { case 0: 13; case 1: break; }",
  ],
  [
    "try/catch value",
    'try { throw new Error("x"); } catch (e) { var a; a = 14; }',
  ],
  ["try/finally value", "try { var a; a = 15; } finally { var z; z = 16; }"],
  ["labeled block value", "l: { var a; a = 17; }"],
  ["labeled block with terminal break", "l: { 18; break l; }"],
  ["labeled for value", "l: for (var m = 0; m < 1; m++) { var a; a = 19; }"],
  ["nested blocks value", "{ { var a; a = 20; } }"],
  ["terminal expression statement", "var a = 21; a + 1;"],
  ["declaration pair followed by terminal expression", "var a; a = 22; a + 1;"],
  // 后续语句保证空完成值：值必须继续传播。
  ["value before an empty statement", "var a; a = 1; ;"],
  ["value before an empty block", "var a; a = 1; {}"],
  ["value before a trailing var declaration", "{ var a; a = 1; var z; }"],
  ["value before a trailing var in try", "try { var a; a = 1; ; } finally {}"],
  [
    "value before a trailing var in catch",
    "try { throw 1; } catch (e) { var a; a = 1; ; }",
  ],
  [
    "switch-case value before break",
    "switch (0) { case 0: var a; a = 1; break; }",
  ],
  ["labeled-block value before break", "l: { var a; a = 1; break l; }"],
  ["while-body value before break", "while (1) { var a; a = 1; break; }"],
  ["for-body value before break", "for (;;) { var a; a = 1; break; }"],
  ["do-body value before break", "do { var a; a = 1; break; } while (1);"],
  [
    "while-body value before continue",
    "var i = 0; while (i < 1) { i++; var a; a = 1; continue; }",
  ],
  [
    "labeled-while value before break",
    "l: while (1) { var a; a = 1; break l; }",
  ],
];

describe("regression: completion value is preserved for covered forms", () => {
  for (const [name, code] of PRESERVED_CASES) {
    it(`deobfuscate keeps ${name}`, () => {
      expectSameCompletion(sourceText(deobfuscate(code)), code, "deobfuscate");
    });

    it(`rebuildBundle keeps ${name}`, () => {
      const result = rebuildBundle(code);
      expect(result.audit.status).toBe("verified");
      expectSameCompletion(sourceText(result.code), code, "rebuildBundle");
    });
  }
});

describe("regression: thrown errors stay identical", () => {
  const cases: readonly (readonly [string, string])[] = [
    ["terminal error", 'var a; a = 1; throw new Error("boom");'],
    ["terminal type error", "var a; a = 1; null.property;"],
    ["bigint mixed arithmetic", "var a; a = 1n + 1;"],
  ];

  for (const [name, code] of cases) {
    it(`deobfuscate keeps ${name}`, () => {
      expectSameCompletion(sourceText(deobfuscate(code)), code, "deobfuscate");
    });

    it(`rebuildBundle keeps ${name}`, () => {
      const result = rebuildBundle(code);
      expect(result.audit.status).toBe("verified");
      expectSameCompletion(sourceText(result.code), code, "rebuildBundle");
    });
  }
});

// ---------------------------------------------------------------------------
// 回归：死分支折叠曾把循环体末尾的 `if (true) break;` 改写成 `{ break; }`。
// `IfStatement` 会用 `UpdateEmpty(stmtCompletion, undefined)` 把空完成值变成
// `undefined`，而裸 `break` 的空完成值会被外层语句列表的 `UpdateEmpty` 用前
// 一条语句的值填充。因此完成值曾从 `undefined` 变成 `0`（循环体里 `i++`
// 的值）。修复后 `break` / `continue` 不再被视为可安全折叠的非空完成值。
// ---------------------------------------------------------------------------

function expectBaseline(code: string, value: string) {
  expect(runCompletion(code)).toEqual({ ok: true, value });
}

describe("regression: conditional break keeps the completion value", () => {
  const code =
    "var i = 0; for (; i < 1;) { i++; var a; a = 1; if (true) break; }";

  it("deobfuscate keeps the conditional-break completion value", () => {
    expectBaseline(code, "undefined");
    expectSameCompletion(deobfuscate(code), code, "deobfuscate");
  });

  it("rebuildBundle keeps the conditional-break completion value", () => {
    expectBaseline(code, "undefined");
    const result = rebuildBundle(code);
    expect(result.audit.status).toBe("verified");
    expectSameCompletion(result.code, code, "rebuildBundle");
  });
});
