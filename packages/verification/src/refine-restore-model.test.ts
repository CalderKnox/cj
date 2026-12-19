import { parse } from "@babel/parser";
import { sourceHash } from "@cj/analysis/dynamic.js";
import { cleanBundle } from "@cj/restore/clean.js";
import {
  deobfuscate,
  deobfuscateAsyncWithEvidence,
} from "@cj/restore/deobfuscate.js";
import { buildContract, checkContract } from "@cj/restore/model/contract.js";
import { rangeContainsUnobservableWrite } from "@cj/restore/reduction-observability.js";
import { afterEach, describe, expect, it, vi } from "vitest";

type FuzzResult = Awaited<
  ReturnType<typeof import("@cj/restore/runtime-fuzz.js").runFuzzing>
>;
type FuzzOptions = Parameters<
  typeof import("@cj/restore/runtime-fuzz.js").runFuzzing
>[2];
type FuzzHandler = (code: string, options: FuzzOptions) => FuzzResult;

// SAFETY: the hoisted slot starts unset; each test installs a typed handler
// before clean/restore invoke the mocked runner.
const fuzzState = vi.hoisted(() => ({
  handler: null as FuzzHandler | null,
}));

vi.mock(import("@cj/restore/runtime-fuzz.js"), async (importOriginal) => {
  const actual = await importOriginal();

  return {
    ...actual,
    runFuzzing: async (
      code: string,
      campaign: Parameters<typeof actual.runFuzzing>[1],
      options: FuzzOptions
    ) => {
      if (fuzzState.handler) {
        return fuzzState.handler(code, options);
      }

      return actual.runFuzzing(code, campaign, options);
    },
  };
});

afterEach(() => {
  fuzzState.handler = null;
});

const XOR_DECODER = `(function () {
  function dec(s, k) {
    var r = "";
    for (var i = 0; i < s.length; i++) {
      r += String.fromCharCode(s.charCodeAt(i) ^ k);
    }
    return r;
  }
  return dec("\\x10\\x1d\\x14\\x14\\x17", 0x78);
})();`;

const SANDBOX_OPTIONS = { timeoutMs: 500 };

function fuzzPayload(code: string) {
  return {
    schemaVersion: 1,
    engine: "cj-runtime-fuzz",
    sourceHash: sourceHash(code),
    status: "completed",
    cases: [],
    crashed: 0,
    instrumentationFailures: 0,
    timeouts: 0,
    coverage: {
      cases: 0,
      branchDirections: 0,
      uniqueDirections: [],
      probes: [],
      targets: 0,
    },
    feedback: {
      generated: 0,
      attempts: 0,
      budgetExhausted: false,
      uncovered: [],
    },
    differential: {
      planned: 1,
      executed: 1,
      skipped: 0,
      empty: 0,
      runs: 1,
      counterexamples: [],
      incomplete: 0,
      complete: true,
    },
    truncated: false,
    complete: true,
    limitations: [],
  };
}

function fuzzResultFor(code: string) {
  // SAFETY: the minimal fixture satisfies every field read by restore/clean
  // and is cast to the real runner result at the mock boundary.
  return fuzzPayload(code) as FuzzResult;
}

function counterexampleFuzzResult(code: string, candidateCode?: string) {
  const base = fuzzPayload(code);

  // SAFETY: the fixture swaps in a complete counterexample differential and
  // satisfies every field read by the adjudication and audit merge paths.
  return {
    ...base,
    status: "counterexample",
    complete: false,
    limitations: ["runtime-fuzz-rewrite-counterexample"],
    differential: {
      ...base.differential,
      counterexamples: [
        {
          status: "different",
          input: { targetName: "f", args: [1] },
          original: {
            status: "ok",
            fingerprint: "a".repeat(64),
            sourceHash: sourceHash(code),
          },
          candidate: {
            status: "ok",
            fingerprint: "b".repeat(64),
            sourceHash: sourceHash(candidateCode ?? code),
          },
          firstDifference: { field: "value", original: 1, candidate: 2 },
        },
      ],
    },
  } as FuzzResult;
}

function contractAst(code: string) {
  return parse(code, {
    sourceType: "script",
    allowReturnOutsideFunction: true,
  });
}

function checkRemoved(
  inputCode: string,
  outputCode: string,
  removed: readonly string[]
) {
  const options = { internalBindings: { removed } };

  return checkContract(
    buildContract(contractAst(inputCode), options),
    contractAst(outputCode),
    null,
    options
  );
}

type AuditValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly AuditValue[]
  | AuditEntry;

interface AuditEntry {
  readonly [key: string]: AuditValue;
}

interface DecisionRecord {
  readonly pass?: AuditValue;
  readonly kind?: AuditValue;
  readonly verdict?: AuditValue;
  readonly check?: AuditValue;
}

function isDecisionRecord(value: unknown): value is DecisionRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

describe("deobfuscate · localConstants option propagation", () => {
  const code = 'var a = "abcd";\nvar length = a.length;\n[length];';

  it("accepts localConstants:false to preserve the local constant read", async () => {
    const syncOutput = deobfuscate(code, {
      localConstants: false,
      hybridFold: false,
    });
    const asyncOutput = await deobfuscateAsyncWithEvidence(code, {
      localConstants: false,
      hybridFold: false,
    });

    expect(syncOutput).toContain("var length = a.length;");
    expect(syncOutput).not.toContain("var length = 4;");
    expect(asyncOutput.code).toContain("var length = a.length;");
  });

  it("folds the local constant when the option is omitted or true", () => {
    expect(deobfuscate(code, { hybridFold: false })).toContain(
      "var length = 4;"
    );
    expect(
      deobfuscate(code, { localConstants: true, hybridFold: false })
    ).toContain("var length = 4;");
  });
});

describe("reduction observability · unknown ranges fail closed", () => {
  it("accepts a candidate range that is provably disjoint from writes", () => {
    expect(rangeContainsUnobservableWrite([10], { start: 0, end: 5 })).toBe(
      false
    );
    expect(rangeContainsUnobservableWrite([10], { start: 10, end: 20 })).toBe(
      true
    );
    expect(rangeContainsUnobservableWrite([], { start: null, end: null })).toBe(
      false
    );
  });

  it("refuses unknown candidate or write positions instead of skipping the guard", () => {
    expect(
      rangeContainsUnobservableWrite([10], { start: null, end: null })
    ).toBe(true);
    expect(rangeContainsUnobservableWrite([null], { start: 10, end: 20 })).toBe(
      true
    );
    expect(
      rangeContainsUnobservableWrite([undefined], { start: 10, end: 20 })
    ).toBe(true);
    expect(rangeContainsUnobservableWrite([10], { start: 20, end: 10 })).toBe(
      true
    );
  });
});

describe("contract safety · indirect export and host observation", () => {
  it("refuses removing a binding reachable from an exported function identifier", () => {
    const result = checkRemoved(
      `let helper = 1;
       function getId() { return helper; }
       module.exports = { getId };`,
      `function getId() { return 1; }
       module.exports = { getId };`,
      ["helper"]
    );

    expect(result.ok).toBe(false);
    expect(result.failure).toMatchObject({
      check: "internalBindings",
      reason: "internal-binding-exported",
    });
  });

  it("accepts removing a binding that no exported function references", () => {
    const result = checkRemoved(
      `let helper = 1;
       function getId() { return 1; }
       module.exports = { getId };`,
      `function getId() { return 1; }
       module.exports = { getId };`,
      ["helper"]
    );

    expect(result.ok).toBe(true);
  });

  it("refuses removing a binding reachable from a host-observed function identifier", () => {
    const result = checkRemoved(
      `let helper = 1;
       function expose() { return helper; }
       globalThis.expose = expose;`,
      `function expose() { return 1; }
       globalThis.expose = expose;`,
      ["helper"]
    );

    expect(result.ok).toBe(false);
    expect(result.failure).toMatchObject({
      check: "internalBindings",
      reason: "internal-binding-host-observed",
    });
  });

  it("accepts removing a binding not referenced by the host-observed function", () => {
    const result = checkRemoved(
      `let helper = 1;
       function expose() { return 1; }
       globalThis.expose = expose;`,
      `function expose() { return 1; }
       globalThis.expose = expose;`,
      ["helper"]
    );

    expect(result.ok).toBe(true);
  });
});

describe("contract safety · aliased global object routes", () => {
  it("refuses removing an internal binding reachable from aliased indirect eval", () => {
    const result = checkRemoved(
      `let hidden = 1;
       const g = globalThis;
       g.eval("hidden");`,
      `const g = globalThis;
       g.eval("hidden");`,
      ["hidden"]
    );

    expect(result.ok).toBe(false);
    expect(result.failure).toMatchObject({
      check: "internalBindings",
      reason: "internal-binding-dynamic-read",
    });
  });

  it("refuses adding an internal binding read through aliased indirect eval", () => {
    const options = { internalBindings: { added: ["__x"] } };
    const result = checkContract(
      buildContract(
        contractAst(`const g = globalThis;
                     var keep = 1;`),
        options
      ),
      contractAst(`const g = globalThis;
                   var keep = 1;
                   let __x = 1;
                   g.eval("__x");`),
      null,
      options
    );

    expect(result.ok).toBe(false);
    expect(result.failure).toMatchObject({
      check: "internalBindings",
      reason: "internal-binding-dynamic-read",
    });
  });

  it("refuses exporting an internal binding through aliased Object.defineProperty", () => {
    const options = { internalBindings: { added: ["__x"] } };
    const result = checkContract(
      buildContract(
        contractAst(`const O = globalThis.Object;
                     var keep = 1;`),
        options
      ),
      contractAst(`const O = globalThis.Object;
                   var keep = 1;
                   let __x = 1;
                   O.defineProperty(module.exports, "leak", { value: __x });`),
      null,
      options
    );

    expect(result.ok).toBe(false);
    expect(result.failure).toMatchObject({
      check: "internalBindings",
      reason: "internal-binding-exported",
    });
  });

  it("marks internal bindings written through aliased global members as host observed", () => {
    const result = checkRemoved(
      `let hidden = 1;
       const g = globalThis;
       g.leak = hidden;`,
      `const g = globalThis;
       g.leak = 1;`,
      ["hidden"]
    );

    expect(result.ok).toBe(false);
    expect(result.failure).toMatchObject({
      check: "internalBindings",
      reason: "internal-binding-host-observed",
    });
  });

  it("accepts an unrelated aliased global member read", () => {
    const result = checkRemoved(
      `let hidden = 1;
       const g = globalThis;
       g.other;`,
      `const g = globalThis;
       g.other;`,
      ["hidden"]
    );

    expect(result.ok).toBe(true);
  });
});

describe("contract safety · destructured global aliases", () => {
  it("refuses removing a binding read by a destructured eval alias", () => {
    const result = checkRemoved(
      `let hidden = 1;
       const { eval: e } = globalThis;
       e("hidden");`,
      `const { eval: e } = globalThis;
       e("hidden");`,
      ["hidden"]
    );

    expect(result.ok).toBe(false);
    expect(result.failure).toMatchObject({
      check: "internalBindings",
      reason: "internal-binding-dynamic-read",
    });
  });

  it("refuses removing a binding read by a destructured assignment eval alias", () => {
    const result = checkRemoved(
      `let hidden = 1;
       let e;
       ({ eval: e } = globalThis);
       e("hidden");`,
      `let e;
       ({ eval: e } = globalThis);
       e("hidden");`,
      ["hidden"]
    );

    expect(result.ok).toBe(false);
    expect(result.failure).toMatchObject({
      check: "internalBindings",
      reason: "internal-binding-dynamic-read",
    });
  });

  it("refuses exporting an added binding through a destructured Object alias", () => {
    const options = { internalBindings: { added: ["__x"] } };
    const result = checkContract(
      buildContract(
        contractAst(`const { Object: O } = globalThis;
                     var keep = 1;`),
        options
      ),
      contractAst(`const { Object: O } = globalThis;
                   var keep = 1;
                   let __x = 1;
                   O.defineProperty(module.exports, "leak", { value: __x });`),
      null,
      options
    );

    expect(result.ok).toBe(false);
    expect(result.failure).toMatchObject({
      check: "internalBindings",
      reason: "internal-binding-exported",
    });
  });

  it("refuses exporting an added binding through destructured assignment and rest receivers", () => {
    for (const [before, after] of [
      [
        `let O;
         ({ Object: O } = globalThis);
         var keep = 1;`,
        `let O;
         ({ Object: O } = globalThis);
         var keep = 1;
         let __x = 1;
         O.defineProperty(module.exports, "leak", { value: __x });`,
      ],
      [
        `const { ...g } = globalThis;
         var keep = 1;`,
        `const { ...g } = globalThis;
         var keep = 1;
         let __x = 1;
         g.defineProperty(module.exports, "leak", { value: __x });`,
      ],
    ] as const) {
      const options = { internalBindings: { added: ["__x"] } };
      const result = checkContract(
        buildContract(contractAst(before), options),
        contractAst(after),
        null,
        options
      );

      expect(result.ok).toBe(false);
      expect(result.failure).toMatchObject({
        check: "internalBindings",
        reason: "internal-binding-exported",
      });
    }
  });

  it("accepts removing a binding unrelated to a destructured global property", () => {
    const result = checkRemoved(
      `let hidden = 1;
       const { other } = globalThis;
       other;`,
      `const { other } = globalThis;
       other;`,
      ["hidden"]
    );

    expect(result.ok).toBe(true);
  });
});

describe("contract safety · reflection reads and dynamic export methods", () => {
  it("refuses removing a binding read through global reflection", () => {
    for (const statement of [
      'Reflect.get(globalThis, "eval")("hidden");',
      'Object.getOwnPropertyDescriptor(globalThis, "eval").value("hidden");',
      'const R = Reflect; R.get(globalThis, "eval")("hidden");',
      'const { get: getGlobal } = Reflect; getGlobal(globalThis, "eval")("hidden");',
      'Reflect.get.call(Reflect, globalThis, "eval")("hidden");',
      'Object.getOwnPropertyDescriptor.apply(Object, [globalThis, "eval"]).value("hidden");',
      'const key = "eval"; Reflect.get(globalThis, key)("hidden");',
      "Object.getOwnPropertyDescriptors(globalThis);",
    ]) {
      const result = checkRemoved(`let hidden = 1;\n${statement}`, statement, [
        "hidden",
      ]);

      expect(result.ok, statement).toBe(false);
      expect(result.failure, statement).toMatchObject({
        check: "internalBindings",
        reason: "internal-binding-dynamic-read",
      });
    }
  });

  it("refuses removing a binding read by static global reflection", () => {
    const result = checkRemoved(
      `let hidden = 1; Reflect.get(globalThis, "hidden");`,
      `Reflect.get(globalThis, "hidden");`,
      ["hidden"]
    );

    expect(result.ok).toBe(false);
    expect(result.failure).toMatchObject({
      check: "internalBindings",
      reason: "internal-binding-host-observed",
    });
  });

  it("accepts removing a binding not read by global reflection", () => {
    for (const statement of [
      'Reflect.get(globalThis, "unrelated");',
      'Object.getOwnPropertyDescriptor(globalThis, "unrelated");',
    ]) {
      const result = checkRemoved(`let hidden = 1;\n${statement}`, statement, [
        "hidden",
      ]);

      expect(result.ok, statement).toBe(true);
    }
  });

  it("refuses exporting an added binding through a dynamic export method", () => {
    for (const [before, call] of [
      [
        `const m = "defineProperty";
         var keep = 1;`,
        'Object[m](module.exports, "leak", { value: __x });',
      ],
      [
        `const m = "defineProperty";
         const O = globalThis.Object;
         var keep = 1;`,
        'O[m](module.exports, "leak", { value: __x });',
      ],
      [
        `const m = "defineProperty";
         var keep = 1;`,
        'Reflect[m](module.exports, "leak", __x);',
      ],
      [
        `const m = "defineProperty";
         var keep = 1;`,
        'module.exports[m]("leak", __x);',
      ],
    ] as const) {
      const options = { internalBindings: { added: ["__x"] } };
      const result = checkContract(
        buildContract(contractAst(before), options),
        contractAst(`${before}
                     let __x = 1;
                     ${call}`),
        null,
        options
      );

      expect(result.ok, call).toBe(false);
      expect(result.failure, call).toMatchObject({
        check: "internalBindings",
        reason: "internal-binding-exported",
      });
    }
  });
});

describe("clean option overrides · dynamicConstants", () => {
  it("records dynamicConstants as not applied on the non-sandbox path", async () => {
    const result = await cleanBundle("(function () { return 1; })();", {
      dynamicConstants: true,
    });

    expect(result.audit.status).toBe("verified");
    expect(result.audit.clean.overrides).toContainEqual({
      option: "dynamicConstants",
      requested: true,
      applied: false,
    });
  });

  it("records dynamicConstants as applied when the sandbox prepass forwards it", async () => {
    const result = await cleanBundle(XOR_DECODER, {
      sandbox: true,
      sandboxOptions: SANDBOX_OPTIONS,
      dynamicConstants: true,
      replays: 2,
    });

    expect(result.audit.status).toBe("verified");
    expect(result.audit.clean.overrides).toContainEqual({
      option: "dynamicConstants",
      requested: true,
      applied: true,
    });
  });
});

describe("contract kinds · non-plan bindings with base input contracts", () => {
  it("accepts a compatible existing binding alongside an added internal binding", () => {
    const options = { internalBindings: ["helper"] };
    const result = checkContract(
      buildContract(contractAst("var x = 1;")),
      contractAst("var x = 1; let helper = 2;"),
      null,
      options
    );

    expect(result.ok).toBe(true);
  });

  it("refuses a var-to-let drift on an existing binding when input facts were not attached", () => {
    const options = { internalBindings: ["helper"] };
    const result = checkContract(
      buildContract(contractAst("var x = 1;")),
      contractAst("let x = 1; let helper = 2;"),
      null,
      options
    );

    expect(result.ok).toBe(false);
    expect(result.failure).toMatchObject({
      check: "internalBindings",
      reason: "internal-binding-declaration-kind",
    });
  });
});

describe("clean sandbox · fuzz rejection evidence retention", () => {
  it("keeps dynamic evidence and fuzz adjudication when a fuzz counterexample reverts the candidate", async () => {
    fuzzState.handler = (code, options) =>
      code === XOR_DECODER
        ? counterexampleFuzzResult(code, options?.candidateCode)
        : fuzzResultFor(code);

    const result = await cleanBundle(XOR_DECODER, {
      sandbox: true,
      sandboxOptions: SANDBOX_OPTIONS,
      runtimeTrace: true,
      fuzz: { cases: [{ id: "empty" }], maxCases: 1 },
      replays: 2,
      adjudication: "full",
    });

    expect(result.code).toBe(XOR_DECODER);
    expect(result.audit.status).toBe("reverted");
    expect(result.audit.rejection).toMatchObject({
      code: "behavior-mismatch",
      check: "differential",
    });

    if (
      !("fuzz" in result.audit) ||
      !("runtimeTrace" in result.audit) ||
      !("adjudication" in result.audit)
    ) {
      throw new Error("expected reverted clean audit with dynamic evidence");
    }

    const fuzz = result.audit.fuzz;
    const trace = result.audit.runtimeTrace;
    const decisions = result.audit.adjudication?.decisions;

    expect(fuzz).toBeDefined();
    expect(trace).toBeDefined();
    expect(fuzz && "sourceHash" in fuzz ? fuzz.sourceHash : undefined).toBe(
      sourceHash(XOR_DECODER)
    );
    expect(trace && "sourceHash" in trace ? trace.sourceHash : undefined).toBe(
      sourceHash(XOR_DECODER)
    );
    expect(Array.isArray(decisions)).toBe(true);
    expect(
      Array.isArray(decisions) &&
        decisions.some(
          (entry) =>
            isDecisionRecord(entry) &&
            entry.pass === "restore" &&
            entry.kind === "fuzz" &&
            entry.verdict === "reject" &&
            entry.check === "fuzz-differential"
        )
    ).toBe(true);
  });
});
