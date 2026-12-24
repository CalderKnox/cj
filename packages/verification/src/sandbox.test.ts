import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { DeobfuscateOptions } from "@cj/restore/deobfuscate.js";
import { deobfuscate, deobfuscateAsync } from "cj";
import { runCli } from "cj/cli.js";
import { afterAll, describe, expect, it } from "vitest";

import { normalize, execute } from "./fixture-execution.js";

const SANDBOX = { sandbox: true, sandboxOptions: { timeoutMs: 500 } };

async function transform(code: string, options: DeobfuscateOptions = {}) {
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

  it("bundles provably constant dependencies into the sandbox", async () => {
    const keyed = `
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

    const table = `
      const KEYS = ["a", "b"];
      const offset = 1;
      function pick(i) { return KEYS[i - offset]; }
      function dec(i) { return pick(i); }
      var out = dec(2);
    `;

    await expect(transform(keyed)).resolves.toContain('var out = "hello";');
    await expect(transform(table)).resolves.toContain('var out = "b";');
  });

  it("rejects mutable or escaping dependencies", async () => {
    for (const code of [
      // 重新赋值
      "var key = 0x78; key = 0x79; function dec() { return String.fromCharCode(key); } var out = dec();",
      // 全局对象成员写入（顶层 var 是全局属性）
      "var key = 0x78; globalThis.key = 0x79; function dec() { return String.fromCharCode(key); } var out = dec();",
      // 常量表被 push 修改
      'const T = ["a"]; function dec(i) { return T[i]; } T.push("b"); var out = dec(0);',
      // 常量表逃逸到未知调用
      'const T = ["a"]; function dec(i) { return T[i]; } use(T); var out = dec(0);',
      // 初始化器不是字面量
      "const key = getKey(); function dec() { return String.fromCharCode(key); } var out = dec();",
      // helper 有外部副作用
      'function table() { globalThis.x = 1; return ["a"]; } function dec(i) { return table()[i]; } var out = dec(0);',
      // var 声明在调用点之后（调用时仍是 undefined）
      'var out = dec(); function dec() { return table(); } var table = function () { return "a"; };',
    ]) {
      const output = await transform(code);

      expect(output).toContain("dec(");
    }
  });

  it("bundles top-level constants through a unique call chain", async () => {
    const code = `
      const TABLE = ["hello"];
      function dec(i) { return TABLE[i]; }
      function run() { return dec(0); }
      var out = run();
    `;

    await expect(transform(code)).resolves.toContain('var out = "hello"');
  });

  it("rejects dependencies initialized after the top-level trigger call", async () => {
    const code = `
      function dec(i) { return TABLE[i]; }
      function run() { return dec(0); }
      var out = run();
      const TABLE = ["hello"];
    `;

    await expect(transform(code)).resolves.toContain("dec(0)");
  });

  it("rejects a dependency behind an ambiguous call chain", async () => {
    const code = `
      const TABLE = ["hello"];
      function dec(i) { return TABLE[i]; }
      function run() { return dec(0); }
      var a = run();
      var b = run();
    `;

    await expect(transform(code)).resolves.toContain("dec(0)");
  });

  it("proves decoder arguments from read-only literal tables", async () => {
    const code = `
      const ARGS = { k: 0x78 };
      function dec(s, k) {
        var r = "";
        for (var i = 0; i < s.length; i++) {
          r += String.fromCharCode(s.charCodeAt(i) ^ k);
        }
        return r;
      }
      var out = dec("\\x10\\x1d\\x14\\x14\\x17", ARGS.k);
    `;

    await expect(transform(code)).resolves.toContain('var out = "hello"');
  });

  it("rejects table-derived arguments that are mutated or used before init", async () => {
    const mutable = `
      const ARGS = { k: 0x78 };
      function dec(s, k) {
        var r = "";
        for (var i = 0; i < s.length; i++) {
          r += String.fromCharCode(s.charCodeAt(i) ^ k);
        }
        return r;
      }
      ARGS.k = 0x79;
      var out = dec("\\x10\\x1d\\x14\\x14\\x17", ARGS.k);
    `;

    const before = `
      var out = dec("\\x10\\x1d\\x14\\x14\\x17", ARGS.k);
      function dec(s, k) {
        var r = "";
        for (var i = 0; i < s.length; i++) {
          r += String.fromCharCode(s.charCodeAt(i) ^ k);
        }
        return r;
      }
      const ARGS = { k: 0x78 };
    `;

    await expect(transform(mutable)).resolves.toContain("dec(");
    await expect(transform(before)).resolves.toContain("dec(");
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

describe("sandbox closed-expression boundary", () => {
  it("refuses closed-expression folding after computed builtin global writes", async () => {
    for (const { setup, expected } of [
      {
        setup: 'var k = "keys"; Object[k] = function () { return ["z"]; };',
        expected: "z",
      },
      {
        setup:
          'var O = Object; var k = "keys"; O[k] = function () { return ["z"]; };',
        expected: "z",
      },
      {
        setup:
          'var O; O = Object; var k = "keys"; O[k] = function () { return ["pwned"]; };',
        expected: "pwned",
      },
      {
        setup:
          '(() => { var k = "keys"; this.Object[k] = function () { return ["pwned"]; }; })();',
        expected: "pwned",
      },
    ]) {
      const code = `${setup}\nvar out = Object.keys({ a: 1 }).join("");\nout;`;
      const output = await transform(code);

      expect(output).toContain("Object.keys");
      expect(execute(output)).toEqual(execute(code));
      expect(execute(output)).toEqual({ ok: true, value: expected });
    }
  });

  it("refuses dynamic constant folding after computed builtin global writes", async () => {
    const code =
      'var s = "a"; var k = "keys"; Object[k] = function () { return ["z"]; }; var out = Object.keys({ a: s }).join(""); out;';
    const output = await transform(code);

    expect(output).toContain("Object.keys");
    expect(execute(output)).toEqual(execute(code));
    expect(execute(output)).toEqual({ ok: true, value: "z" });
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

    const stdout: string[] = [];
    const stderr: string[] = [];

    const io = {
      stdout: {
        write: (chunk: string) => {
          stdout.push(chunk);
        },
      },
      stderr: {
        write: (chunk: string) => {
          stderr.push(chunk);
        },
      },
    };

    await expect(runCli([inputPath, "--sandbox"], io)).resolves.toBe(0);
    expect(stdout.join("")).toContain('var out = "hello";');
    expect(stderr.join("")).toBe("");
  });
});

const ROTATION_PRELUDE = `
  function table() {
    var store = ["a", "b"];
    table = function () { return store; };
    return table();
  }
  function dec(i) {
    dec = function (j) { return table()[j]; };
    return dec(i);
  }
  (function () {
    var t = table();
    t.push(t.shift());
  })();
`;

describe("deterministic prelude replay", () => {
  it("replays a rotating table prelude before the decoder call", async () => {
    const code = `${ROTATION_PRELUDE}
      var out = dec(1);`;

    const output = await transform(code);

    expect(output).toContain('var out = "a"');
    expect(execute(output)).toEqual(execute(code));
  });

  it("keeps the call when the prelude has unsafe effects", async () => {
    const code = `
      function table() {
        var store = ["a", "b"];
        table = function () { return store; };
        return table();
      }
      function dec(i) {
        dec = function (j) { return table()[j]; };
        return dec(i);
      }
      (function () {
        console.log("x");
        var t = table();
        t.push(t.shift());
      })();
      var out = dec(1);
    `;

    await expect(transform(code)).resolves.toContain("dec(1)");
  });

  it("keeps the call when the entry is behind ambiguous invocations", async () => {
    const code = `
      function table() {
        var store = ["a", "b"];
        table = function () { return store; };
        return table();
      }
      function dec(i) {
        dec = function (j) { return table()[j]; };
        return dec(i);
      }
      function run() {
        return dec(1);
      }
      run();
      run();
    `;

    await expect(transform(code)).resolves.toContain("dec(1)");
  });

  it("honors the replay source-length budget", async () => {
    const code = `${ROTATION_PRELUDE}
      var out = dec(1);`;

    const output = await transform(code, {
      sandboxOptions: { maxReplaySourceLength: 20 },
    });

    expect(output).toContain("dec(1)");
  });
});

describe("prelude replay: local dependency scopes", () => {
  it("replays a local table from the same function as the wrapper call", async () => {
    const code = `
      function dec(s) {
        return s + "!";
      }
      function outer() {
        const table = { v: "hi" };
        function wrapper() {
          return dec(table.v);
        }
        return wrapper();
      }
      var out = outer();
    `;

    const output = await transform(code);

    expect(output).toContain('var out = "hi!"');
    expect(execute(output)).toEqual(execute(code));
  });

  it("initializes dependencies from earlier declarators in the same declaration", async () => {
    const code = `
      const table = { v: "hi" }, result = wrapper();
      function wrapper() {
        return table.v;
      }
      var out = result;
    `;

    const output = await transform(code);

    expect(output).toContain('result = "hi"');
    expect(execute(output)).toEqual(execute(code));
  });

  it("rejects local dependencies declared after the call", async () => {
    const code = `
      function dec(s) {
        return s + "!";
      }
      function outer() {
        function wrapper() {
          return dec(table.v);
        }
        var out = wrapper();
        const table = { v: "hi" };
        return out;
      }
      outer();
    `;

    await expect(transform(code)).resolves.toContain("wrapper()");
  });
});

describe("prelude replay: at-most-once execution", () => {
  const TABLE_DECODER = `
    function table() {
      var store = ["a"];
      table = function () { return store; };
      return table();
    }
    function dec(i) {
      dec = function (j) { return table()[j]; };
      return dec(i);
    }
  `;

  it("rejects a decoder call inside a loop", async () => {
    const code = `${TABLE_DECODER}
      function run() {
        for (var i = 0; i < 2; i++) {
          dec(0);
        }
      }
      run();
    `;

    await expect(transform(code)).resolves.toContain("dec(0)");
  });

  it("rejects a decoder call inside a conditional", async () => {
    const code = `${TABLE_DECODER}
      function run(flag) {
        if (flag) {
          dec(0);
        }
      }
      run(true);
    `;

    await expect(transform(code)).resolves.toContain("dec(0)");
  });

  it("rejects an enclosing function invoked in a loop", async () => {
    const code = `${TABLE_DECODER}
      function run() {
        return dec(0);
      }
      for (var i = 0; i < 2; i++) {
        run();
      }
    `;

    await expect(transform(code)).resolves.toContain("dec(0)");
  });
});

describe("prelude replay: loop-invariant calls", () => {
  it("folds a constant decoder call inside a loop", async () => {
    const code = `${ROTATION_PRELUDE}
      function run() {
        var out = "";
        for (var i = 0; i < 2; i++) {
          out += dec(1);
        }
        return out;
      }
      var out = run();`;

    const output = await transform(code);

    expect(output).not.toContain("dec(1)");
    expect(execute(output)).toEqual(execute(code));
  });

  it("keeps loop calls when the loop rebinds a dependency", async () => {
    const code = `${ROTATION_PRELUDE}
      function run() {
        var out = "";
        for (var i = 0; i < 2; i++) {
          dec = function (j) { return table()[j] + "!"; };
          out += dec(1);
        }
        return out;
      }
      run();`;

    await expect(transform(code)).resolves.toContain("dec(1)");
  });

  it("keeps loop calls when the loop writes through a dependency object", async () => {
    const code = `${ROTATION_PRELUDE}
      function run() {
        var out = "";
        for (var i = 0; i < 2; i++) {
          table()[0] = "z";
          out += dec(1);
        }
        return out;
      }
      run();`;

    await expect(transform(code)).resolves.toContain("dec(1)");
  });

  it("keeps loop calls when a helper call can mutate the rotated table", async () => {
    const code = `${ROTATION_PRELUDE}
      function mutate() {
        var t = table();
        t.push(t.shift());
      }
      function run() {
        var out = "";
        for (var i = 0; i < 2; i++) {
          mutate();
          out += dec(0);
        }
        return out;
      }
      run();`;

    await expect(transform(code)).resolves.toContain("dec(0)");
  });

  it("keeps loop calls when the decoder keeps member state across calls", async () => {
    const code = `
      var table = ["a"];
      function dec(i) {
        dec.n = (dec.n || 0) + 1;
        return dec.n <= 5 ? table[i] : "X";
      }
      function run() {
        var out = "";
        for (var i = 0; i < 8; i++) {
          out += dec(0);
        }
        return out;
      }
      var out = run();`;

    const output = await transform(code);

    expect(output).toContain("dec(0)");
    expect(execute(output)).toEqual(execute(code));
  });
});

describe("prelude replay: callback and held-function anchors", () => {
  const SETUP = `
    function table() {
      var store = ["a", "b"];
      table = function () { return store; };
      return table();
    }
    function dec(i) {
      dec = function (j) { return table()[j]; };
      return dec(i);
    }
    (function () { var t = table(); t.push(t.shift()); })();
  `;

  it("anchors through a local helper that invokes its callback once", async () => {
    const code = `${SETUP}
      function helper(f, v) { return f(v); }
      const fn = () => dec(1);
      helper(fn, 0);
    `;

    const output = await transform(code);

    expect(normalize(output)).toContain('() => "a"');
    expect(execute(output)).toEqual(execute(code));
  });

  it("anchors through a static key on a local held object", async () => {
    const code = `${SETUP}
      const helpers = { run: function (f, v) { return f(v); } };
      const fn = () => dec(1);
      helpers.run(fn, 0);
    `;

    const output = await transform(code);

    expect(normalize(output)).toContain('() => "a"');
    expect(execute(output)).toEqual(execute(code));
  });

  it("rejects .call/.apply invocation edges", async () => {
    const code = `${SETUP}
      const fn = () => dec(1);
      fn.call(null);
    `;

    await expect(transform(code)).resolves.toContain("dec(1)");
  });

  it("rejects helpers that do not invoke the callback exactly once", async () => {
    const code = `${SETUP}
      function helper(f) { return 0; }
      const fn = () => dec(1);
      helper(fn);
    `;

    await expect(transform(code)).resolves.toContain("dec(1)");
  });

  it("rejects conditional callback invocation", async () => {
    const code = `${SETUP}
      function helper(f) { return f(0); }
      const fn = () => dec(1);
      if (flag) { helper(fn); }
    `;

    await expect(transform(code)).resolves.toContain("dec(1)");
  });

  it("rejects mutated or escaped held objects", async () => {
    const code = `${SETUP}
      const helpers = { run: function (f, v) { return f(v); } };
      helpers.run = other;
      const fn = () => dec(1);
      helpers.run(fn, 0);
    `;

    await expect(transform(code)).resolves.toContain("dec(1)");
  });

  it("rejects decoders that read wall-clock time or Math.random", async () => {
    const clock = `
      function dec(s) { return Date.now() + s; }
      var out = dec("x");
    `;
    const random = `
      function dec(s) { return Math.random() + s; }
      var out = dec("y");
    `;

    await expect(transform(clock)).resolves.toContain("Date.now()");
    await expect(transform(random)).resolves.toContain("Math.random()");
  });
});
