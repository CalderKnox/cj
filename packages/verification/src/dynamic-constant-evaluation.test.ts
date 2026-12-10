import vm from "node:vm";

import type { DeobfuscateOptions } from "@cj/restore/deobfuscate.js";
import { deobfuscateAsyncWithEvidence } from "@cj/restore/deobfuscate.js";
import { deobfuscateAsync, rebuildBundle } from "cj";
import { describe, expect, it } from "vitest";

const SANDBOX = { sandbox: true, sandboxOptions: { timeoutMs: 1000 } };
const BASE64_GLOBALS = {
  atob: (value: string) => Buffer.from(value, "base64").toString("binary"),
};

function normalize(code: string) {
  return code.replaceAll(/\s+/g, " ").trim();
}

async function transform(code: string, options: DeobfuscateOptions = {}) {
  return normalize(await deobfuscateAsync(code, { ...SANDBOX, ...options }));
}

async function evidence(code: string, options: DeobfuscateOptions = {}) {
  return deobfuscateAsyncWithEvidence(code, { ...SANDBOX, ...options });
}

function execute(code: string, globals: vm.Context = {}) {
  try {
    return { ok: true, value: vm.runInNewContext(code, globals) };
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
  } catch (error) {
    // SAFETY: vm.runInNewContext throws Error instances.
    return { ok: false, error: (error as Error).name };
  }
}

/** 比较脚本完成值时必须显式读取 `out`；`var out = ...` 本身没有完成值。 */
function completionValue(code: string, globals: vm.Context = {}) {
  return execute(`${code}\n;out;`, globals);
}

describe("dynamic constant evaluation", () => {
  it("folds a decoder call whose argument uses a proven constant", async () => {
    const code = 'var s = "GVsbG8="; var out = atob("a".concat(s));';
    const output = await transform(code);

    expect(output).toContain('var out = "hello"');
    expect(completionValue(output, BASE64_GLOBALS)).toEqual(
      completionValue(code, BASE64_GLOBALS)
    );
  });

  it("folds JSON projections over proven constants", async () => {
    const code =
      'var s = "olleh"; var out = JSON.stringify([s].concat([s.length]));';
    const output = await transform(code);

    expect(output).toContain('var out = "[\\"olleh\\",5]"');
    expect(completionValue(output)).toEqual(completionValue(code));
  });

  it("folds multiple proven constants in one candidate", async () => {
    const code =
      'var a = "GVs", b = "bG8="; var out = atob("a".concat(a).concat(b));';
    const output = await transform(code);

    expect(output).toContain('var out = "hello"');
    expect(completionValue(output, BASE64_GLOBALS)).toEqual(
      completionValue(code, BASE64_GLOBALS)
    );
  });

  it("renames a strict-mode reserved binding instead of declaring it", async () => {
    const code =
      'var let = "olleh"; var out = let.split("").reverse().join("");';
    const output = await transform(code, { maxRounds: 1 });

    expect(output).toContain('var out = "hello"');
    expect(completionValue(output)).toEqual(completionValue(code));
  });

  it("avoids collisions with user identifiers that look like temporaries", async () => {
    const code =
      'var __cj_dynamic_constant_0 = "A"; var s = "olleh"; var out = (__cj_dynamic_constant_0 + s).split("").reverse().join("");';
    const output = await transform(code, { maxRounds: 1 });

    expect(output).toContain('var out = "helloA"');
    expect(completionValue(output)).toEqual(completionValue(code));
  });

  it("infers receiver kinds across constant expressions", async () => {
    const code =
      'var s = "olleh"; var a = (s + "!").split("").reverse().join(""); var b = s.length.toString();';
    const output = await transform(code, { maxRounds: 1 });

    expect(output).toContain('var a = "!hello"');
    expect(output).toContain('var b = "5"');
    expect(execute(`${output}\n;[a, b];`)).toEqual(
      execute(`${code}\n;[a, b];`)
    );
  });

  it("folds an undefined constant without emitting a shadowable identifier", async () => {
    const code = "var u = void 0; var out = String(u).concat('!');";
    const output = await transform(code);

    expect(output).toContain('var out = "undefined!"');
    expect(output).not.toMatch(/[=(,]\s*undefined\b/);
    expect(completionValue(output)).toEqual(completionValue(code));
  });

  it("folds in one round where the closed path needs a second round", async () => {
    const code = 'var s = "olleh"; var out = s.split("").reverse().join("");';

    await expect(transform(code, { maxRounds: 1 })).resolves.toContain(
      'var out = "hello"'
    );
    await expect(
      transform(code, { maxRounds: 1, dynamicConstants: false })
    ).resolves.toContain(".split(");
  });

  it("records dynamic constant evidence separately from closed expressions", async () => {
    const result = await evidence(
      'var s = "olleh"; var out = s.split("").reverse().join("");'
    );

    expect(result.stopReason).toBe("converged");
    expect(result.converged).toBe(true);
    expect(result.expressionStats?.dynamicConstants).toMatchObject({
      candidates: 1,
      replaced: 1,
      failed: 0,
      refused: 0,
    });
    expect(result.expressionStats?.replaced).toBe(0);
  });

  it("does not run without the sandbox opt-in", async () => {
    const code = 'var s = "olleh"; var out = s.split("").reverse().join("");';
    const output = normalize(await deobfuscateAsync(code, { maxRounds: 1 }));

    expect(output).toContain(".split(");
  });

  it("keeps a binding that may be reassigned", async () => {
    const code =
      'var s = "olleh"; s = readValue(); var out = s.split("").reverse().join("");';

    await expect(transform(code)).resolves.toContain(".split(");
  });

  it("keeps a binding written by a closure", async () => {
    const code =
      'var s = "olleh"; function g() { s = "x"; } g(); var out = s.split("").reverse().join("");';

    await expect(transform(code)).resolves.toContain(".split(");
  });

  it("keeps a read before initialization", async () => {
    const code = 'var out = s.split("").reverse().join(""); var s = "olleh";';

    await expect(transform(code)).resolves.toContain(".split(");
  });

  it("keeps a parameter read when arguments may alias it", async () => {
    const code =
      'function f(s) { arguments[0] = "x"; return s.split("").reverse().join(""); }';

    await expect(transform(code)).resolves.toContain(".split(");
  });

  it("keeps non-representable constants", async () => {
    const code = "var s = 0 / 0; var out = [s].join('');";

    await expect(transform(code)).resolves.toContain(".join(");
  });

  it("keeps non-primitive constants", async () => {
    const code = 'var s = ["o", "l"]; var out = s.concat([]).join("");';

    await expect(transform(code)).resolves.toContain(".concat(");
  });

  it("keeps non-primitive results", async () => {
    const code = 'var s = "abc"; var out = s.split("");';

    await expect(transform(code)).resolves.toContain(".split(");
  });

  it("keeps a program with a global-alias write", async () => {
    const code =
      'var s = "olleh"; globalThis.s = "x"; var out = s.split("").reverse().join("");';

    await expect(transform(code)).resolves.toContain(".split(");
  });

  it("keeps program-scope undefined / NaN / Infinity bindings", async () => {
    for (const name of ["undefined", "NaN", "Infinity"]) {
      const code = `var ${name} = "x"; var out = [${name}].join("");`;

      await expect(transform(code, { maxRounds: 1 })).resolves.toContain(
        `[${name}].join("")`
      );
    }
  });

  it("folds function-local undefined bindings from their initializer", async () => {
    const code =
      'function f() { var undefined = "x"; return [undefined].join(""); }';
    const output = await transform(code, { maxRounds: 1 });

    expect(output).toContain('return "x"');
  });

  it("keeps a binding whose value depends on a global-object write", async () => {
    const code =
      'var a = "abc"; globalThis.a = "xyz"; var b = a; var out = b.split("").reverse().join("");';
    const output = await transform(code, { maxRounds: 1 });

    expect(output).toContain(".split(");
    expect(completionValue(output)).toEqual(completionValue(code));
  });

  it("keeps a parameter that arguments may alias", async () => {
    const code =
      'function f(a) { a = "abc"; arguments[0] = "xyz"; return a.split("").reverse().join(""); } var out = f("q");';
    const output = await transform(code, { maxRounds: 1 });

    expect(output).toContain(".split(");
    expect(completionValue(output)).toEqual(completionValue(code));
  });

  it("keeps program-scope bindings when computed dynamic code exists", async () => {
    const code =
      'let x = "abc"; globalThis[String.fromCharCode(101, 118, 97, 108)]("x=\'z\'"); var out = x.split("").reverse().join("");';
    const output = await transform(code, { maxRounds: 1 });

    expect(output).toContain(".split(");
    expect(completionValue(output)).toEqual(completionValue(code));
  });

  it("keeps a method outside the deterministic allowlist", async () => {
    const code = 'var s = "olleh"; var out = s.normalize();';

    await expect(transform(code)).resolves.toContain(".normalize(");
  });

  it("keeps every sandbox expression when prototypes are tainted", async () => {
    const code =
      'Array.prototype.reverse = function () { return ["x"]; }; var s = "olleh"; var out = s.split("").reverse().join("");';

    await expect(transform(code)).resolves.toContain(".split(");
  });

  it("keeps expressions under direct eval", async () => {
    const code =
      'var s = "olleh"; eval("s = \'x\'"); var out = s.split("").reverse().join("");';

    await expect(transform(code)).resolves.toContain(".split(");
  });

  it("keeps expressions under with", async () => {
    const code =
      'var s = "olleh"; with (globalThis) { var out = s.split("").reverse().join(""); }';

    await expect(transform(code)).resolves.toContain(".split(");
  });

  it("rejects the option in rebuildBundle instead of executing input", () => {
    expect(() =>
      rebuildBundle("var a = 1;", { dynamicConstants: true })
    ).toThrow(/dynamic constant evaluation/);
  });
});
