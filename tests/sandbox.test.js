import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import { afterAll, describe, expect, it } from "vitest";

import { runCli } from "../src/cli.js";
import { deobfuscate, deobfuscateAsync } from "../src/index.js";

const SANDBOX = { sandbox: true, sandboxOptions: { timeoutMs: 500 } };

function normalize(code) {
  return code.replaceAll(/\s+/g, " ").trim();
}

function execute(code) {
  try {
    return { ok: true, value: vm.runInNewContext(code) };
  } catch (error) {
    return { ok: false, error: error.name };
  }
}

async function transform(code, options = {}) {
  return normalize(await deobfuscateAsync(code, { ...SANDBOX, ...options }));
}

const XOR_DECODER = `
function dec(s, k) {
  var r = "";
  for (var i = 0; i < s.length; i++) {
    r += String.fromCharCode(s.charCodeAt(i) ^ k);
  }
  return r;
}
var out = dec("\\x10\\x1d\\x14\\x14\\x17", 0x78);
`;

const RC4_DECODER = `
function rc4(key, data) {
  var s = [], j = 0, x, res = "";
  for (var i = 0; i < 256; i++) s[i] = i;
  for (i = 0; i < 256; i++) {
    j = (j + s[i] + key.charCodeAt(i % key.length)) & 255;
    x = s[i]; s[i] = s[j]; s[j] = x;
  }
  i = 0; j = 0;
  for (var y = 0; y < data.length; y++) {
    i = (i + 1) & 255;
    j = (j + s[i]) & 255;
    x = s[i]; s[i] = s[j]; s[j] = x;
    res += String.fromCharCode(data.charCodeAt(y) ^ s[(s[i] + s[j]) & 255]);
  }
  return res;
}
var out = rc4("key", "c\\tX\\x81K");
`;

describe("QuickJS sandbox decoder execution", () => {
  it("executes a loop-based XOR decoder", async () => {
    const output = await transform(XOR_DECODER);

    expect(output).toContain('var out = "hello";');
    expect(execute(`${XOR_DECODER}\nout`)).toEqual({
      ok: true,
      value: "hello",
    });
    expect(execute(`${output}\nout`)).toEqual({ ok: true, value: "hello" });
  });

  it("executes an RC4 decoder", async () => {
    const output = await transform(RC4_DECODER);

    expect(output).toContain('var out = "hello";');
    expect(execute(`${output}\nout`)).toEqual({ ok: true, value: "hello" });
  });

  it("does not execute functions with external bindings", async () => {
    const code = `
      var key = 0x78;
      function dec(s) {
        var r = "";
        for (var i = 0; i < s.length; i++) {
          r += String.fromCharCode(s.charCodeAt(i) ^ key);
        }
        return r;
      }
      var out = dec("\\x10\\x1d\\x14\\x14\\x17");
    `;

    const output = await transform(code);
    expect(output).toContain("dec(");
    expect(output).not.toContain('var out = "hello"');
  });

  it("rejects this / arguments / unknown globals", async () => {
    for (const code of [
      'function dec(s) { return this.x; } var out = dec("a");',
      'function dec(s) { return arguments[0]; } var out = dec("a");',
      "function dec() { return window.x; } var out = dec();",
      'function dec() { return Math.random() > 0.5 ? "a" : "b"; } var out = dec();',
      'function dec() { return (0).constructor === Number ? "a" : "b"; } var out = dec();',
    ]) {
      const output = await transform(code);
      expect(output).toContain("dec(");
    }
  });

  it("skips non-primitive results", async () => {
    const code = "function dec() { return { a: 1 }; } var out = dec();";
    const output = await transform(code);

    expect(output).toContain("dec(");
  });

  it("enforces the string length limit", async () => {
    const code = 'function dec() { return "x".repeat(100); } var out = dec();';

    const output = await transform(code, {
      sandboxOptions: { timeoutMs: 500, maxStringLength: 50 },
    });

    expect(output).toContain("dec(");
  });

  it("enforces the time limit", async () => {
    const code = "function spin() { while (true) {} } var out = spin();";

    const output = await transform(code, {
      sandboxOptions: { timeoutMs: 50 },
    });

    expect(output).toContain("spin(");
  });

  it("does not execute when a used global is tainted", async () => {
    const code = `
      String.fromCharCode = function () { return "x"; };
      function dec(s) {
        var r = "";
        for (var i = 0; i < s.length; i++) {
          r += String.fromCharCode(s.charCodeAt(i) ^ 0x78);
        }
        return r;
      }
      var out = dec("\\x10\\x1d\\x14\\x14\\x17");
    `;

    const output = await transform(code);
    expect(output).toContain("dec(");
  });

  it("rejects prototype-tainted methods but allows unrelated local mutation", async () => {
    const tainted = `
      Array.prototype.push = function () { return 0; };
      function dec(s) {
        var a = [];
        a.push(s.charCodeAt(0));
        return String.fromCharCode(a[0]);
      }
      var out = dec("h");
    `;

    await expect(transform(tainted)).resolves.toContain("dec(");

    const unrelated = `
      var arr = [];
      arr.length = 0;
      function dec(s) {
        var r = "";
        for (var i = 0; i < s.length; i++) {
          r += String.fromCharCode(s.charCodeAt(i) ^ 0x78);
        }
        return r;
      }
      var out = dec("\\x10\\x1d\\x14\\x14\\x17");
    `;

    await expect(transform(unrelated)).resolves.toContain('var out = "hello";');
  });

  it("requires deobfuscateAsync for sandbox mode", () => {
    expect(() => deobfuscate("var a; a = 1;", { sandbox: true })).toThrow(
      /deobfuscateAsync/
    );
  });

  it("is equivalent to the sync API when sandbox is off", async () => {
    const code = "var a; a = 1;";
    await expect(deobfuscateAsync(code)).resolves.toBe(deobfuscate(code));
  });
});

describe("CLI sandbox integration", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cj-sandbox-"));
  const inputPath = path.join(directory, "input.js");

  afterAll(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("runs with --sandbox", async () => {
    fs.writeFileSync(inputPath, XOR_DECODER, "utf-8");

    const stdout = [];
    const stderr = [];

    const io = {
      stdout: { write: (chunk) => stdout.push(chunk) },
      stderr: { write: (chunk) => stderr.push(chunk) },
    };

    await expect(runCli([inputPath, "--sandbox"], io)).resolves.toBe(0);
    expect(stdout.join("")).toContain('var out = "hello";');
    expect(stderr.join("")).toBe("");
  });
});
