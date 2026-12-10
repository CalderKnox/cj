import { deobfuscate } from "@cj/restore/deobfuscate.js";
import { restoreProgram } from "@cj/restore/restore.js";
import { describe, expect, it } from "vitest";

/**
 * 只读字面量表的**常量别名**：
 *
 *     const T = { a: "x" };
 *     const U = T;          // U 是 T 的常量别名
 *     console.log(U.a);     // 应折成 "x"
 *
 * 别名链只有在每个绑定都未被重赋值、且每个引用都是只读成员访问时才成立；
 * 任何写入、逃逸、重赋值或动态键都必须保持原样。
 */
const ORIGINAL =
  '(function(){ const T={a:"x"}; const U=T; console.log(T.a); })();';
const OBFUSCATED =
  '(function(){ const T={a:"x"}; const U=T; console.log(U.a); })();';

describe("bound-literal alias tables", () => {
  it("folds a constant alias of an object literal table", () => {
    const output = deobfuscate('const T={a:"x"}; const U=T; console.log(U.a);');

    expect(output).not.toContain("U.a");
    expect(output).toContain('console.log("x")');
  });

  it("recovers the same canonical form for aliased and direct reads", async () => {
    const direct = await restoreProgram(ORIGINAL, { replays: 2 });
    const aliased = await restoreProgram(OBFUSCATED, { replays: 2 });

    expect(direct.audit.status).toBe("verified");
    expect(aliased.audit.status).toBe("verified");
    expect(aliased.audit.equivalence.status).toBe("equivalent");
    expect(aliased.code).toBe(direct.code);
  });

  it("supports a bounded alias chain", () => {
    const output = deobfuscate(
      'const T={a:"x"}; const U=T; const V=U; console.log(V.a);'
    );

    expect(output).not.toContain("V.a");
    expect(output).toContain('console.log("x")');
  });

  it("refuses when the alias or table is written", () => {
    for (const source of [
      'const T={a:"x"}; const U=T; U.a="y"; console.log(U.a);',
      'const T={a:"x"}; const U=T; console.log(U.a); U.b=1;',
    ]) {
      expect(deobfuscate(source)).toContain("U.");
    }
  });

  it("refuses when the alias escapes as an argument", () => {
    const output = deobfuscate(
      'const T={a:"x"}; const U=T; console.log(U.a); consume(U);'
    );

    expect(output).toContain("U.a");
  });

  it("refuses when the alias binding is reassigned", () => {
    const output = deobfuscate(
      'const T={a:"x"}; let U=T; U=null; console.log(U.a);'
    );

    // 其它常量传播 pass 可以把 `U` 折成 `null`；这里只要求别名表折叠
    // 不把读取错误地折成表里的 "x"。
    expect(output).not.toContain('console.log("x")');
  });

  it("refuses missing keys and __proto__", () => {
    for (const source of [
      'const T={a:"x"}; const U=T; console.log(U.missing);',
      'const T={a:"x"}; const U=T; console.log(U.__proto__);',
    ]) {
      expect(deobfuscate(source)).toContain("U.");
    }
  });

  it("refuses a getter table", () => {
    const output = deobfuscate(
      'const T={get a(){ return "x"; }}; const U=T; console.log(U.a);'
    );

    expect(output).toContain("U.a");
  });

  it("refuses a root table initialized after the alias read", () => {
    for (const source of [
      'var U=T; var T={a:"x"}; console.log(U.a);',
      'if (false) { var T={a:"x"}; } var U=T; console.log(U.a);',
      'var U=T; var T=make(); function make(){ return {a:"x"}; } console.log(U.a);',
    ]) {
      expect(deobfuscate(source)).toContain("U.a");
    }
  });

  it("bounds alias chains at the depth limit", () => {
    const chain = (depth: number) => {
      let source = 'const T0={a:"x"};\n';

      for (let index = 1; index <= depth; index++) {
        source += `const T${index}=T${index - 1};\n`;
      }

      return `${source}console.log(T${depth}.a);`;
    };

    expect(deobfuscate(chain(8))).not.toContain("T8.a");
    expect(deobfuscate(chain(9))).toContain("T9.a");
  });

  it("refuses a chain written through globalThis", () => {
    for (const source of [
      'var T={a:"x"}; var U=T; globalThis.T={a:"y"}; console.log(U.a);',
      'var T={a:"x"}; var U=T; globalThis.U={a:"y"}; console.log(U.a);',
    ]) {
      expect(deobfuscate(source)).toContain("U.a");
    }
  });

  it("keeps root reads when the alias escapes", () => {
    const output = deobfuscate(
      'const T={a:"x"}; const U=T; consume(U); console.log(T.a);'
    );

    expect(output).toContain("T.a");
  });

  it("refuses a reassigned alias cycle", () => {
    const output = deobfuscate(
      'let T={a:"x"}; let U=T; T=U; console.log(U.a);'
    );

    expect(output).toContain("U.a");
  });

  it("handles alias tables declared inside a switch case", () => {
    const output = deobfuscate(
      'switch(1){ case 1: var T={a:"x"}; var U=T; console.log(U.a); }'
    );

    expect(output).toContain('console.log("x")');
  });
});
