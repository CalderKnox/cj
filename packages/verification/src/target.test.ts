import fs from "node:fs";
import vm from "node:vm";

import { parse } from "@babel/parser";
import * as t from "@babel/types";
import { deobfuscate, deobfuscateAsync } from "cj";
import { describe, expect, it } from "vitest";

const targetPath = new URL("../../../sample/mssdk.min.js", import.meta.url);

describe("integration: sample/mssdk.min.js", () => {
  it("normalizes the hoisted declaration block into single declarations and still parses", () => {
    const source = fs.readFileSync(targetPath, "utf-8");
    const output = deobfuscate(source, { filename: "target.js" });

    // 输出必须是合法 JS
    expect(() =>
      parse(output, { sourceType: "script", allowReturnOutsideFunction: true })
    ).not.toThrow();

    // 语句位置不应残留逗号表达式：一条语句只做一次赋值。
    const ast = parse(output, {
      sourceType: "script",
      allowReturnOutsideFunction: true,
    });
    let statementSequences = 0;

    t.traverseFast(ast, (node) => {
      if (
        node.type === "ExpressionStatement" &&
        node.expression?.type === "SequenceExpression"
      ) {
        statementSequences++;
      }
    });

    expect(statementSequences).toBe(0);

    // 原文件顶部是 `var t,r,...;w=!0,g="A$!",...`
    // 常量折叠后 !0 → true，合并后再由 single-bindings pass 拆成单一声明
    const normalized = output.replaceAll(/\s+/g, " ");

    expect(normalized).toMatch(
      /\bvar w = true; var g = "A\$!"; var A = 77; var I = "7SK"/
    );

    // 常量折叠与逻辑短路也应生效
    expect(normalized).not.toContain("!0");

    // 原来的“裸声明 + 后续逗号赋值”形态不应再出现
    expect(normalized).not.toMatch(
      /var t, r, i, o, e, u, f, c, a, v, s, d, h, l, w, g, A, I, p, Q, M, y, E, b, S, C; w = !0/
    );
  }, 60_000);

  it("is idempotent", () => {
    const source = fs.readFileSync(targetPath, "utf-8");
    const once = deobfuscate(source);
    const twice = deobfuscate(once);

    expect(twice).toBe(once);
  }, 60_000);
});

const jsfuckPath = new URL("../../../sample/jsfuck.js", import.meta.url);

describe("integration: sample/jsfuck.js", () => {
  it("folds bracket-notation literals without executing the payload", () => {
    const source = fs.readFileSync(jsfuckPath, "utf-8");
    const output = deobfuscate(source, { filename: "jsfuck.js" });

    expect(() =>
      parse(output, { sourceType: "script", allowReturnOutsideFunction: true })
    ).not.toThrow();

    // `[][[]]`（JSFuck 的 undefined）应已被折叠；剩余的是原型继承的
    // Function 构造器调用，必须保持原样，绝不能在变换期求值。
    expect(output).not.toContain("[][[]]");
    expect(output).toContain("[].fill");
    expect(output.length).toBeLessThan(1200);
    expect(deobfuscate(output)).toBe(output);
  }, 30_000);
});

const jsconfuserPath = new URL(
  "../../../sample/jsconfuser.js",
  import.meta.url
);
const TARGET_CALL = /console(?:\["log"\]|\.log)\(target\(\s*3\s*,\s*4\s*\)\);?/;

function runWithTargetArgs(code: string, a: number, b: number) {
  const source = code.replace(TARGET_CALL, `console.log(target(${a}, ${b}));`);
  const logs: string[] = [];

  vm.runInNewContext(
    source,
    {
      console: {
        log: (...args: string[]) => {
          logs.push(args.join(" "));
        },
      },
    },
    { timeout: 2000 }
  );

  return logs;
}

describe("integration: sample/jsconfuser.js", () => {
  it("unrolls the checksum state machine with equivalent behavior", () => {
    const source = fs.readFileSync(jsconfuserPath, "utf-8");
    const output = deobfuscate(source, { filename: "jsconfuser.js" });

    expect(() =>
      parse(output, { sourceType: "script", allowReturnOutsideFunction: true })
    ).not.toThrow();

    expect(output).not.toContain("while (");
    expect(output).not.toContain("switch (");
    expect(output.length).toBeLessThan(5000);

    const targetArgs: [number, number][] = [
      [3, 4],
      [0, 0],
      [1, 1],
      [10, 1],
      [-5, 20],
      [100, -100],
      [7, 5],
      [20, 20],
    ];

    for (const [a, b] of targetArgs) {
      expect(runWithTargetArgs(output, a, b)).toEqual(
        runWithTargetArgs(source, a, b)
      );
    }

    expect(deobfuscate(output)).toBe(output);
  }, 60_000);
});

describe("integration: sample/jsconfuser.js (sandbox)", () => {
  it("folds decoder calls whose arguments only become literals after dispatcher unrolling", async () => {
    const source = fs.readFileSync(jsconfuserPath, "utf-8");
    const output = await deobfuscateAsync(source, {
      sandbox: true,
      sandboxOptions: { timeoutMs: 3000 },
    });

    expect(() =>
      parse(output, { sourceType: "script", allowReturnOutsideFunction: true })
    ).not.toThrow();

    // 4 个索引解码调用展开后成为静态键；只剩函数声明本身。
    expect(output.match(/__p_zVek_cff_xor\(/g)?.length ?? 0).toBe(1);
    expect(output).toContain("console.log(11)");
  }, 60_000);
});

const sojsonPath = new URL("../../../sample/sojson.v7.js", import.meta.url);

describe("integration: sample/sojson.v7.js", () => {
  it("replays the rotating table prelude and preserves the completion value", async () => {
    const source = fs.readFileSync(sojsonPath, "utf-8");
    const output = await deobfuscateAsync(source, {
      sandbox: true,
      sandboxOptions: { timeoutMs: 3000 },
    });
    const run = (code: string) =>
      vm.runInNewContext(code, { console: { log() {} } }, { timeout: 5000 });

    expect(output).not.toContain("_0x1d6db6(4899");
    expect(output).toContain('"width"');
    expect(run(output)).toBe(run(source));
    expect(run(source)).toBe("width");
  }, 120_000);
});

const obfuscatorPath = new URL(
  "../../../sample/obfuscator-io.js",
  import.meta.url
);

function runLogging(code: string) {
  const logs: string[] = [];
  const value = vm.runInNewContext(
    code,
    {
      console: {
        log: (...args: string[]) => {
          logs.push(args.join(" "));
        },
      },
    },
    { timeout: 10_000 }
  );

  return { logs, value };
}

describe("integration: sample/obfuscator-io.js", () => {
  it("replays the rotation prelude and preserves console output", async () => {
    const source = fs.readFileSync(obfuscatorPath, "utf-8");
    const output = await deobfuscateAsync(source, {
      sandbox: true,
      sandboxOptions: { timeoutMs: 3000 },
    });

    expect(output).toContain('"main executed, num ="');
    expect(output).toContain('"test message"');
    expect(output).not.toContain("_0x489a5c(_0x374737");
    expect(runLogging(output)).toEqual(runLogging(source));
  }, 180_000);
});
