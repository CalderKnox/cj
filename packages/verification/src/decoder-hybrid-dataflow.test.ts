import vm from "node:vm";

import type { DeobfuscateOptions } from "@cj/restore/deobfuscate.js";
import { deobfuscateAsync } from "cj";
import { describe, expect, it } from "vitest";

const SANDBOX = { sandbox: true, sandboxOptions: { timeoutMs: 500 } };

function normalize(code: string) {
  return code.replaceAll(/\s+/g, " ").trim();
}

function execute(code: string) {
  try {
    return { ok: true, value: vm.runInNewContext(code) };
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
  } catch (error) {
    // SAFETY: vm.runInNewContext throws Error instances.
    return { ok: false, error: (error as Error).name };
  }
}

async function transform(code: string, options: DeobfuscateOptions = {}) {
  return normalize(await deobfuscateAsync(code, { ...SANDBOX, ...options }));
}

/** "hello" XOR 0x78。 */
const ENCODED = "\\x10\\x1d\\x14\\x14\\x17";

const XOR = `
function dec(s, k) {
  var r = "";
  for (var i = 0; i < s.length; i++) {
    r += String.fromCharCode(s.charCodeAt(i) ^ k);
  }
  return r;
}
`;

describe("hybrid dataflow decoder resolution", () => {
  it("resolves constants held in const/var bindings", async () => {
    const code = `
      ${XOR}
      var s = "${ENCODED}";
      var k = 0x80 - 8;
      var out = dec(s, k);
    `;

    const output = await transform(code);

    expect(output).toContain('var out = "hello";');
    expect(execute(`${output}\nout`)).toEqual({ ok: true, value: "hello" });
  });

  it("resolves constants produced by a single assignment", async () => {
    const code = `
      ${XOR}
      var s;
      s = "${ENCODED}";
      var k;
      k = 0x78;
      var out = dec(s, k);
    `;

    const output = await transform(code);

    expect(output).toContain('var out = "hello";');
  });

  it("resolves a constant alias callee", async () => {
    const code = `
      ${XOR}
      var s = "${ENCODED}";
      var d = dec;
      var out = d(s, 0x78);
    `;

    const output = await transform(code);

    expect(output).toContain('var out = "hello";');
  });

  it("resolves object and array constant tables", async () => {
    const object = await transform(`
      ${XOR}
      var s = "${ENCODED}";
      var T = { a: dec };
      var out = T.a(s, 0x78);
    `);

    expect(object).toContain('var out = "hello";');

    const array = await transform(`
      ${XOR}
      var s = "${ENCODED}";
      var A = [dec];
      var out = A[0](s, 0x78);
    `);

    expect(array).toContain('var out = "hello";');
  });

  it("resolves inline function expressions stored in a table", async () => {
    const code = `
      var s = "${ENCODED}";
      var T = {
        a: function (s, k) {
          var r = "";
          for (var i = 0; i < s.length; i++) {
            r += String.fromCharCode(s.charCodeAt(i) ^ k);
          }
          return r;
        },
      };
      var out = T.a(s, 0x78);
    `;

    const output = await transform(code);

    expect(output).toContain('var out = "hello";');
  });

  it("resolves the value after a single unconditional rebinding", async () => {
    const code = `
      ${XOR}
      var s = "not-the-payload";
      s = "${ENCODED}";
      var out = dec(s, 0x78);
    `;

    const output = await transform(code);

    expect(output).toContain('var out = "hello";');
  });

  it("refuses a binding assigned inside a loop", async () => {
    const code = `
      ${XOR}
      var s = "${ENCODED}";
      for (var i = 0; i < 1; i++) s = "not-the-payload";
      var out = dec(s, 0x78);
    `;

    const output = await transform(code);

    expect(output).not.toContain('var out = "hello"');
  });

  it("refuses a binding assigned on only one branch", async () => {
    const code = `
      ${XOR}
      var s = "${ENCODED}";
      if (process.env.DEBUG) s = "not-the-payload";
      var out = dec(s, 0x78);
    `;

    const output = await transform(code);

    expect(output).toContain("dec(");
    expect(output).not.toContain('var out = "hello"');
  });

  it("refuses bindings captured by nested functions", async () => {
    const code = `
      ${XOR}
      var s = "${ENCODED}";
      function mutate() { s = "not-the-payload"; }
      mutate();
      var out = dec(s, 0x78);
    `;

    const output = await transform(code);

    expect(output).not.toContain('var out = "hello"');
  });

  it("refuses calls on statistically unreachable branches", async () => {
    const code = `
      ${XOR}
      var s = "${ENCODED}";
      if (false) {
        var out = dec(s, 0x78);
      }
    `;

    const output = await transform(code);

    expect(output).toContain("dec(");
  });

  it("refuses a table whose property is later rewritten", async () => {
    const code = `
      ${XOR}
      var s = "${ENCODED}";
      var T = { a: dec };
      T.a = function () { return "evil"; };
      var out = T.a(s, 0x78);
    `;

    const output = await transform(code);

    expect(output).toContain("T.a(");
    expect(output).not.toContain('var out = "hello"');
  });

  it("refuses a table that escapes into an unknown call", async () => {
    const code = `
      ${XOR}
      var s = "${ENCODED}";
      var T = { a: dec };
      function mutate(table) { table.a = function () { return "evil"; }; }
      mutate(T);
      var out = T.a(s, 0x78);
    `;

    const output = await transform(code);

    expect(output).not.toContain('var out = "hello"');
  });

  it("bundles constant external bindings but rejects mutable ones", async () => {
    const constant = `
      var key = 0x78;
      function dec(s) {
        var r = "";
        for (var i = 0; i < s.length; i++) {
          r += String.fromCharCode(s.charCodeAt(i) ^ key);
        }
        return r;
      }
      var s = "${ENCODED}";
      var out = dec(s);
    `;

    const mutable = `
      let key = 0x78;
      key = 0x79;
      function dec(s) {
        var r = "";
        for (var i = 0; i < s.length; i++) {
          r += String.fromCharCode(s.charCodeAt(i) ^ key);
        }
        return r;
      }
      var s = "${ENCODED}";
      var out = dec(s);
    `;

    await expect(transform(constant)).resolves.toContain('var out = "hello"');

    const rejected = await transform(mutable);

    expect(rejected).toContain("dec(s)");
    expect(rejected).not.toContain('var out = "hello"');
  });

  it("refuses decoder arguments rewritten through the global object", async () => {
    // `var s` 是脚本顶层绑定，同时是全局属性；`globalThis.s = ...` 会改写
    // 它，因此不能用声明初始化器把实参证明成常量。
    const code = `
      ${XOR}
      var s = "${ENCODED}";
      globalThis.s = "not-the-payload";
      var out = dec(s, 0x78);
    `;

    const output = await transform(code);

    expect(output).toContain("dec(");
    expect(execute(`${output}\nout`)).toEqual(execute(`${code}\nout`));
  });

  it("refuses a table mutated through an array mutator", async () => {
    const code = `
      ${XOR}
      var s = "${ENCODED}";
      var A = [dec];
      A.splice(0, 1, function () { return "evil"; });
      var out = A[0](s, 0x78);
    `;

    const output = await transform(code);

    expect(output).toContain("A[0](");
    expect(execute(`${output}\nout`)).toEqual(execute(`${code}\nout`));
    expect(execute(`${output}\nout`)).toEqual({ ok: true, value: "evil" });
  });

  it("refuses a table aliased through a nested object literal", async () => {
    const code = `
      ${XOR}
      var s = "${ENCODED}";
      var T = { a: dec };
      var O = { T };
      O.T.a = function () { return "evil"; };
      var out = T.a(s, 0x78);
    `;

    const output = await transform(code);

    expect(output).toContain("T.a(");
    expect(execute(`${output}\nout`)).toEqual(execute(`${code}\nout`));
    expect(execute(`${output}\nout`)).toEqual({ ok: true, value: "evil" });
  });
});
