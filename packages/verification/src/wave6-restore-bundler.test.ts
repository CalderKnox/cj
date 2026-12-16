import type { ParserPlugin } from "@babel/parser";
import { parse } from "@babel/parser";
import traverse from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import { generate } from "@cj/core/utils/babel.js";
import { fuzzDecision } from "@cj/restore/model/adjudication.js";
import { buildContract, checkContract } from "@cj/restore/model/contract.js";
import type { Contract, InternalBindings } from "@cj/restore/model/contract.js";
import {
  createDecisionLog,
  decisionHash,
  recordDecision,
} from "@cj/restore/model/decision.js";
import type { DecisionInput } from "@cj/restore/model/decision.js";
import { createStats, refuse, snapshotStats } from "@cj/restore/model/stats.js";
import {
  analyzeBrowserifyBundle,
  applyBrowserifyUnpack,
  runBrowserifyUnpack,
} from "@cj/restore/transformer/bundler/browserify.js";
import { runWebpackPass } from "@cj/restore/transformer/bundler/webpack.js";
import { describe, expect, it } from "vitest";

import { captureLogs } from "./fixture-execution.js";

function parseScript(code: string) {
  return parse(code, {
    sourceType: "script",
    allowReturnOutsideFunction: true,
  });
}

function parseModule(code: string, plugins: ParserPlugin[] = []) {
  return parse(code, { sourceType: "module", plugins });
}

function checkContractCodes(
  before: string,
  after: string,
  plan: InternalBindings
) {
  return checkContract(
    buildContract(parseScript(before), { internalBindings: plan }),
    parseScript(after),
    null,
    { internalBindings: plan }
  );
}

function failureReason(result: ReturnType<typeof checkContract>) {
  if (!result.failure) {
    throw new Error("expected contract failure");
  }

  return result.failure.reason;
}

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

function runWebpack(code: string) {
  const ast = parseScript(code);
  const baseline = generate(parseScript(code));
  const stats = createStats();

  runWebpackPass(programPathOf(ast), stats);

  return { output: generate(ast), baseline, stats };
}

function webpackBundle(requireBody: string, mapBody?: string) {
  return `(function (modules) {
  var installedModules = {};
  function __webpack_require__(moduleId) {
${requireBody}
  }
  return __webpack_require__(0);
})({
${
  mapBody ??
  `  0: function (module, exports) {
    module.exports = "ok";
  }`
}
});`;
}

const WEBPACK_REQUIRE_BODY = `    if (installedModules[moduleId]) {
      return installedModules[moduleId].exports;
    }
    var module = (installedModules[moduleId] = { exports: {} });
    modules[moduleId].call(module.exports, module, module.exports, __webpack_require__);
    return module.exports;`;

function browserifyBundle(entries: string, entry: string) {
  return `(function (modules, entry) {
  var cache = {};
  function require(id) {
    if (cache[id]) { return cache[id].exports; }
    var module = (cache[id] = { exports: {} });
    modules[id](require, module, module.exports);
    return module.exports;
  }
  return require(entry);
})({
${entries}
}, ${JSON.stringify(entry)});`;
}

function runBrowserify(code: string) {
  const ast = parseScript(code);
  const baseline = generate(parseScript(code));
  const stats = createStats();
  const result = runBrowserifyUnpack(programPathOf(ast), stats);

  return { output: generate(ast), baseline, result, stats };
}

describe("wave6 model · contract fail-closed", () => {
  it("detects dangling assignment targets after internal binding removal", () => {
    const result = checkContractCodes("let helper = 1;", "helper = 1;", {
      removed: ["helper"],
    });

    expect(result.ok).toBe(false);
    expect(failureReason(result)).toBe(
      "internal-binding-removed-still-referenced"
    );
  });

  it("detects dangling destructuring assignment targets", () => {
    const result = checkContractCodes(
      "let helper = 1;",
      "({ value: helper } = source);",
      { removed: ["helper"] }
    );

    expect(result.ok).toBe(false);
    expect(failureReason(result)).toBe(
      "internal-binding-removed-still-referenced"
    );
  });

  it("rechecks static observation surface for retained internal bindings", () => {
    const result = checkContractCodes(
      "let helper = 1;",
      "let helper = 1; globalThis.expose = () => helper;",
      ["helper"]
    );

    expect(result.ok).toBe(false);
    expect(failureReason(result)).toBe("internal-binding-host-observed");
  });

  it("detects optional global member reads as dynamic scope observation", () => {
    const result = checkContractCodes(
      "var x = 1;",
      "var x = 1; let helper = 2; globalThis?.[key];",
      ["helper"]
    );

    expect(result.ok).toBe(false);
    expect(failureReason(result)).toBe("internal-binding-dynamic-read");
  });

  it("detects optional global member reads as host observation", () => {
    const result = checkContractCodes(
      "var x = 1;",
      "var x = 1; let helper = 2; globalThis?.helper;",
      ["helper"]
    );

    expect(result.ok).toBe(false);
    expect(failureReason(result)).toBe("internal-binding-host-observed");
  });

  it("treats top-level arrow this as the global object", () => {
    const result = checkContractCodes(
      "var x = 1;",
      "var x = 1; let helper = 2; (() => this.helper)();",
      ["helper"]
    );

    expect(result.ok).toBe(false);
    expect(failureReason(result)).toBe("internal-binding-host-observed");
  });

  it("marks named default exports as exported", () => {
    const contract = buildContract(
      parseModule("export default function helper() {}"),
      { internalBindings: ["helper"] }
    );

    expect(contract.internalBindingFacts?.safety.helper?.exported).toBe(true);
  });

  it("detects computed module.exports assignment targets", () => {
    const result = checkContractCodes(
      'let helper = 1; module["exports"].helper = helper;',
      'module["exports"].helper = helper;',
      { removed: ["helper"] }
    );

    expect(result.ok).toBe(false);
    expect(failureReason(result)).toBe("internal-binding-exported");
  });

  it("distinguishes type-only export specifiers and export-all declarations", () => {
    const valueExport = buildContract(parseModule('export { x } from "m";'));
    const typeExport = buildContract(
      parseModule('export { type x } from "m";', ["typescript"])
    );
    const valueAll = buildContract(parseModule('export * from "m";'));
    const typeAll = buildContract(
      parseModule('export type * from "m";', ["typescript"])
    );
    const stringLocal = buildContract(
      parseModule('export { "alpha" as beta } from "m";')
    );
    const otherStringLocal = buildContract(
      parseModule('export { "gamma" as beta } from "m";')
    );

    expect(valueExport.moduleLinkage).not.toEqual(typeExport.moduleLinkage);
    expect(valueAll.moduleLinkage).not.toEqual(typeAll.moduleLinkage);
    expect(stringLocal.moduleLinkage).not.toEqual(
      otherStringLocal.moduleLinkage
    );
  });

  it("rejects inherited plan names instead of reading prototype keys", () => {
    // SAFETY: adversarial fixture mimics a plan object whose `names` key
    // exists only on the prototype chain.
    const inherited = Object.create({
      names: ["helper"],
    }) as InternalBindings;

    expect(() =>
      buildContract(parseScript("var x = 1;"), { internalBindings: inherited })
    ).toThrow(TypeError);
  });

  it("refuses inherited metadata keys without throwing", () => {
    const crafted: Contract = {
      directives: [],
      moduleLinkage: [],
      programBindings: ["constructor"],
      internalBindingFacts: {
        sourceType: "script",
        kinds: {},
        safety: {},
        permissions: { constructor: { added: false, removed: true } },
      },
    };
    const result = checkContract(crafted, parseScript(""), null, {
      internalBindings: { removed: ["constructor"] },
    });

    expect(result.ok).toBe(false);
    expect(failureReason(result)).toBe("internal-binding-metadata-missing");
  });

  it("requires metadata for retained internal bindings", () => {
    const result = checkContract(
      buildContract(parseScript("let helper = 1;")),
      parseScript("let helper = 1;"),
      null,
      { internalBindings: ["helper"] }
    );

    expect(result.ok).toBe(false);
    expect(failureReason(result)).toBe("internal-binding-metadata-missing");
  });
});

describe("wave6 model · serialization determinism", () => {
  const baseDecision: DecisionInput = {
    pass: "test",
    kind: "statement",
    nodeType: "ExpressionStatement",
    start: 1,
    end: 2,
    ordinal: 0,
    verdict: "accept",
    check: "check",
    code: null,
  };

  it("preserves own __proto__ keys in evidence without prototype pollution", () => {
    const log = createDecisionLog();
    const evidence = JSON.parse('{"__proto__":{"polluted":true},"safe":1}');

    recordDecision(log, { ...baseDecision, evidence });

    const entry = log.entries[0];

    if (!entry?.evidence) {
      throw new Error("expected evidence");
    }

    expect(Object.hasOwn(entry.evidence, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(entry.evidence)).toBe(Object.prototype);
    expect(
      Object.getOwnPropertyDescriptor(entry.evidence, "__proto__")?.value
    ).toEqual({ polluted: true });
  });

  it("hashes own __proto__ keys in binding deterministically", () => {
    const log = createDecisionLog();
    const withProto = JSON.parse('{"__proto__":{"tag":1},"z":2}');
    const reordered = JSON.parse('{"z":2,"__proto__":{"tag":1}}');
    const withoutProto = JSON.parse('{"z":2}');

    recordDecision(log, baseDecision);

    expect(decisionHash(log, withProto)).toBe(decisionHash(log, reordered));
    expect(decisionHash(log, withProto)).not.toBe(
      decisionHash(log, withoutProto)
    );
  });

  it("deep-copies scalar fact stats into snapshots", () => {
    const stats = createStats();
    stats.scalarRan = true;
    stats.scalarFactStats = {
      version: 1,
      snapshotId: "s",
      queries: 1,
      cacheHits: 0,
      facts: 2,
      proven: 1,
      unknown: 1,
      contradicted: 0,
      reasons: { dynamic: 1 },
    };

    const snapshot = snapshotStats(stats);
    stats.scalarFactStats.reasons.dynamic = 99;

    expect(snapshot.scalarFactStats?.reasons).toEqual({ dynamic: 1 });
  });

  it("does not merge distinct refusal codes and categories", () => {
    const stats = createStats();

    refuse(stats, "a:b", "c", "first");
    refuse(stats, "a", "b:c", "second");

    expect(stats.refusals).toHaveLength(2);
  });

  it("binds the counterexample count into the fuzz evidence hash", () => {
    const one = fuzzDecision({
      engine: "cj-runtime-fuzz",
      differential: {
        counterexamples: [{ status: "different", firstDifference: { x: 1 } }],
      },
    });
    const two = fuzzDecision({
      engine: "cj-runtime-fuzz",
      differential: {
        counterexamples: [
          { status: "different", firstDifference: { x: 1 } },
          { status: "different", firstDifference: { y: 2 } },
        ],
      },
    });

    expect(one?.evidenceHash).not.toBe(two?.evidenceHash);
  });
});

describe("wave6 browserify", () => {
  it("accepts forward require edges regardless of module map order", () => {
    const code = browserifyBundle(
      `  "root": function (require, module, exports) {
    var dep = require("dep");
    console.log("root", dep);
  },
  "dep": function (require, module, exports) {
    console.log("dep");
    module.exports = 42;
  }`,
      "root"
    );
    const { output, result } = runBrowserify(code);

    expect(result.candidate).toBe(true);
    expect(result.ok).toBe(true);
    expect(result.edges).toEqual([
      expect.objectContaining({ from: "root", to: "dep" }),
    ]);
    expect(captureLogs(output)).toEqual(["dep", "root 42"]);
    expect(captureLogs(output)).toEqual(captureLogs(code));
  });

  for (const id of ["constructor", "toString", "hasOwnProperty"]) {
    it(`refuses prototype-key module id ${id}`, () => {
      const code = browserifyBundle(
        `  ${JSON.stringify(id)}: function (require, module, exports) {
    module.exports = "ok";
  }`,
        id
      );
      const { result, output, baseline } = runBrowserify(code);

      expect(result.candidate).toBe(true);
      expect(result.ok).toBe(false);
      expect(result.check).toBe("static-module-map");
      expect(result.code).toBe("proto-key");
      expect(output).toBe(baseline);
    });
  }

  it("refuses to apply an analysis to a different bundle AST", () => {
    const code = browserifyBundle(
      `  "a": function (require, module, exports) {
    module.exports = 1;
  }`,
      "a"
    );
    const source = parseScript(code);
    const analysis = analyzeBrowserifyBundle(programPathOf(source));
    const other = parseScript(code);
    const before = generate(other);

    expect(applyBrowserifyUnpack(programPathOf(other), analysis)).toBe(false);
    expect(generate(other)).toBe(before);
  });

  it("refuses shim names that alias implicit arguments", () => {
    const code = `(function (arguments, entry) {
  var cache = {};
  function require(id) {
    if (cache[id]) { return cache[id].exports; }
    var module = (cache[id] = { exports: {} });
    arguments[id](require, module, module.exports);
    return module.exports;
  }
  return require(entry);
})({
  "a": function (require, module, exports) {
    module.exports = 1;
  }
}, "a");`;
    const { result, output, baseline } = runBrowserify(code);

    expect(result.candidate).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.check).toBe("browserify-shim");
    expect(result.code).toBe("shape");
    expect(output).toBe(baseline);
  });
});

describe("wave6 webpack", () => {
  it("refuses prototype-key module ids", () => {
    const code = webpackBundle(
      WEBPACK_REQUIRE_BODY,
      `  "constructor": function (module, exports) {
    module.exports = "ok";
  }`
    ).replace("__webpack_require__(0)", '__webpack_require__("constructor")');
    const { stats, output, baseline } = runWebpack(code);
    const decision = stats.decisions.entries[0];

    expect(output).toBe(baseline);
    expect(decision).toMatchObject({
      verdict: "reject",
      check: "static-factory-map",
      code: "table-proto-key",
    });
  });

  it("refuses async require runtime functions", () => {
    const code = webpackBundle(WEBPACK_REQUIRE_BODY).replace(
      "function __webpack_require__",
      "async function __webpack_require__"
    );
    const { stats, output, baseline } = runWebpack(code);

    expect(output).toBe(baseline);
    expect(stats.decisions.entries[0]).toMatchObject({
      verdict: "reject",
      check: "supported-runtime",
      code: "runtime-function-shape",
    });
  });

  it("refuses generator require runtime functions", () => {
    const code = webpackBundle(WEBPACK_REQUIRE_BODY).replace(
      "function __webpack_require__",
      "function* __webpack_require__"
    );
    const { stats, output, baseline } = runWebpack(code);

    expect(output).toBe(baseline);
    expect(stats.decisions.entries[0]).toMatchObject({
      verdict: "reject",
      check: "supported-runtime",
      code: "runtime-function-shape",
    });
  });

  it("refuses inverted cache hit conditions", () => {
    const code = webpackBundle(
      WEBPACK_REQUIRE_BODY.replace(
        "if (installedModules[moduleId])",
        "if (installedModules[moduleId] === undefined)"
      )
    );
    const { stats, output, baseline } = runWebpack(code);

    expect(output).toBe(baseline);
    expect(stats.decisions.entries[0]).toMatchObject({
      verdict: "reject",
      check: "supported-runtime",
      code: "runtime-cache",
    });
  });

  it("refuses cache hit branches with an alternate side branch", () => {
    const code = webpackBundle(
      WEBPACK_REQUIRE_BODY.replace(
        `if (installedModules[moduleId]) {
      return installedModules[moduleId].exports;
    }`,
        `if (installedModules[moduleId]) {
      return installedModules[moduleId].exports;
    } else {
      Object.keys({});
    }`
      )
    );
    const { stats, output, baseline } = runWebpack(code);

    expect(output).toBe(baseline);
    expect(stats.decisions.entries[0]).toMatchObject({
      verdict: "reject",
      check: "supported-runtime",
      code: "runtime-cache",
    });
  });

  it("refuses extra runtime statements around the factory invocation", () => {
    const code = webpackBundle(
      WEBPACK_REQUIRE_BODY.replace(
        "    return module.exports;",
        "    Object.keys({});\n    return module.exports;"
      )
    );
    const { stats, output, baseline } = runWebpack(code);

    expect(output).toBe(baseline);
    expect(stats.decisions.entries[0]).toMatchObject({
      verdict: "reject",
      check: "supported-runtime",
      code: "runtime-return",
    });
  });

  it("refuses nested writes through the module table", () => {
    const code = webpackBundle(
      WEBPACK_REQUIRE_BODY.replace(
        "    modules[moduleId].call",
        "    modules[moduleId].extra = 1;\n    modules[moduleId].call"
      )
    );
    const { stats, output, baseline } = runWebpack(code);

    expect(output).toBe(baseline);
    expect(stats.decisions.entries[0]).toMatchObject({
      verdict: "reject",
      check: "immutable-module-table",
      code: "table-write",
    });
  });

  it("refuses wrapper parameters that alias implicit arguments", () => {
    const code = `(function (arguments) {
  var installedModules = {};
  function __webpack_require__(moduleId) {
    if (installedModules[moduleId]) {
      return installedModules[moduleId].exports;
    }
    var module = (installedModules[moduleId] = { exports: {} });
    arguments[moduleId].call(module.exports, module, module.exports, __webpack_require__);
    return module.exports;
  }
  return __webpack_require__(0);
})({
  0: function (module, exports) {
    module.exports = "ok";
  }
});`;
    const { stats, output, baseline } = runWebpack(code);

    expect(output).toBe(baseline);
    expect(stats.decisions.entries[0]).toMatchObject({
      verdict: "reject",
      check: "self-contained-wrapper",
      code: "wrapper-arguments",
    });
  });
});
