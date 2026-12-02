import { describe, expect, it } from "vitest";

import { collectSandboxCandidates } from "../src/restore/transformer/expression/execute-decoder.js";
import { transformSync } from "../src/utils/babel.js";

/**
 * 运行只读预扫描，返回可交给 QuickJS 沙箱执行的候选数量。
 *
 * 候选判定与 `deobfuscateAsync({ sandbox: true })` 使用的是同一套
 * `analyzeSandboxCall`，因此不需要实际启动 WASM 运行时。
 */
function countCandidates(code) {
  let candidates = null;

  transformSync(code, {
    configFile: false,
    babelrc: false,
    sourceType: "script",
    plugins: [
      {
        visitor: {
          Program(path) {
            candidates = collectSandboxCandidates(path, 50_000);
          },
        },
      },
    ],
  });

  return candidates.length;
}

const DECODER = `
  function dec(s) { return s.charCodeAt(0); }
  var out = dec("h");
`;

describe("decoder sandbox prototype taint", () => {
  it("accepts a pure decoder when no prototype is tainted", () => {
    expect(countCandidates(DECODER)).toBeGreaterThan(0);
  });

  it("rejects a decoder when a method is overridden through a computed key", () => {
    const code = `
      var key = "charCodeAt";
      String.prototype[key] = function () { return 0; };
      ${DECODER}
    `;

    expect(countCandidates(code)).toBe(0);
  });

  it("rejects a decoder when a method is overridden through a prototype alias", () => {
    const code = `
      var p = String.prototype;
      p.charCodeAt = function () { return 0; };
      ${DECODER}
    `;

    expect(countCandidates(code)).toBe(0);
  });

  it("rejects a decoder when a computed write launders through a parameter", () => {
    const code = `
      var key = "charCodeAt";
      function f(p) { p[key] = function () { return 0; }; }
      f(String.prototype);
      ${DECODER}
    `;

    expect(countCandidates(code)).toBe(0);
  });

  it("rejects a decoder when a computed write launders through holders, aliases or getPrototypeOf", () => {
    const setups = [
      `var key = "charCodeAt";
       function f(p) { p[key] = function () { return 0; }; }
       var h = { p: String.prototype };
       f(h.p);`,
      `var S = String;
       var key = "charCodeAt";
       function f(p) { p[key] = function () { return 0; }; }
       f(S.prototype);`,
      `var key = "charCodeAt";
       function f(p) { p[key] = function () { return 0; }; }
       f(Object.getPrototypeOf(String.prototype));`,
    ];

    for (const setup of setups) {
      const code = `${setup}\n${DECODER}`;

      expect(countCandidates(code)).toBe(0);
    }
  });

  it("rejects a decoder when a prototype reaches a write through returns, destructuring or derivation", () => {
    const setups = [
      `var key = "charCodeAt";
       function f(p) { Object.defineProperty(p, key, { value: function () { return 0; } }); }
       f(String.prototype, key);`,
      `var key = "charCodeAt";
       function get() { return String.prototype; }
       var p = get();
       p[key] = function () { return 0; };`,
      `var key = "charCodeAt";
       var { p } = { p: String.prototype };
       p[key] = function () { return 0; };`,
      `var key = "charCodeAt";
       var p = ("x").constructor.prototype;
       p[key] = function () { return 0; };`,
      `var key = "charCodeAt";
       function f(p) { p[key] = function () { return 0; }; }
       function g(q) { f(q); }
       g(String.prototype);`,
    ];

    for (const setup of setups) {
      const code = `${setup}\n${DECODER}`;

      expect(countCandidates(code)).toBe(0);
    }
  });

  it("accepts a decoder when a computed write targets an ordinary array parameter", () => {
    const code = `
      function set(arr, k, v) { arr[k] = v; }
      set([], 0, 1);
      ${DECODER}
    `;

    expect(countCandidates(code)).toBeGreaterThan(0);
  });
});
