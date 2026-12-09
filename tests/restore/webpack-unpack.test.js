import vm from "node:vm";

import { parse } from "@babel/parser";
import { describe, expect, it } from "vitest";

import {
  buildContract,
  checkContract,
} from "../../src/restore/model/contract.js";
import { summarizeDecisions } from "../../src/restore/model/decision.js";
import { createStats } from "../../src/restore/model/stats.js";
import {
  MAX_WEBPACK_MODULES,
  WEBPACK_INTERNAL_PREFIX,
  webpackPass,
} from "../../src/restore/transformer/bundler/webpack.js";
import { transformSync } from "../../src/utils/babel.js";
import {
  generateWebpackCase,
  WEBPACK_VARIANTS,
} from "../reconstruction/cases/webpack.js";

const PARSER_OPTIONS = {
  filename: "input.js",
  sourceType: "script",
};

function caseFor(name, seed = 7) {
  const index = WEBPACK_VARIANTS.findIndex((variant) => variant.name === name);

  expect(index).toBeGreaterThanOrEqual(0);

  return generateWebpackCase({ seed, index });
}

/** 只做 parse + generate 的基线，用于断言 refuse 分支“输出不变”。 */
function baseline(code, sourceType = "script") {
  return transformSync(code, {
    ...PARSER_OPTIONS,
    sourceType,
    plugins: [],
  }).code;
}

function runPass(code, { sourceType = "script", stats = createStats() } = {}) {
  const result = transformSync(code, {
    ...PARSER_OPTIONS,
    sourceType,
    plugins: [webpackPass({ stats, sourceHash: "test-source" })],
  });

  return { output: result.code, stats };
}

function decisions(stats) {
  return stats.decisions.entries;
}

function execute(code) {
  const lines = [];
  const sandbox = {
    console: {
      log(...args) {
        lines.push(args.map(String).join(" "));
      },
    },
  };

  vm.runInNewContext(code, sandbox);

  return lines;
}

function parseScript(code, sourceType = "script") {
  return parse(code, { sourceType });
}

/** 裁决必须是纯数据：不得包含 AST 节点、NodePath 或 statements 数组。 */
function assertPureDecision(value, path = "decision") {
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      assertPureDecision(item, `${path}[${index}]`)
    );

    return;
  }

  if (!value || typeof value !== "object") {
    return;
  }

  for (const forbidden of ["type", "node", "parentPath", "statements"]) {
    expect(
      Object.hasOwn(value, forbidden),
      `${path} must not contain AST/NodePath field ${forbidden}`
    ).toBe(false);
  }

  for (const [key, child] of Object.entries(value)) {
    assertPureDecision(child, `${path}.${key}`);
  }
}

describe("webpack unpack pass: accept", () => {
  it("exposes only Babel plugin fields (name / visitor)", () => {
    const plugin = webpackPass({ stats: createStats() });

    expect(Object.keys(plugin).sort()).toEqual(["name", "visitor"]);
    expect(plugin.name).toBe("unpack-webpack-bundles");
    expect(plugin.visitor.Program.exit).toBeTypeOf("function");
  });

  it("unpacks a webpack 4 IIFE and preserves observable behavior", () => {
    const testCase = caseFor("webpack4-static-graph");
    const { output, stats } = runPass(testCase.obfuscated, {
      sourceType: testCase.config.sourceType,
    });
    const entries = decisions(stats);

    expect(testCase.verdict).toBe("accept");
    expect(output).not.toBe(baseline(testCase.obfuscated));
    expect(output).not.toContain("__webpack_require__");
    expect(output).not.toMatch(/\(function\s*\(\s*modules\s*\)/);
    expect(output).toContain(WEBPACK_INTERNAL_PREFIX);
    expect(execute(output)).toEqual(execute(testCase.obfuscated));
    expect(execute(output)).toEqual(["hello"]);

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      pass: "webpack",
      kind: "unpack-bundle",
      nodeType: "ExpressionStatement",
      verdict: "accept",
      check: "static-factory-graph",
      code: "unpacked",
    });
    expect(entries[0].evidence).toMatchObject({
      modules: 2,
      edges: 1,
      roots: 1,
      internalBindings: 2,
    });
    expect(summarizeDecisions(stats.decisions)).toMatchObject({
      total: 1,
      accept: 1,
      reject: 0,
    });
    assertPureDecision(entries[0]);
  });

  it("unpacks the webpack 5 arrow module map", () => {
    const testCase = caseFor("webpack5-static-graph");
    const { output, stats } = runPass(testCase.obfuscated, {
      sourceType: testCase.config.sourceType,
    });
    const [entry] = decisions(stats);

    expect(output).not.toContain("__webpack_modules__");
    expect(output).not.toContain("__webpack_require__");
    expect(execute(output)).toEqual(execute(testCase.obfuscated));
    expect(execute(output)).toEqual(["world"]);
    expect(entry).toMatchObject({
      verdict: "accept",
      check: "static-factory-graph",
      code: "unpacked",
    });
  });

  it("emits a script with no module linkage", () => {
    const testCase = caseFor("webpack4-static-graph");
    const { output } = runPass(testCase.obfuscated);
    const ast = parseScript(output);

    expect(ast.program.sourceType).toBe("script");
    expect(
      ast.program.body.some(
        (node) =>
          node.type === "ImportDeclaration" || node.type.startsWith("Export")
      )
    ).toBe(false);
  });

  it("is deterministic across repeated runs", () => {
    const testCase = caseFor("webpack4-static-graph");
    const first = runPass(testCase.obfuscated);
    const second = runPass(testCase.obfuscated);

    expect(second.output).toBe(first.output);
    expect(decisions(second.stats)[0].anchorId).toBe(
      decisions(first.stats)[0].anchorId
    );
  });

  it("preserves side-effect order for leading requires", () => {
    const source = `(function (modules) {
  var installedModules = {};
  function __webpack_require__(moduleId) {
    if (installedModules[moduleId]) return installedModules[moduleId].exports;
    var module = (installedModules[moduleId] = { exports: {} });
    modules[moduleId].call(module.exports, module, module.exports, __webpack_require__);
    return module.exports;
  }
  return __webpack_require__(0);
})({
  0: function (module, exports, __webpack_require__) {
    var value = __webpack_require__(1);
    console.log("root", value);
  },
  1: function (module, exports, __webpack_require__) {
    var two = __webpack_require__(2);
    console.log("init1");
    module.exports = two + 1;
  },
  2: function (module, exports) {
    console.log("init2");
    module.exports = 41;
  }
});`;
    const { output, stats } = runPass(source);

    expect(decisions(stats)[0]).toMatchObject({ verdict: "accept" });
    expect(execute(output)).toEqual(execute(source));
    expect(execute(output)).toEqual(["init2", "init1", "root 42"]);
  });

  it("passes the P3-A internalBindings contract", () => {
    const testCase = caseFor("webpack4-static-graph");
    const inputAst = parseScript(testCase.obfuscated);
    const { output } = runPass(testCase.obfuscated);
    const outputAst = parseScript(output);

    const inputBindings = new Set(buildContract(inputAst).programBindings);
    const outputBindings = buildContract(outputAst).programBindings;
    const added = outputBindings.filter((name) => !inputBindings.has(name));

    expect(added.length).toBeGreaterThan(0);

    for (const name of added) {
      expect(name.startsWith(WEBPACK_INTERNAL_PREFIX)).toBe(true);
    }

    const plan = { added };

    // 默认契约会拒绝新增顶层名字——这正是 P3-J 必须传 plan 的原因。
    expect(checkContract(buildContract(inputAst), outputAst).ok).toBe(false);

    const extended = checkContract(
      buildContract(inputAst, { internalBindings: plan }),
      outputAst,
      null,
      { internalBindings: plan }
    );

    expect(extended.ok).toBe(true);
    expect(extended.failure).toBeNull();

    const facts = buildContract(outputAst, {
      internalBindings: plan,
    }).internalBindingFacts;

    for (const name of added) {
      expect(facts.kinds[name]).toEqual(["let"]);
      expect(facts.safety[name]).toEqual({
        exported: false,
        dynamicRead: false,
        hostObserved: false,
      });
    }
  });
});

describe("webpack unpack pass: refuse", () => {
  for (const variant of WEBPACK_VARIANTS.filter(
    (entry) => entry.verdict === "refuse"
  )) {
    it(`refuses ${variant.name} without touching the output`, () => {
      const index = WEBPACK_VARIANTS.findIndex(
        (entry) => entry.name === variant.name
      );
      const testCase = generateWebpackCase({ seed: 7, index });
      const sourceType = testCase.config.sourceType;
      const { output, stats } = runPass(testCase.obfuscated, {
        sourceType,
      });
      const entries = decisions(stats);

      expect(output).toBe(baseline(testCase.obfuscated, sourceType));
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        pass: "webpack",
        kind: "unpack-bundle",
        verdict: "reject",
        check: variant.check,
        code: variant.code,
      });
      expect(summarizeDecisions(stats.decisions)).toMatchObject({
        total: 1,
        accept: 0,
        reject: 1,
      });
      assertPureDecision(entries[0]);
    });
  }

  it("refuses module bodies that depend on this / arguments", () => {
    const testCase = caseFor("webpack4-static-graph");
    const thisSource = testCase.obfuscated.replace(
      "var greet = __webpack_require__(1);",
      "var greet = this;"
    );
    const argsSource = testCase.obfuscated.replace(
      "var greet = __webpack_require__(1);",
      "var greet = arguments[0];"
    );

    expect(runPass(thisSource).output).toBe(baseline(thisSource));
    expect(decisions(runPass(thisSource).stats)[0]).toMatchObject({
      verdict: "reject",
      check: "supported-factory",
      code: "factory-unsafe-node",
    });
    expect(decisions(runPass(argsSource).stats)[0]).toMatchObject({
      verdict: "reject",
      check: "supported-factory",
      code: "factory-arguments",
    });
  });

  it("refuses module-level dynamic import()", () => {
    const testCase = caseFor("webpack4-static-graph");
    const source = testCase.obfuscated.replace(
      "var greet = __webpack_require__(1);",
      'var greet = import("./chunk.js");'
    );
    const { output, stats } = runPass(source);

    expect(output).toBe(baseline(source));
    expect(decisions(stats)[0]).toMatchObject({
      verdict: "reject",
      check: "no-async-chunk",
      code: "dynamic-import",
    });
  });

  it("refuses require.context", () => {
    const testCase = caseFor("webpack4-static-graph");
    const source = testCase.obfuscated.replace(
      "__webpack_require__(1)",
      '__webpack_require__.context("./x")'
    );
    const { stats } = runPass(source);

    expect(decisions(stats)[0]).toMatchObject({
      verdict: "reject",
      check: "static-require",
      code: "require-context",
    });
  });

  it("refuses a conditional require", () => {
    const testCase = caseFor("webpack4-static-graph");
    const source = testCase.obfuscated.replace(
      "var greet = __webpack_require__(1);",
      "var greet; if (exports.done) { greet = __webpack_require__(1); }"
    );
    const { stats } = runPass(source);

    expect(decisions(stats)[0]).toMatchObject({
      verdict: "reject",
      check: "static-require",
      code: "require-deferred",
    });
  });

  it("refuses a require alias", () => {
    const testCase = caseFor("webpack4-static-graph");
    const source = testCase.obfuscated.replace(
      "var greet = __webpack_require__(1);",
      "var r = __webpack_require__; var greet = r(1);"
    );
    const { stats } = runPass(source);

    expect(decisions(stats)[0]).toMatchObject({
      verdict: "reject",
      check: "static-require",
      code: "require-alias",
    });
  });

  it("refuses a require that is not at the start of the module body", () => {
    const source = `(function (modules) {
  var installedModules = {};
  function __webpack_require__(moduleId) {
    if (installedModules[moduleId]) return installedModules[moduleId].exports;
    var module = (installedModules[moduleId] = { exports: {} });
    modules[moduleId].call(module.exports, module, module.exports, __webpack_require__);
    return module.exports;
  }
  return __webpack_require__(0);
})({
  0: function (module, exports, __webpack_require__) {
    console.log("before");
    module.exports = __webpack_require__(1);
  },
  1: function (module, exports) {
    module.exports = "dep";
  }
});`;
    const { output, stats } = runPass(source);

    expect(output).toBe(baseline(source));
    expect(decisions(stats)[0]).toMatchObject({
      verdict: "reject",
      check: "static-require",
      code: "require-not-leading",
    });
  });

  it("refuses circular module graphs", () => {
    const source = `(function (modules) {
  var installedModules = {};
  function __webpack_require__(moduleId) {
    if (installedModules[moduleId]) return installedModules[moduleId].exports;
    var module = (installedModules[moduleId] = { exports: {} });
    modules[moduleId].call(module.exports, module, module.exports, __webpack_require__);
    return module.exports;
  }
  return __webpack_require__(0);
})({
  0: function (module, exports, __webpack_require__) {
    module.exports = __webpack_require__(1);
  },
  1: function (module, exports, __webpack_require__) {
    module.exports = __webpack_require__(0);
  }
});`;
    const { output, stats } = runPass(source);

    expect(output).toBe(baseline(source));
    expect(decisions(stats)[0]).toMatchObject({
      verdict: "reject",
      check: "acyclic-graph",
      code: "circular-dependency",
    });
  });

  it("refuses a module count over budget", () => {
    const testCase = caseFor("refuse-budget");
    const { stats } = runPass(testCase.obfuscated);

    expect(MAX_WEBPACK_MODULES).toBeGreaterThan(0);
    expect(decisions(stats)[0]).toMatchObject({
      verdict: "reject",
      check: "within-budget",
      code: "factory-budget",
    });
    expect(decisions(stats)[0].evidence).toMatchObject({
      maxFactories: MAX_WEBPACK_MODULES,
    });
  });
});

describe("webpack unpack pass: no candidate / fail-closed", () => {
  it("leaves non-webpack scripts untouched and records nothing", () => {
    const source = "var x = 1;\nconsole.log(x);\n";
    const { output, stats } = runPass(source);

    expect(output).toBe(baseline(source));
    expect(decisions(stats)).toHaveLength(0);
  });

  it("records a reject instead of throwing on a non-IIFE marker", () => {
    const source = "var __webpack_require__ = 1;\n";
    const { output, stats } = runPass(source);

    expect(output).toBe(baseline(source));
    expect(decisions(stats)[0]).toMatchObject({
      verdict: "reject",
      check: "self-contained-wrapper",
      code: "wrapper-not-iife",
    });
  });
});
