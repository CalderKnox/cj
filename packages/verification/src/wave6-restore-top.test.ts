import { sha256 } from "@cj/engine/hash.js";
import { rebuildBundle } from "@cj/restore";
import { cleanBundle } from "@cj/restore/clean.js";
import { deobfuscateAsyncWithEvidence } from "@cj/restore/deobfuscate.js";
import {
  createDecisionLog,
  recordDecision,
  toAudit,
} from "@cj/restore/model/decision.js";
import type { DecisionInput } from "@cj/restore/model/decision.js";
import { isValidLintReport } from "@cj/restore/output-lint.js";
import { runFuzzing } from "@cj/restore/runtime-fuzz.js";
import { collectRuntimeTrace } from "@cj/restore/runtime-instrument.js";
import {
  collectCandidates,
  reduceVerified,
} from "@cj/restore/verified-reduction.js";
import { afterEach, describe, expect, it, vi } from "vitest";

type CleanResult = Awaited<ReturnType<typeof cleanBundle>>;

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

afterEach(() => {
  vi.unstubAllEnvs();
});

function withForcedHook(options: {
  sandbox?: boolean;
  __forceEquivalence?: string;
}) {
  // SAFETY: the test intentionally passes an invalid forced verdict through
  // cleanBundle's runtime option validation.
  return options as Parameters<typeof cleanBundle>[1];
}

function requireEquivalence(result: CleanResult) {
  if (!("equivalence" in result.audit)) {
    throw new Error("expected clean audit equivalence");
  }

  return result.audit.equivalence;
}

function requirePrepare(result: CleanResult) {
  const prepare = "prepare" in result.audit ? result.audit.prepare : undefined;

  if (prepare === undefined) {
    throw new Error("expected clean audit prepare evidence");
  }

  return prepare;
}

function requireRuntime(result: CleanResult) {
  const runtime = "runtime" in result.audit ? result.audit.runtime : undefined;

  if (runtime === null || runtime === undefined) {
    throw new Error("expected clean audit runtime evidence");
  }

  return runtime;
}

function requireLimitations(result: CleanResult) {
  const limitations =
    "limitations" in result.audit ? result.audit.limitations : undefined;

  if (limitations === undefined) {
    throw new Error("expected clean audit limitations");
  }

  return limitations;
}

function requireAdjudication(result: CleanResult) {
  if (
    !("adjudication" in result.audit) ||
    result.audit.adjudication === undefined
  ) {
    throw new Error("expected clean audit adjudication");
  }

  return result.audit.adjudication;
}

describe("clean sandbox option validation", () => {
  it("rejects the vm runtime before running sandbox preprocessing", async () => {
    await expect(
      cleanBundle(XOR_DECODER, {
        sandbox: true,
        runtime: "vm",
        sandboxOptions: SANDBOX_OPTIONS,
      })
    ).rejects.toThrow(/quickjs/);
  });

  it("rejects invalid test hooks before a sandbox mismatch can revert", async () => {
    const state = `function dec(x) {
      dec.count = (dec.count || 0) + 1;
      return x + dec.count;
    }
    var a = dec(10);
    var b = dec(10);
    console.log(a, b);`;

    await expect(
      cleanBundle(
        state,
        withForcedHook({ sandbox: true, __forceEquivalence: "equivalent" })
      )
    ).rejects.toThrow(/different.*unstable/);
  });

  it("rejects unauthorized test hooks outside a test process", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VITEST", "");
    vi.stubEnv("CJ_ALLOW_TEST_HOOKS", "");

    await expect(
      cleanBundle(XOR_DECODER, {
        sandbox: true,
        __forceEquivalence: "different",
        sandboxOptions: SANDBOX_OPTIONS,
      })
    ).rejects.toThrow(/test-only/);
  });
});

describe("clean sandbox successful audit binding", () => {
  it("binds input/output/runtime, guarantees and limitations to the final result", async () => {
    const stable = rebuildBundle('var value = "hello";\nvalue;').code;
    const code = stable.replace('"hello"', 'atob("aGVsbG8=")');
    const result = await cleanBundle(code, {
      sandbox: true,
      sandboxOptions: SANDBOX_OPTIONS,
      replays: 2,
      adjudication: "full",
    });

    expect(result.audit.status).toBe("verified");
    expect(result.changed).toBe(true);
    expect(Reflect.get(result.audit, "restoreEquivalence")).toMatchObject({
      status: "skipped",
      reason: "no-candidate-changes",
    });
    expect(result.audit.inputHash).toBe(sha256(code));
    expect(result.audit.outputHash).toBe(sha256(result.code));

    const runtime = requireRuntime(result);
    const equivalence = requireEquivalence(result);

    if (!("runtime" in equivalence) || equivalence.runtime === null) {
      throw new Error("expected final equivalence runtime");
    }

    expect(runtime.configHash).toBe(equivalence.runtime.configHash);
    expect(result.audit.guarantees).toContain("behavioral-equivalence");
    expect(result.audit.guarantees).toContain("replay-stability");
    expect(result.audit.guarantees).not.toContain("no-change-identity");
    expect(requireLimitations(result)).toContain(
      "timers-observed-within-bounded-horizon"
    );

    const adjudication = requireAdjudication(result);
    const log = createDecisionLog();

    for (const decision of adjudication.decisions ?? []) {
      // SAFETY: `full` audit serialized normalized DecisionEntry records.
      // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- serialized audit decision reconstructs DecisionInput.
      recordDecision(log, decision as unknown as DecisionInput);
    }

    const expected = toAudit(log, {
      full: true,
      binding: {
        inputHash: sha256(code),
        outputHash: sha256(result.code),
        configHash: runtime.configHash,
        environmentHash: runtime.environmentHash,
      },
    });

    expect(adjudication.hash).toBe(expected.hash);
  });

  it("wires onSandboxSources to the sandbox pre-pass", async () => {
    const sources: string[] = [];
    const result = await cleanBundle(XOR_DECODER, {
      sandbox: true,
      sandboxOptions: SANDBOX_OPTIONS,
      onSandboxSources(candidates) {
        for (const candidate of candidates) {
          sources.push(candidate.source);
        }
      },
    });

    expect(result.audit.status).toBe("verified");
    expect(sources.length).toBeGreaterThan(0);
  });
});

describe("clean sandbox prepare audit refusal evidence", () => {
  it("keeps prepare evidence when Stage A equivalence throws", async () => {
    const result = await cleanBundle(XOR_DECODER, {
      sandbox: true,
      sandboxOptions: SANDBOX_OPTIONS,
      clock: { mode: "real" },
    });

    expect(result.audit.status).toBe("reverted");
    expect(result.code).toBe(XOR_DECODER);
    expect(result.audit.rejection).toMatchObject({
      code: "runtime-error",
      check: "prepare-equivalence",
      stage: "prepare",
    });
    expect(requirePrepare(result)).toMatchObject({
      changed: true,
      status: "failed",
    });
  });

  it("marks an unambiguous module pre-pass as failed on refusal", async () => {
    const code = `export const value = dec(0);
      function dec(i) { return ["x"][i]; }`;
    const result = await cleanBundle(code, {
      sandbox: true,
      sourceType: "unambiguous",
      sandboxOptions: SANDBOX_OPTIONS,
    });

    expect(result.audit.status).toBe("reverted");
    expect(result.audit.rejection).toMatchObject({
      code: "prepass-module-unverifiable",
      check: "prepare",
    });
    expect(requirePrepare(result).status).toBe("failed");
  });
});

describe("verified reduction hidden-write owner propagation", () => {
  const cases = [
    {
      id: "object __proto__ literal",
      setup: `var o = { __proto__: { hidden: 1 } };`,
    },
    {
      id: "prototype delete",
      setup: `delete String.prototype.trim;`,
    },
  ];

  for (const entry of cases) {
    it(`refuses a caller of a function containing ${entry.id}`, async () => {
      const code = `
function install() {
  ${entry.setup}
  return 1;
}
function wrapper() {
  var value = install();
  var total = value + 1;
  return total;
}
wrapper();
sink.visible = 1;
"done";
`;
      const candidates = collectCandidates(code);
      const wrapper = candidates.find(
        (candidate) =>
          candidate.kind === "stub-function-body" &&
          candidate.label === "wrapper"
      );

      expect(wrapper).toBeUndefined();

      const result = await reduceVerified(code, { original: code });

      expect(result.audit.attempts).not.toContainEqual(
        expect.objectContaining({
          kind: "stub-function-body",
          label: "wrapper",
          status: "accepted",
        })
      );
      expect(result.code).toContain("var total = value + 1;");
    });
  }
});

describe("runtime instrumentation and fuzz boundaries", () => {
  it("caps a guest-inflated event sink length", async () => {
    const trace = await collectRuntimeTrace(
      "globalThis.__cj_events = []; globalThis.__cj_events.length = 1000000000;"
    );

    expect(trace.truncated).toBe(true);
    expect(trace.complete).toBe(false);
    expect(trace.limitations).toContain("runtime-trace-event-budget");
  });

  it("fails closed when the guest corrupts the event sink", async () => {
    const trace = await collectRuntimeTrace(
      'globalThis.__cj_events = { length: "oops" };'
    );

    expect(trace.truncated).toBe(true);
    expect(trace.complete).toBe(false);
    expect(trace.limitations).toContain("runtime-trace-events-unreadable");
  });

  it("does not instrument destructuring or for-of assignment targets", async () => {
    const trace = await collectRuntimeTrace(
      `
        var el = {};
        var src = { x: window.name };
        ({ x: el.innerHTML } = src);
        for (el.outerHTML of [window.name]) {}
      `,
      { seed: 1, globals: { name: "secret" } }
    );

    expect(trace.complete).toBe(true);
    expect(trace.limitations).not.toContain("runtime-trace-execution-failed");
  });

  it("preserves undefined, NaN, -0 and bigint fuzz inputs", async () => {
    const result = await runFuzzing(
      `function f(x, y) {
        if (x === undefined && Object.is(y, -0) && g === undefined && Number.isNaN(n) && b === 5n) {
          throw new Error("kept-input");
        }
      }`,
      {
        cases: [
          {
            id: "edge",
            targetName: "f",
            args: [undefined, -0],
            globals: { g: undefined, n: Number.NaN, b: 5n },
          },
        ],
      },
      { seed: 1, maxCases: 1, feedback: false }
    );

    expect(result.status).toBe("crashed");
    expect(result.crashed).toBe(1);
    expect(result.cases[0]?.failureKind).toBe("program");
  });

  it("compares error code and async rejection in fuzz differentials", async () => {
    const codeDifference = await runFuzzing(
      `function f() { var e = new Error("same"); e.code = "A"; throw e; }`,
      { cases: [{ targetName: "f", args: [] }] },
      {
        seed: 1,
        maxCases: 1,
        feedback: false,
        candidateCode: `function f() { var e = new Error("same"); e.code = "B"; throw e; }`,
      }
    );
    const rejection = await runFuzzing(
      'Promise.reject(new Error("A")); 0',
      { cases: [{ id: "empty" }] },
      {
        seed: 1,
        maxCases: 1,
        feedback: false,
        candidateCode: 'Promise.reject(new Error("B")); 0',
      }
    );

    expect(codeDifference.differential.counterexamples).toHaveLength(1);
    expect(
      codeDifference.differential.counterexamples[0]?.firstDifference?.field
    ).toBe("error");
    expect(rejection.differential.counterexamples).toHaveLength(1);
    expect(
      rejection.differential.counterexamples[0]?.firstDifference?.field
    ).toBe("asyncError");
  });

  it("marks skipped differential budget as incomplete", async () => {
    const original = "function f(p) { return p + 1; }";
    const result = await runFuzzing(
      original,
      {
        cases: [
          { targetName: "f", args: [1] },
          { targetName: "f", args: [2] },
        ],
      },
      {
        seed: 1,
        maxCases: 2,
        maxDifferentialRuns: 1,
        feedback: false,
        candidateCode: original,
      }
    );

    expect(result.differential.planned).toBe(2);
    expect(result.differential.executed).toBe(1);
    expect(result.differential.skipped).toBe(1);
    expect(result.differential.complete).toBe(false);
    expect(result.complete).toBe(false);
    expect(result.limitations).toContain("runtime-fuzz-differential-budget");
  });
});

describe("output lint report validation", () => {
  it("rejects diagnostics arrays with malformed entries", () => {
    expect(isValidLintReport({ diagnostics: [null] })).toBe(false);
    expect(isValidLintReport({ diagnostics: ["bad"] })).toBe(false);
    expect(isValidLintReport({ diagnostics: [{ code: "rule" }] })).toBe(true);
  });
});

describe("deobfuscation fixpoint evidence", () => {
  it("reports exhausted rounds and max-rounds for non-sandbox evidence", async () => {
    const result = await deobfuscateAsyncWithEvidence("var a=1", {
      maxRounds: 1,
    });

    expect(result.rounds).toBe(1);
    expect(result.converged).toBe(false);
    expect(result.stopReason).toBe("max-rounds");
    expect(result.sandbox).toBeNull();
  });
});
