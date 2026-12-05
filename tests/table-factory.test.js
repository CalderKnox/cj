import { describe, expect, it } from "vitest";

import { restoreProgram } from "../src/restore/restore.js";
import { deobfuscate } from "../src/utils/deobfuscate.js";

/**
 * 工厂返回的字面量表：
 *
 *     function make() { return ["a", "b"]; }
 *     const T = make();
 *     T[1]                     → "b"
 *
 * 工厂必须无参、纯、恰好返回一个字面量数组 / 对象，且可证明先于调用点
 * 初始化；带参数、调用、局部变量、重赋值或表写入都保持原样。
 */
describe("factory-returned literal tables", () => {
  it("folds reads from a pure literal factory", () => {
    const output = deobfuscate(
      'function make(){ return ["a","b"]; } const T=make(); console.log(T[1]);'
    );

    expect(output).not.toContain("T[1]");
    expect(output).toContain('console.log("b")');
  });

  it("supports arrow and function-expression factories", () => {
    for (const source of [
      'const make = () => ({ a: "x" }); const T = make(); console.log(T.a);',
      'const make = function(){ return { a: "x" }; }; const T = make(); console.log(T["a"]);',
    ]) {
      const output = deobfuscate(source);

      expect(output).toContain('console.log("x")');
    }
  });

  it("recovers the same canonical form for literal and factory reads", async () => {
    const original =
      '(function(){ function make(){ return ["a","b"]; } const T=make(); console.log("b"); })();';
    const obfuscated =
      '(function(){ function make(){ return ["a","b"]; } const T=make(); console.log(T[1]); })();';
    const direct = await restoreProgram(original, { replays: 2 });
    const folded = await restoreProgram(obfuscated, { replays: 2 });

    expect(direct.audit.status).toBe("verified");
    expect(folded.audit.status).toBe("verified");
    expect(folded.audit.equivalence.status).toBe("equivalent");
    expect(folded.code).toBe(direct.code);
  });

  it("refuses factories with parameters, calls, or local variables", () => {
    for (const source of [
      'function make(x){ return ["a","b"]; } const T=make(); console.log(T[1]);',
      "function make(){ return other(); } const T=make(); console.log(T[1]);",
      'function make(){ const x=["a","b"]; return x; } const T=make(); console.log(T[1]);',
    ]) {
      expect(deobfuscate(source)).toContain("T[1]");
    }
  });

  it("refuses a reassigned factory or a mutated table", () => {
    for (const source of [
      'function make(){ return ["a","b"]; } make = other; const T=make(); console.log(T[1]);',
      'function make(){ return ["a","b"]; } const T=make(); T[1]="z"; console.log(T[1]);',
    ]) {
      expect(deobfuscate(source)).toContain("T[1]");
    }
  });

  it("refuses factory calls with arguments or a non-identifier callee", () => {
    for (const source of [
      'function make(){ return ["a","b"]; } const T=make(1); console.log(T[1]);',
      'function make(){ return ["a","b"]; } const T=make.call(); console.log(T[1]);',
    ]) {
      expect(deobfuscate(source)).toContain("T[1]");
    }
  });

  it("requires the factory to be initialized before the call", () => {
    const late = deobfuscate(
      'const T=make(); const make=()=>["a","b"]; console.log(T[1]);'
    );
    const hoisted = deobfuscate(
      'const T=make(); function make(){ return ["a","b"]; } console.log(T[1]);'
    );

    expect(late).toContain("T[1]");
    expect(hoisted).toContain('console.log("b")');
  });

  it("refuses async and generator factories", () => {
    for (const source of [
      'async function make(){ return ["a","b"]; } const T=make(); console.log(T[1]);',
      'function* make(){ return ["a","b"]; } const T=make(); console.log(T[1]);',
    ]) {
      expect(deobfuscate(source)).toContain("T[1]");
    }
  });
});
