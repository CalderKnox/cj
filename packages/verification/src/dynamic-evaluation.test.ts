import vm from "node:vm";

import type { DeobfuscateOptions } from "@cj/restore/deobfuscate.js";
import { deobfuscateAsyncWithEvidence } from "@cj/restore/deobfuscate.js";
import { deobfuscate, deobfuscateAsync, rebuildBundle } from "cj";
import { describe, expect, it } from "vitest";

const SANDBOX = { sandbox: true, sandboxOptions: { timeoutMs: 1000 } };

function normalize(code: string) {
  return code.replaceAll(/\s+/g, " ").trim();
}

async function transform(code: string, options: DeobfuscateOptions = {}) {
  return normalize(await deobfuscateAsync(code, { ...SANDBOX, ...options }));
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

const BASE64_GLOBALS = {
  atob: (value: string) => Buffer.from(value, "base64").toString("binary"),
};

describe("sandbox closed-expression evaluation", () => {
  it("folds a split / reverse / join string chain", async () => {
    const code = 'var out = "olleh".split("").reverse().join("");';
    const output = await transform(code);

    expect(output).toContain('var out = "hello"');
    expect(execute(output)).toEqual(execute(code));
  });

  it("folds a decoder call whose argument needs dynamic evaluation", async () => {
    const code = 'var out = atob("aGVsbG8=".replace("GVs", "GVs"));';
    const output = await transform(code);

    expect(output).toContain('var out = "hello"');
    expect(execute(output, BASE64_GLOBALS)).toEqual(
      execute(code, BASE64_GLOBALS)
    );
  });

  it("folds JSON.stringify over a computed array", async () => {
    const code = "var out = JSON.stringify([1, 2, 3].slice(1));";
    const output = await transform(code);

    expect(output).toContain('var out = "[2,3]"');
    expect(execute(output)).toEqual(execute(code));
  });

  it("folds Object.keys projection followed by join", async () => {
    const code = 'var out = Object.keys({ b: 2, a: 1 }).join("");';
    const output = await transform(code);

    expect(output).toContain('var out = "ba"');
    expect(execute(output)).toEqual(execute(code));
  });

  it("records expression candidate evidence", async () => {
    const result = await deobfuscateAsyncWithEvidence(
      'var out = "olleh".split("").reverse().join("");',
      SANDBOX
    );

    expect(result.stopReason).toBe("converged");
    expect(result.converged).toBe(true);
    expect(result.expressionStats).toMatchObject({
      replaced: 1,
      failed: 0,
      refused: 0,
    });
    expect(result.expressionStats?.candidates).toBeGreaterThanOrEqual(1);
    expect(result.expressionStats?.rounds).toBeGreaterThan(0);
  });

  it("can be disabled without disabling decoder execution", async () => {
    const code = 'var out = "olleh".split("").reverse().join("");';
    const output = await transform(code, { dynamicEval: false });

    expect(output).toContain("split(");
  });

  it("does not run without the sandbox opt-in", async () => {
    const code = 'var out = "olleh".split("").reverse().join("");';
    const output = normalize(await deobfuscateAsync(code));

    expect(output).toContain("split(");
  });

  it("keeps a prototype-tainted chain", async () => {
    const direct =
      'Array.prototype.reverse = function () { return ["x"]; }; var out = "abc".split("").reverse().join("");';

    await expect(transform(direct)).resolves.toContain("reverse()");
  });

  it("keeps a chain when a prototype is rewritten through Reflect.set", async () => {
    const code =
      'Reflect.set(Array.prototype, "reverse", function () { return ["x"]; }); var out = "abc".split("").reverse().join("");';
    const output = await transform(code);

    expect(output).toContain("reverse()");
    expect(execute(output)).toEqual(execute(code));
  });

  it("keeps a decoder call when its global is rewritten", async () => {
    const code =
      'Object.assign(globalThis, { atob: function () { return "x"; } }); var out = atob("aGVsbG8=".replace("GVs", "GVs"));';
    const output = await transform(code);

    expect(output).toContain("atob(");
  });

  it("does not statically fold a decoder call whose global is rewritten", () => {
    const code =
      'Object.assign(globalThis, { atob: function () { return "x"; } }); var out = atob("aGVsbG8=");';
    const output = normalize(deobfuscate(code));

    expect(output).toContain("atob(");
  });

  it("does not fold free identifiers or host globals", async () => {
    for (const code of [
      'var out = window.name.split("").reverse().join("");',
      'var out = process.env.NAME.split("").reverse().join("");',
      'var out = globalThis.name.split("").reverse().join("");',
    ]) {
      await expect(transform(code)).resolves.toContain("split(");
    }
  });

  it("does not fold non-primitive results", async () => {
    const code = "var out = [1, 2].slice(0);";

    await expect(transform(code)).resolves.toContain("slice(");
  });

  it("does not fold expressions that throw in the sandbox", async () => {
    const code = 'var out = "a".repeat(-1);';
    const output = await transform(code);

    expect(output).toContain("repeat(");
  });

  it("does not fold nondeterministic builtins", async () => {
    const code = "var out = Math.random();";

    await expect(transform(code)).resolves.toContain("Math.random()");
  });

  it("does not subsume a native-source read with an outer expression", async () => {
    const code = 'var out = ([].fill + [])[3] + "x";';
    const output = await transform(code);

    expect(output).toContain('var out = "cx"');
    expect(output).not.toContain("native code");
    expect(execute(output)).toEqual(execute(code));
  });

  it("does not fold a chain with a derived-prototype rewrite", async () => {
    const code =
      'Object.defineProperty(Object.getPrototypeOf(""), "slice", { value: function () { return "x"; } }); var out = "hello".slice(1);';

    await expect(transform(code)).resolves.toContain("slice(1)");
  });
});

describe("rebuild purity with dynamic evaluation", () => {
  it("rejects the dynamicEval option instead of executing input", () => {
    expect(() => rebuildBundle("var a = 1;", { dynamicEval: true })).toThrow(
      /dynamic evaluation/
    );
  });
});
