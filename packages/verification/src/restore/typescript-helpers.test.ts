import { transformSync } from "@cj/core/utils/babel.js";
import { verifyEquivalence } from "@cj/engine/equivalence.js";
import type { DecisionEntry } from "@cj/restore/model/decision.js";
import { toAudit, summarizeDecisions } from "@cj/restore/model/decision.js";
import type { TransformStats } from "@cj/restore/model/stats.js";
import { createStats } from "@cj/restore/model/stats.js";
import { rebuildBundle } from "@cj/restore/rebuild.js";
import {
  ALLOWED_HELPERS,
  EXCLUDED_HELPERS,
  HELPER_CHECKS,
  HELPER_CODES,
  HELPER_FINGERPRINTS,
  HELPER_SOURCES,
  TYPESCRIPT_HELPERS_PASS,
  typeScriptHelpersPass,
} from "@cj/restore/transformer/typescript/helpers.js";
import { describe, expect, it } from "vitest";

import {
  CASE_MODULES,
  validateCaseModule,
  validateCaseOutput,
} from "../reconstruction/cases/index.js";
import {
  TYPESCRIPT_HELPER_VARIANTS,
  generateTypeScriptHelperCase,
  typescriptHelpersCaseModule,
} from "../reconstruction/cases/typescript.js";
import {
  assertPureDecision,
  asPluginItem,
  decisionLogOf,
} from "./pass-fixtures.js";

const PARSER = Object.freeze({
  filename: "input.js",
});

type SourceType = "script" | "module" | "unambiguous";

/** 按名字读取稳定的 TypeScript helper 源文本。 */
function helperSource(name: string) {
  const source = HELPER_SOURCES[name];

  if (source === undefined) {
    throw new Error(`unknown TypeScript helper source: ${name}`);
  }

  return source;
}

interface RunPassOptions {
  sourceType?: string;
  stats?: TransformStats;
}

function runPass(
  code: string,
  { sourceType = "script", stats = createStats() }: RunPassOptions = {}
) {
  // SAFETY: fixtures only use the three parser source types.
  const sourceTypeOption: SourceType = sourceType as SourceType;
  const result = transformSync(code, {
    ...PARSER,
    sourceType: sourceTypeOption,
    plugins: [asPluginItem(typeScriptHelpersPass({ stats }))],
  });

  return { output: result?.code ?? "", stats };
}

function baseline(
  code: string,
  { sourceType = "script" }: { sourceType?: string } = {}
) {
  // SAFETY: fixtures only use the three parser source types.
  const sourceTypeOption: SourceType = sourceType as SourceType;

  return transformSync(code, {
    ...PARSER,
    sourceType: sourceTypeOption,
    plugins: [],
  })?.code;
}

function acceptSource(name: string, seed = 7) {
  return `(function () {
  var ${name} = ${helperSource(name)};
  console.log(${seed});
  return ${seed};
})();`;
}

function entriesOf(stats: TransformStats) {
  return stats.decisions.entries;
}

function decisionSummary(entries: readonly DecisionEntry[]) {
  return entries.map((entry) => ({
    verdict: entry.verdict,
    check: entry.check,
    code: entry.code,
    pass: entry.pass,
    kind: entry.kind,
    evidence: entry.evidence,
  }));
}

/** 裁决日志导出是裁决条目及其数组；递归子值由 JSON 结构提供。 */
type DecisionTreeValue = DecisionEntry | readonly DecisionEntry[];

function assertPureJson(value: DecisionTreeValue) {
  expect(JSON.parse(JSON.stringify(value))).toEqual(value);
}

const EVIL_WRAPPER = `(evil() && this.__assign) || function () {
  return Object.assign || function (t) { return t; };
}`;

const REFUSAL_FIXTURES = Object.freeze([
  {
    name: "excluded-decorate",
    code: `(function () {
  var __decorate = function () { return undefined; };
  console.log(7);
})();`,
    check: HELPER_CHECKS.allowlist,
    codeName: HELPER_CODES.excludedHelper,
  },
  {
    name: "top-level",
    code: `var __assign = ${HELPER_SOURCES.__assign};
console.log(7);`,
    check: HELPER_CHECKS.scope,
    codeName: HELPER_CODES.topLevelScope,
  },
  {
    name: "aliased",
    code: `(function () {
  var __assign = ${HELPER_SOURCES.__assign};
  var alias = __assign;
  console.log(7);
})();`,
    check: HELPER_CHECKS.noAlias,
    codeName: HELPER_CODES.aliased,
  },
  {
    name: "rebound",
    code: `(function () {
  var __assign = ${HELPER_SOURCES.__assign};
  __assign = function () {};
  console.log(7);
})();`,
    check: HELPER_CHECKS.immutableBinding,
    codeName: HELPER_CODES.rebound,
  },
  {
    name: "called",
    code: `(function () {
  var __assign = ${HELPER_SOURCES.__assign};
  __assign({}, {});
  console.log(7);
})();`,
    check: HELPER_CHECKS.unreferenced,
    codeName: HELPER_CODES.helperCalled,
  },
  {
    name: "dynamic-member",
    code: `(function () {
  var __assign = ${HELPER_SOURCES.__assign};
  globalThis["__assign"];
  console.log(7);
})();`,
    check: HELPER_CHECKS.noDynamicAccess,
    codeName: HELPER_CODES.dynamicAccess,
  },
  {
    name: "global-write",
    code: `(function () {
  var __assign = ${HELPER_SOURCES.__assign};
  globalThis.__assign = 1;
  console.log(7);
})();`,
    check: HELPER_CHECKS.noDynamicAccess,
    codeName: HELPER_CODES.dynamicGlobalWrite,
  },
  {
    name: "direct-eval",
    code: `(function () {
  var __assign = ${HELPER_SOURCES.__assign};
  eval("__assign");
  console.log(7);
})();`,
    check: HELPER_CHECKS.noDynamicScope,
    codeName: HELPER_CODES.dynamicScope,
  },
  {
    name: "with-statement",
    code: `(function () {
  var __assign = ${HELPER_SOURCES.__assign};
  with ({}) {}
  console.log(7);
})();`,
    check: HELPER_CHECKS.noDynamicScope,
    codeName: HELPER_CODES.dynamicScope,
  },
  {
    name: "profile-mismatch",
    code: `(function () {
  var __assign = function (target) { return target; };
  console.log(7);
})();`,
    check: HELPER_CHECKS.emitterProfile,
    codeName: HELPER_CODES.profileMismatch,
  },
  {
    name: "evil-wrapper",
    code: `(function () {
  var __assign = ${EVIL_WRAPPER};
  console.log(7);
})();`,
    check: HELPER_CHECKS.emitterProfile,
    codeName: HELPER_CODES.profileMismatch,
  },
  {
    name: "wrapper-outside-iife",
    code: `function outer() {
  var __assign = ${HELPER_SOURCES.__assign};
  return 7;
}
outer();`,
    check: HELPER_CHECKS.observableInitializer,
    codeName: HELPER_CODES.thisReadUnguarded,
  },
  {
    name: "directive-promotion",
    code: `(function () {
  var __assign = ${HELPER_SOURCES.__assign};
  "use strict";
  console.log(7);
})();`,
    check: HELPER_CHECKS.directivePrologue,
    codeName: HELPER_CODES.directivePromotion,
  },
  {
    name: "unknown-variant",
    code: `(function () {
  var __assign2 = ${HELPER_SOURCES.__assign};
  console.log(7);
})();`,
    check: HELPER_CHECKS.allowlist,
    codeName: HELPER_CODES.unknownHelper,
  },
  {
    name: "static-block-wrapper",
    code: `(function () {
  class C {
    static get __assign() {
      globalThis.hit = 1;
      return 1;
    }
    static {
      var __assign = ${HELPER_SOURCES.__assign};
    }
  }
  console.log(7);
})();`,
    check: HELPER_CHECKS.observableInitializer,
    codeName: HELPER_CODES.thisReadUnguarded,
  },
  {
    name: "global-proto-wrapper",
    code: `globalThis.__proto__ = {
  get __assign() {
    globalThis.hit = 1;
    return 1;
  },
};
(function () {
  var __assign = ${HELPER_SOURCES.__assign};
  console.log(7);
})();`,
    check: HELPER_CHECKS.noDynamicAccess,
    codeName: HELPER_CODES.dynamicGlobalWrite,
  },
  {
    name: "global-proto-alias-wrapper",
    code: `(function () {
  var proto = Object.prototype;
  proto.__proto__ = {
    get __assign() {
      globalThis.hit = 1;
      return 1;
    },
  };
  var __assign = ${HELPER_SOURCES.__assign};
  console.log(7);
})();`,
    check: HELPER_CHECKS.noDynamicAccess,
    codeName: HELPER_CODES.dynamicGlobalWrite,
  },
  {
    name: "global-proto-helper-wrapper",
    code: `(function () {
  function install(target) {
    target.__proto__ = {
      get __assign() {
        globalThis.hit = 1;
        return 1;
      },
    };
  }
  install(globalThis);
  var __assign = ${HELPER_SOURCES.__assign};
  console.log(7);
})();`,
    check: HELPER_CHECKS.noDynamicAccess,
    codeName: HELPER_CODES.dynamicGlobalWrite,
  },
  {
    name: "global-proto-reflect-set-wrapper",
    code: `(function () {
  Reflect.set(Object.prototype, "__proto__", {
    get __assign() {
      globalThis.hit = 1;
      return 1;
    },
  });
  var __assign = ${HELPER_SOURCES.__assign};
  console.log(7);
})();`,
    check: HELPER_CHECKS.noDynamicAccess,
    codeName: HELPER_CODES.dynamicGlobalWrite,
  },
  {
    name: "global-proto-aliased-set-prototype-wrapper",
    code: `(function () {
  var setProto = Object.setPrototypeOf;
  setProto(globalThis, {
    get __assign() {
      globalThis.hit = 1;
      return 1;
    },
  });
  var __assign = ${HELPER_SOURCES.__assign};
  console.log(7);
})();`,
    check: HELPER_CHECKS.noDynamicAccess,
    codeName: HELPER_CODES.dynamicGlobalWrite,
  },
  {
    name: "global-proto-reassigned-set-prototype-wrapper",
    code: `(function () {
  let setProto;
  setProto = Reflect.setPrototypeOf;
  setProto(globalThis, {
    get __assign() {
      globalThis.hit = 1;
      return 1;
    },
  });
  var __assign = ${HELPER_SOURCES.__assign};
  console.log(7);
})();`,
    check: HELPER_CHECKS.noDynamicAccess,
    codeName: HELPER_CODES.dynamicGlobalWrite,
  },
  {
    name: "global-proto-aliased-define-getter-wrapper",
    code: `(function () {
  var defineGetter = Object.prototype.__defineGetter__;
  defineGetter.call(Object.prototype, "__assign", function () {
    globalThis.hit = 1;
    return 1;
  });
  var __assign = ${HELPER_SOURCES.__assign};
  console.log(7);
})();`,
    check: HELPER_CHECKS.noDynamicAccess,
    codeName: HELPER_CODES.dynamicGlobalWrite,
  },
  {
    name: "global-proto-aliased-define-property-wrapper",
    code: `(function () {
  var defineProperty = Object.defineProperty;
  defineProperty(globalThis, "__assign", {
    get: function () {
      globalThis.hit = 1;
      return 1;
    },
  });
  var __assign = ${HELPER_SOURCES.__assign};
  console.log(7);
})();`,
    check: HELPER_CHECKS.noDynamicAccess,
    codeName: HELPER_CODES.dynamicGlobalWrite,
  },
]);

describe("TypeScript helper recovery: accept", () => {
  it.each(ALLOWED_HELPERS)(
    "removes canonical %s inside an IIFE",
    async (name) => {
      const input = acceptSource(name);
      const { output, stats } = runPass(input);
      const entries = entriesOf(stats);

      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        pass: TYPESCRIPT_HELPERS_PASS,
        kind: "remove-helper",
        verdict: "accept",
        check: HELPER_CHECKS.canonicalProfile,
        code: HELPER_CODES.removed,
        evidence: { helper: name, category: "allowed" },
      });
      expect(entries[0]?.evidenceHash).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(output).not.toContain(`var ${name} =`);
      expect(output).toContain("console.log(7)");

      assertPureJson(entries);

      const equivalence = await verifyEquivalence(input, output, {
        replays: 2,
      });

      expect(equivalence.status).toBe("equivalent");
    }
  );

  it("removes only the helper declarator from a multi-declarator declaration", () => {
    const input = `(function () {
  var keep = 1, __assign = ${HELPER_SOURCES.__assign};
  console.log(keep);
})();`;
    const { output, stats } = runPass(input);

    expect(summarizeDecisions(stats.decisions).accept).toBe(1);
    expect(output).toContain("keep = 1");
    expect(output).not.toContain("__assign");
  });

  it("removes several helpers declared in one statement", () => {
    const input = `(function () {
  var __assign = ${HELPER_SOURCES.__assign}, __rest = ${HELPER_SOURCES.__rest};
  console.log(7);
})();`;
    const { output, stats } = runPass(input);

    expect(summarizeDecisions(stats.decisions).accept).toBe(2);
    expect(output).not.toContain("__assign");
    expect(output).not.toContain("__rest");
    expect(output).toContain("console.log(7)");
  });

  it("records the canonical structure digest per allowed helper", () => {
    for (const name of ALLOWED_HELPERS) {
      const fingerprints = HELPER_FINGERPRINTS.get(name);

      if (!fingerprints) {
        throw new Error(`missing helper fingerprints: ${name}`);
      }

      expect([...fingerprints]).toHaveLength(1);
    }
  });

  it("removes a canonical wrapper inside a plain block of an IIFE", async () => {
    const input = `(function () {
  {
    var __assign = ${HELPER_SOURCES.__assign};
  }
  console.log(7);
})();`;
    const { output, stats } = runPass(input);

    expect(summarizeDecisions(stats.decisions).accept).toBe(1);
    expect(output).not.toContain("var __assign =");

    const equivalence = await verifyEquivalence(input, output, {
      replays: 2,
    });

    expect(equivalence.status).toBe("equivalent");
  });

  it("removes a wrapper beside a provably local __proto__ assignment", async () => {
    const input = `(function () {
  var local = {};
  local.__proto__ = { x: 1 };
  var __assign = ${HELPER_SOURCES.__assign};
  console.log(local.x);
})();`;
    const { output, stats } = runPass(input);

    expect(summarizeDecisions(stats.decisions).accept).toBe(1);
    expect(output).not.toContain("var __assign =");

    const equivalence = await verifyEquivalence(input, output, {
      replays: 2,
    });

    expect(equivalence.status).toBe("equivalent");
  });

  it("removes a wrapper beside an aliased defineProperty on a local object", async () => {
    const input = `(function () {
  var defineProperty = Object.defineProperty;
  var local = {};
  defineProperty(local, "x", { value: 1 });
  var __assign = ${HELPER_SOURCES.__assign};
  console.log(local.x);
})();`;
    const { output, stats } = runPass(input);

    expect(summarizeDecisions(stats.decisions).accept).toBe(1);
    expect(output).not.toContain("var __assign =");

    const equivalence = await verifyEquivalence(input, output, {
      replays: 2,
    });

    expect(equivalence.status).toBe("equivalent");
  });
});

describe("TypeScript helper recovery: refuse", () => {
  it.each(EXCLUDED_HELPERS)("refuses excluded %s", (name) => {
    const input = `(function () {
  var ${name} = function () { return undefined; };
  console.log(7);
})();`;
    const { output, stats } = runPass(input);
    const entries = entriesOf(stats);

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      verdict: "reject",
      check: HELPER_CHECKS.allowlist,
      code: HELPER_CODES.excludedHelper,
      evidence: { helper: name, category: "excluded" },
    });
    expect(output).toBe(baseline(input));
  });

  it("refuses a top-level helper declaration", () => {
    for (const input of [
      `var __assign = ${HELPER_SOURCES.__assign};\nconsole.log(7);`,
      "function __awaiter() {}\nconsole.log(7);",
    ]) {
      const { output, stats } = runPass(input);

      expect(entriesOf(stats)[0]).toMatchObject({
        verdict: "reject",
        check: HELPER_CHECKS.scope,
        code: HELPER_CODES.topLevelScope,
      });
      expect(output).toBe(baseline(input));
    }
  });

  it.each(REFUSAL_FIXTURES)(
    "refuses $name with a stable guard",
    ({ code, check, codeName }) => {
      const { output, stats } = runPass(code);
      const entries = entriesOf(stats);

      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        verdict: "reject",
        check,
        code: codeName,
      });
      expect(output).toBe(baseline(code));

      assertPureJson(entries);
    }
  );

  it("fingerprints the whole __extends closure, not only the returned function", () => {
    const tampered = helperSource("__extends").replace(
      "return extendStatics(d, b);",
      'console.log("tampered"); return extendStatics(d, b);'
    );

    expect(tampered).not.toBe(helperSource("__extends"));

    const code = `(function () {
  var __extends = ${tampered};
  console.log(7);
})();`;
    const { output, stats } = runPass(code);

    expect(entriesOf(stats)[0]).toMatchObject({
      verdict: "reject",
      check: HELPER_CHECKS.emitterProfile,
      code: HELPER_CODES.profileMismatch,
    });
    expect(output).toBe(baseline(code));
  });

  it("refuses an exported helper and reports the export guard", () => {
    const code = `var __assign = ${HELPER_SOURCES.__assign};
export { __assign };
console.log(7);`;
    const { output, stats } = runPass(code, { sourceType: "module" });

    expect(entriesOf(stats)[0]).toMatchObject({
      verdict: "reject",
      check: HELPER_CHECKS.notExported,
      code: HELPER_CODES.exported,
    });
    expect(output).toBe(baseline(code, { sourceType: "module" }));
  });
});

describe("TypeScript helper recovery: determinism", () => {
  it("produces identical output and decisions across runs", () => {
    const input = `(function () {
  var __assign = ${HELPER_SOURCES.__assign};
  var __decorate = function () { return undefined; };
  console.log(7);
})();`;
    const first = runPass(input);
    const second = runPass(input);

    expect(second.output).toBe(first.output);
    expect(decisionSummary(entriesOf(second.stats))).toEqual(
      decisionSummary(entriesOf(first.stats))
    );
    expect(toAudit(second.stats.decisions, { full: true })).toEqual(
      toAudit(first.stats.decisions, { full: true })
    );

    const summary = summarizeDecisions(first.stats.decisions);

    expect(summary).toMatchObject({ total: 2, accept: 1, reject: 1 });
  });

  it("keeps decisions pure JSON without AST/NodePath fields", () => {
    const { stats } = runPass(acceptSource("__assign"));
    const entries = entriesOf(stats);

    assertPureJson(entries);
    assertPureDecision(entries, ["targetPath", "targetNode"]);
  });
});

describe("TypeScript helper recovery: no candidate", () => {
  it("leaves output unchanged and records no decisions", () => {
    const input = `(function () {
  var x = 1;
  console.log(x);
})();`;
    const { output, stats } = runPass(input);

    expect(output).toBe(baseline(input));
    expect(entriesOf(stats)).toHaveLength(0);
    expect(summarizeDecisions(stats.decisions).total).toBe(0);
  });

  it("does not treat unrelated double-underscore bindings as helpers", () => {
    const input = `(function () {
  var __readline = 1;
  console.log(__readline);
})();`;
    const { output, stats } = runPass(input);

    expect(output).toBe(baseline(input));
    expect(entriesOf(stats)).toHaveLength(0);
  });
});

describe("TypeScript helper recovery: production pipeline", () => {
  it.each(ALLOWED_HELPERS)(
    "the rebuild pipeline accepts and removes %s",
    (name) => {
      const input = acceptSource(name);
      const result = rebuildBundle(input, { adjudication: "full" });
      const decisions = decisionLogOf(result).entries.filter(
        (entry) => entry.pass === TYPESCRIPT_HELPERS_PASS
      );
      const accepts = decisions.filter((entry) => entry.verdict === "accept");

      // 生产 pre-pass 在 buildPlugins() 之后运行；指纹必须基于原始源码，
      // 否则 resolveMemberAccess / normalizeSingleBindings / splitSequences
      // 改写后的 helper 会被误判为 profile-mismatch。
      expect(result.audit.status, name).toBe("verified");
      expect(accepts.length, name).toBeGreaterThan(0);
      expect(accepts[0], name).toMatchObject({
        check: HELPER_CHECKS.canonicalProfile,
        code: HELPER_CODES.removed,
        evidence: { helper: name, category: "allowed" },
      });
      expect(result.code, name).not.toContain(`var ${name} =`);
    }
  );
});

describe("TypeScript helper recovery: case module (P3-C)", () => {
  it("satisfies the case module contract", () => {
    const validated = validateCaseModule(typescriptHelpersCaseModule);

    expect(validated.id).toBe("typescript-helpers");
    expect(validated.kind).toBe("typescript-helpers");
    expect(validated.resolver).toBe("runTypeScriptHelpersPass");
    expect(validated.variants).toHaveLength(TYPESCRIPT_HELPER_VARIANTS.length);
    expect(validated.benchmark).toMatchObject({
      metric: "typescriptHelpersCanonicalExactRate",
      threshold: 1,
    });
  });

  it("is registered by cases/index.js (P3-J wiring)", () => {
    expect(CASE_MODULES.map((module) => module.id)).toContain(
      "typescript-helpers"
    );
  });

  it("covers accept and refuse for every allowlisted helper", () => {
    const names = new Set(
      TYPESCRIPT_HELPER_VARIANTS.filter(
        (variant) => variant.verdict === "accept"
      ).map((variant) => variant.helper)
    );

    for (const name of ALLOWED_HELPERS) {
      expect(names.has(name)).toBe(true);
    }

    expect(
      TYPESCRIPT_HELPER_VARIANTS.some((variant) => variant.verdict === "refuse")
    ).toBe(true);
  });

  it("generates deterministic cases with stable provenance", () => {
    const first = generateTypeScriptHelperCase({ seed: 7, index: 2 });
    const second = generateTypeScriptHelperCase({ seed: 7, index: 2 });
    const other = generateTypeScriptHelperCase({ seed: 8, index: 2 });

    expect(second).toEqual(first);
    expect(other.id).not.toBe(first.id);
    expect(second.provenance).toEqual(first.provenance);
    expect(first.provenance.originalHash).toMatch(/^[a-f0-9]{64}$/);
    expect(first.provenance.obfuscatedHash).toMatch(/^[a-f0-9]{64}$/);
    expect(first.provenance.configHash).toMatch(/^[a-f0-9]{64}$/);
    expect(() =>
      validateCaseOutput(
        first,
        validateCaseModule(typescriptHelpersCaseModule),
        {
          seed: 7,
          index: 2,
        }
      )
    ).not.toThrow();
  });

  it("matches the production pass for every variant", () => {
    for (let index = 0; index < TYPESCRIPT_HELPER_VARIANTS.length; index++) {
      const testCase = generateTypeScriptHelperCase({ seed: 7, index });
      const { output, stats } = runPass(testCase.obfuscated, {
        sourceType: testCase.config.sourceType,
      });
      const entries = entriesOf(stats);
      const expected = testCase.config.expected;
      const expectedVerdict =
        testCase.verdict === "accept" ? "accept" : "reject";

      expect(entries, testCase.variant).toHaveLength(1);
      expect(entries[0], testCase.variant).toMatchObject({
        verdict: expectedVerdict,
        check: expected.check,
        code: expected.code,
      });

      if (testCase.verdict === "accept") {
        expect(output, testCase.variant).not.toContain(
          `var ${testCase.config.helper} =`
        );
      } else {
        expect(output, testCase.variant).toBe(
          baseline(testCase.obfuscated, {
            sourceType: testCase.config.sourceType,
          })
        );
      }
    }
  });
});
