import vm from "node:vm";

import { transformSync } from "@cj/core/utils/babel.js";
import { deobfuscate, deobfuscateAsync } from "@cj/restore/deobfuscate.js";
import { collectSandboxCandidates } from "@cj/restore/transformer/expression/execute-decoder.js";
import { describe, expect, it } from "vitest";

function normalize(code: string) {
  return code.replaceAll(/\s+/g, " ").trim();
}

function countSandboxCandidates(code: string) {
  const found: ReturnType<typeof collectSandboxCandidates>[] = [];
  transformSync(code, {
    configFile: false,
    babelrc: false,
    sourceType: "script",
    plugins: [
      () => ({
        visitor: {
          Program(path) {
            found.push(collectSandboxCandidates(path, 50_000));
          },
        },
      }),
    ],
  });
  const first = found[0];
  if (!first) {
    throw new Error("program not visited");
  }
  return first;
}

function runWithLogs(code: string) {
  const logs: string[] = [];
  let error: string | null = null;

  try {
    vm.runInNewContext(
      code,
      { console: { log: (...args: unknown[]) => logs.push(args.join(" ")) } },
      { timeout: 1000 }
    );
  } catch {
    error = "Error";
  }

  return { logs, error };
}

describe("decoder sandbox scope and prototype refusals", () => {
  it("refuses table-inline decoders under dynamic code or with", () => {
    for (const code of [
      `
        Function("String.prototype.charCodeAt = function(){return 0}")();
        function f() {
          var T = { a: function (s) { return s.charCodeAt(0); } };
          return T.a("h");
        }
        var out = f();
      `,
      `
        Function("String.prototype.charCodeAt = function(){return 0}")();
        const T = { a: (s) => s.charCodeAt(0) };
        var out = T.a("h");
      `,
      `
        with ({}) {}
        const T = { a: (s) => s.charCodeAt(0) };
        var out = T.a("h");
      `,
    ]) {
      expect(countSandboxCandidates(code)).toHaveLength(0);
    }
  });

  it("refuses decoders when any prototype is tainted", () => {
    const code = `
      function Foo() {}
      Foo.prototype.bar = function () {};
      function dec(s) { return s.charCodeAt(0); }
      var out = dec("h");
    `;

    expect(countSandboxCandidates(code)).toHaveLength(0);
  });

  it("refuses aliased Math while keeping deterministic direct calls", () => {
    for (const code of [
      "function dec() { var m = Math; return m.random(); } var out = dec();",
      "function dec(m) { return m.random(); } var out = dec(Math);",
    ]) {
      expect(countSandboxCandidates(code)).toHaveLength(0);
    }

    for (const code of [
      "function dec() { return Math.max(1, 2); } var out = dec();",
      'function dec(s, i) { return s.charCodeAt(i); } var out = dec("hello", 0);',
    ]) {
      expect(countSandboxCandidates(code).length).toBeGreaterThan(0);
    }
  });

  it("does not fold dynamic-key constructor or prototype mutations", async () => {
    for (const code of [
      `
        function dec(k) { return [][k][k]("return Math.random()")(); }
        var out = dec("constructor");
      `,
      `
        function dec(k) { var a = []; a[k]["0"] = function () {}; return "x"; }
        var out = dec("__proto__");
      `,
    ]) {
      const output = normalize(
        await deobfuscateAsync(code, {
          sandbox: true,
          sandboxOptions: { timeoutMs: 500 },
        })
      );

      expect(output).toContain("dec(");
    }
  });
});

describe("projection prototype and hole refusals", () => {
  it("refuses array projections under constructor species effects", () => {
    for (const [source, marker] of [
      [
        'function C(){ throw new Error("boom"); } C[Symbol.species] = C; Array.prototype.constructor = C; console.log([1,2].concat([3]).length);',
        ".concat(",
      ],
      [
        'function C(){ throw new Error("boom"); } C[Symbol.species] = C; Array.prototype.constructor = C; console.log([1,[2]].flat()[0]);',
        ".flat(",
      ],
    ] as const) {
      expect(deobfuscate(source)).toContain(marker);
    }
  });

  it("refuses sparse-array projections when numeric prototype keys are tainted", () => {
    for (const [source, marker] of [
      [
        'var p = Array.prototype; p["1"] = "X"; console.log([1,,3].flat()[1]);',
        ".flat(",
      ],
      [
        'var p = Array.prototype; p["1"] = "X"; console.log(JSON.stringify([1,,3]));',
        "JSON.stringify",
      ],
      [
        'var p = Array.prototype; p["1"] = "X"; console.log(Object.values({a:[1,,3]})[0][1]);',
        "Object.values",
      ],
    ] as const) {
      const output = deobfuscate(source);

      expect(output).toContain(marker);
      expect(runWithLogs(output)).toEqual(runWithLogs(source));
    }
  });
});
