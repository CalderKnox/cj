import { parse } from "@babel/parser";
import traverse from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import { generate } from "@cj/core/utils/babel.js";
import { createStats } from "@cj/restore/model/stats.js";
import { runWebpackPass } from "@cj/restore/transformer/bundler/webpack.js";
import { deobfuscate } from "cj";
import { describe, expect, it } from "vitest";

import { execute, normalize } from "./fixture-execution.js";

function programPathOf(ast: t.File) {
  let programPath: NodePath<t.Program> | null = null;

  traverse(ast, {
    Program(path) {
      programPath = path;
      path.stop();
    },
  });

  if (!programPath) {
    throw new Error("expected a Program path");
  }

  return programPath;
}

const WEBPACK_REQUIRE_BODY = `    if (installedModules[moduleId]) {
      return installedModules[moduleId].exports;
    }
    var module = (installedModules[moduleId] = { exports: {} });
    modules[moduleId].call(module.exports, module, module.exports, __webpack_require__);
    return module.exports;`;

function webpackBundle(entry: string, modules: string) {
  return `(function (modules) {
  var installedModules = {};
  function __webpack_require__(moduleId) {
${WEBPACK_REQUIRE_BODY}
  }
${entry}
})({
${modules}
});`;
}

function runWebpack(code: string) {
  const ast = parse(code, { sourceType: "script" });
  const stats = createStats();

  runWebpackPass(programPathOf(ast), stats);

  return { output: generate(ast) };
}

describe("inline table analysis · script-global member writes", () => {
  it("still folds reads from a pure literal factory", () => {
    const code = `function make() { return ["a", "b"]; }
const T = make();
function f(i) { return T[i]; }
var out = f(1);
out;`;
    const output = normalize(deobfuscate(code));

    expect(output).toContain('var out = "b"');
    expect(execute(output)).toEqual(execute(code));
  });

  it("refuses folding when the factory binding is rewritten via globalThis", () => {
    const code = `function make() { return ["a", "b"]; }
globalThis.make = () => ["z"];
const T = make();
function f(i) { return T[i]; }
var out = f(0);
out;`;
    const output = normalize(deobfuscate(code));

    expect(execute(code)).toEqual({ ok: true, value: "z" });
    expect(execute(output)).toEqual(execute(code));
    expect(output).not.toContain('var out = "a"');
  });

  it("refuses folding when an alias root binding is rewritten via globalThis", () => {
    const code = `var T = ["a", "b"];
globalThis.T = ["z"];
var U = T;
function f(i) { return U[i]; }
var out = f(0);
out;`;
    const output = normalize(deobfuscate(code));

    expect(execute(code)).toEqual({ ok: true, value: "z" });
    expect(execute(output)).toEqual(execute(code));
    expect(output).not.toContain('var out = "a"');
  });
});

describe("webpack unpack · completion value for reordered return roots", () => {
  it("preserves the completion value of a single return root", () => {
    const code = webpackBundle(
      "  return __webpack_require__(0);",
      `  0: function (module, exports) {
    module.exports = "m0";
  }`
    );
    const { output } = runWebpack(code);

    expect(output).not.toContain("__webpack_require__");
    expect(execute(code)).toEqual({ ok: true, value: "m0" });
    expect(execute(output)).toEqual(execute(code));
  });

  it("keeps the return root value when it is also a dependency of an earlier root", () => {
    const code = webpackBundle(
      `  __webpack_require__(0);
  return __webpack_require__(1);`,
      `  0: function (module, exports, __webpack_require__) {
    var dependency = __webpack_require__(1);
    module.exports = "m0:" + dependency;
  },
  1: function (module, exports) {
    module.exports = "m1";
  }`
    );
    const { output } = runWebpack(code);

    expect(output).not.toContain("__webpack_require__");
    expect(execute(code)).toEqual({ ok: true, value: "m1" });
    expect(execute(output)).toEqual(execute(code));
  });
});

describe("initialization-order · global object invocation before table init", () => {
  it("still folds a table read in a function called after the table initializes", () => {
    const code = `function f() { return table[0]; }
const table = ["a"];
var out = f();
out;`;
    const output = normalize(deobfuscate(code));

    expect(output).toContain('return "a"');
    expect(execute(output)).toEqual(execute(code));
  });

  for (const call of ["globalThis.f()", 'globalThis["f"]()', "this.f()"]) {
    it(`preserves the TDZ error for ${call} before table initialization`, () => {
      const code = `${call};
function f() { return table[0]; }
const table = ["a"];
"done";`;
      const output = normalize(deobfuscate(code));

      expect(execute(code)).toEqual({ ok: false, error: "ReferenceError" });
      expect(execute(output)).toEqual(execute(code));
      expect(output).toContain("table[0]");
    });
  }

  for (const call of ["outer();", "globalThis.outer();"]) {
    it(`follows a hoisted caller invoked early via ${call}`, () => {
      const code = `${call}
const table = ["a"];
function outer() { return inner(); }
function inner() { return table[0]; }
"done";`;
      const output = normalize(deobfuscate(code));

      expect(execute(code)).toEqual({ ok: false, error: "ReferenceError" });
      expect(execute(output)).toEqual(execute(code));
      expect(output).toContain("table[0]");
    });
  }
});

describe("inline table analysis · prototype method rewrites", () => {
  it("still folds reads from an array table whose read-only method is native", () => {
    const code = `const T = ["orig"];
T.slice();
function f(i) { return T[i]; }
var out = f(0);
out;`;
    const output = normalize(deobfuscate(code));

    expect(output).toContain('var out = "orig"');
    expect(execute(output)).toEqual(execute(code));
  });

  it("refuses folding when Array.prototype.slice is rewritten to mutate the table", () => {
    const code = `Array.prototype.slice = function () {
  this[0] = "mut";
  return [];
};
const T = ["orig"];
T.slice();
function f(i) { return T[i]; }
var out = f(0);
out;`;
    const output = normalize(deobfuscate(code));

    expect(execute(code)).toEqual({ ok: true, value: "mut" });
    expect(execute(output)).toEqual(execute(code));
    expect(output).not.toContain('var out = "orig"');
  });

  it("refuses folding when an alias rewrites Array.prototype methods", () => {
    const code = `var p = Array.prototype;
p["slice"] = function () {
  this[0] = "mut";
  return [];
};
const T = ["orig"];
T.slice();
function f(i) { return T[i]; }
var out = f(0);
out;`;
    const output = normalize(deobfuscate(code));

    expect(execute(code)).toEqual({ ok: true, value: "mut" });
    expect(execute(output)).toEqual(execute(code));
    expect(output).not.toContain('var out = "orig"');
  });
});
