import { describe, expect, it } from "vitest";

import { verifyEquivalence } from "../../src/engine/equivalence.js";
import { deobfuscateAsync } from "../../src/utils/deobfuscate.js";

/**
 * JSFuck 一类程序用“内建函数的源码文本”构造字符串：
 *
 *     ([].fill + [])[3]  // "function fill() {...}" 的第 3 个字符
 *
 * 这些读取落在原生函数 `Function.prototype.toString` 的边界上，纯静态
 * 值模型按设计拒绝它们。沙箱路径可以在封闭 QuickJS 中求出同一个字符，
 * 再用字面量替换；结果必须与原始程序在封闭运行时中可观测行为一致。
 */
const flatten = (code) => code.replaceAll(/\s+/g, " ");

describe("sandbox native-source reads", () => {
  it("folds JSFuck-style native-source character extraction", async () => {
    const source = "const s = ([].fill + [])[3] + ([].fill + [])[6];";
    const output = await deobfuscateAsync(source, { sandbox: true });

    expect(flatten(output)).toBe('const s = "co";');
    expect(output).not.toContain("[].fill");
  });

  it("keeps the program behavior equivalent in the closed runtime", async () => {
    const source = "const s = ([].fill + [])[3] + ([].fill + [])[6];";
    const output = await deobfuscateAsync(source, { sandbox: true });
    const equivalence = await verifyEquivalence(source, output, {
      replays: 2,
    });

    expect(equivalence.status).toBe("equivalent");
  });

  it("refuses when Array.prototype.fill is rewritten", async () => {
    const source =
      "Array.prototype.fill = function () {}; const s = ([].fill + [])[3];";
    const output = await deobfuscateAsync(source, { sandbox: true });

    expect(output).toContain("[].fill");
  });

  it("refuses when any prototype alias is rewritten", async () => {
    const source =
      "const A = Array; A.prototype.fill = function () {}; const s = ([].fill + [])[3];";
    const output = await deobfuscateAsync(source, { sandbox: true });

    expect(output).toContain("[].fill");
  });

  it("never folds write, delete, update or loop-target positions", async () => {
    for (const source of [
      "([].fill + [])[3] = 1;",
      "delete ([].fill + [])[3];",
      "([].fill + [])[3]++;",
      "++([].fill + [])[3];",
      "for (([].fill + [])[3] in obj) {}",
      "for (([].fill + [])[3] of arr) {}",
    ]) {
      const output = await deobfuscateAsync(source, { sandbox: true });

      expect(output).toContain("[].fill");
    }
  });

  it("refuses under direct eval", async () => {
    const source = 'eval("1"); const s = ([].fill + [])[3];';
    const output = await deobfuscateAsync(source, { sandbox: true });

    expect(output).toContain("[].fill");
  });

  it("refuses when a prototype member is deleted", async () => {
    for (const source of [
      "delete Array.prototype.fill; const s = ([].fill + [])[3];",
      "delete Object.prototype.toString; const s = ([].fill + [])[3];",
    ]) {
      const output = await deobfuscateAsync(source, { sandbox: true });

      expect(output).toContain("[].fill");
    }
  });

  it("refuses under indirect eval and the Function constructor", async () => {
    for (const source of [
      'const e = eval; e("Array.prototype.fill = undefined"); const s = ([].fill + [])[3];',
      'Function("Array.prototype.fill = undefined")(); const s = ([].fill + [])[3];',
    ]) {
      const output = await deobfuscateAsync(source, { sandbox: true });

      expect(output).toContain("[].fill");
    }
  });

  it("is deterministic and idempotent", async () => {
    const source = "const s = ([].fill + [])[3];";
    const first = await deobfuscateAsync(source, { sandbox: true });
    const second = await deobfuscateAsync(source, { sandbox: true });
    const third = await deobfuscateAsync(first, { sandbox: true });

    expect(first).toBe(second);
    expect(third).toBe(first);
  });
});
