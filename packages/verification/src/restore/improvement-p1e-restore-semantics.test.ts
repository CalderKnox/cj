import { parse } from "@babel/parser";
import traverse from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import { restoreProgram } from "@cj/restore";
import {
  JUMP_CODES,
  JUMP_REASONS,
  resolveIndirectJump,
} from "@cj/restore/transformer/control-flow/indirect-jump.js";
import type { LoopNode } from "@cj/restore/transformer/control-flow/indirect-jump/guards.js";
import {
  REDUCTION_EFFECT_MATRIX,
  collectCandidates,
  reduceVerified,
  reductionEffectPolicy,
} from "@cj/restore/verified-reduction.js";
import { describe, expect, it } from "vitest";

const UNUSED_FUNCTION = `function neverCalled() {
  const a = 1;
  const b = a + 2;
  const c = b + 3;
  const d = c + 4;
  const e = d + 5;
  const f = e + 6;
  return f;
}
"done";
`;

const DEGRADED_FIXTURE = `var keep = 1;
function unused() {
  var table = ["aaaa", "bbbb", "cccc", "dddd", "eeee", "ffff", "gggg", "hhhh"];
  return table.join("-");
}
keep;
`;

function reductionOf(
  audit: Awaited<ReturnType<typeof restoreProgram>>["audit"]
) {
  return "reduction" in audit ? audit.reduction : null;
}

function loopPathOf(code: string) {
  const ast = parse(code, { sourceType: "script" });
  let loopPath: NodePath<LoopNode> | null = null;

  traverse(ast, {
    "WhileStatement|ForStatement"(path) {
      loopPath = path;
      path.stop();
    },
  });

  if (!loopPath) {
    throw new Error("fixture has no loop");
  }

  return loopPath;
}

function resolveJump(code: string) {
  return resolveIndirectJump(loopPathOf(code), { snapshotId: "p1e:1" });
}

describe("P1-E reduction effect matrix and audit state", () => {
  it("classifies every reduction kind explicitly and defaults unknown kinds to opaque", () => {
    const allowed = new Set([
      "observed",
      "partial",
      "opaque",
      "static-guard-required",
    ]);

    for (const policy of Object.values(REDUCTION_EFFECT_MATRIX)) {
      expect(allowed.has(policy.classification)).toBe(true);
      expect(policy.staticGuard.length).toBeGreaterThan(0);
      expect(policy.reason.length).toBeGreaterThan(0);
    }

    expect(
      REDUCTION_EFFECT_MATRIX["inline-iife-expression"]?.classification
    ).toBe("static-guard-required");
    expect(REDUCTION_EFFECT_MATRIX["strip-initializer"]?.classification).toBe(
      "observed"
    );
    expect(
      REDUCTION_EFFECT_MATRIX["inline-simple-functions"]?.classification
    ).toBe("partial");
    expect(reductionEffectPolicy("unknown-kind").classification).toBe("opaque");

    const code = `
      var sink = {};
      function wrapper() {
        return 1;
      }
      const local = 1;
    `;
    const candidates = collectCandidates(code, {
      reduction: { minBodyBytes: 1 },
    });

    expect(candidates.length).toBeGreaterThan(0);

    for (const candidate of candidates) {
      const policy = reductionEffectPolicy(candidate.kind);

      expect(candidate.unobservableEffect).toBe(policy.classification);
      expect(candidate.staticGuard).toBe(policy.staticGuard);
    }
  });

  it("never reports verified while carrying limitations or truncation", async () => {
    const limited = await reduceVerified(UNUSED_FUNCTION, {
      original: UNUSED_FUNCTION,
    });

    expect(limited.audit.status).toBe("unverified");
    expect(limited.audit.status).not.toBe("verified");
    expect(limited.audit.limitations).toContain(
      "replay-only-stub-reachability"
    );
    expect(limited.audit.state).toBe("degraded");
    expect(limited.audit.verified).toBe(false);
    expect(limited.audit.complete).toBe(false);
    expect(limited.audit.provenance.truncated).toBe(false);
    expect(limited.audit.provenance.limitations).toContain(
      "replay-only-stub-reachability"
    );

    const truncated = await reduceVerified(UNUSED_FUNCTION, {
      original: UNUSED_FUNCTION,
      reduction: { maxRounds: 1 },
    });

    expect(truncated.audit.status).toBe("unverified");
    expect(truncated.audit.status).not.toBe("verified");
    expect(truncated.audit.state).toBe("degraded");
    expect(truncated.audit.verified).toBe(false);
    expect(truncated.audit.complete).toBe(false);
    expect(truncated.audit.provenance.truncated).toBe(true);

    const cleanCode =
      "(function () { let x = 1; console.log(x); })(); var keep = 1; keep;";
    const clean = await reduceVerified(cleanCode, { original: cleanCode });

    expect(clean.audit.limitations).toEqual([]);
    expect(clean.audit.state).toBe("complete");
    expect(clean.audit.complete).toBe(true);
    expect(clean.audit.verified).toBe(clean.audit.status === "verified");

    const skipped = await reduceVerified("eval('1');", {
      original: "eval('1');",
    });

    expect(skipped.audit.status).toBe("skipped");
    expect(skipped.audit.state).toBe("degraded");
    expect(skipped.audit.verified).toBe(false);
    expect(skipped.audit.complete).toBe(false);
  });

  it("records candidate effect classification in attempts", async () => {
    const code =
      "(function () { const unused = {}; return 1; })(); var keep = 1; keep;";
    const result = await restoreProgram(code, { reduce: true, replays: 2 });

    const audit = result.audit;
    const reduction = "reduction" in audit ? audit.reduction : null;

    expect(reduction).toBeTruthy();

    const attempts = reduction?.attempts ?? [];

    expect(attempts.length).toBeGreaterThan(0);

    for (const attempt of attempts) {
      expect(attempt.unobservableEffect).toBeTypeOf("string");
      expect(attempt.unobservableEffect).not.toBe("opaque");
      expect(attempt.staticGuard).toBeTypeOf("string");
    }
  });
});

describe("P1-E restore reduction fail-closed semantics", () => {
  it("keeps a complete verified reduction accepted", async () => {
    const code = "(function () { const unused = {}; return 1; })();";
    const result = await restoreProgram(code, { reduce: true, replays: 2 });

    expect(result.audit.status).toBe("verified");
    expect(result.audit.state).toBe("complete");
    expect(result.audit.complete).toBe(true);
    expect(result.audit.verified).toBe(true);
    expect(reductionOf(result.audit)?.status).toBe("verified");
    expect(reductionOf(result.audit)?.state).toBe("complete");
    expect(result.audit.guarantees).toContain("verified-reduction");
  });

  it("reverts or refuses a degraded reduction and drops verified-reduction", async () => {
    const strict = await restoreProgram(DEGRADED_FIXTURE, {
      reduce: true,
      replays: 2,
    });

    expect(strict.audit.status).toBe("reverted");
    expect(strict.audit.rejection).toMatchObject({
      code: "reduction-incomplete",
      check: "reduction",
    });
    expect(strict.code).toBe(DEGRADED_FIXTURE);
    expect(strict.audit.state).toBe("degraded");
    expect(strict.audit.complete).toBe(false);
    expect(strict.audit.verified).toBe(false);
    expect(reductionOf(strict.audit)?.status).toBe("unverified");
    expect(reductionOf(strict.audit)?.verified).toBe(false);
    expect(strict.audit.guarantees).not.toContain("verified-reduction");

    const nonStrict = await restoreProgram(DEGRADED_FIXTURE, {
      reduce: true,
      replays: 2,
      strict: false,
    });

    expect(nonStrict.audit.status).toBe("unverified");
    expect(nonStrict.audit.state).toBe("degraded");
    expect(nonStrict.audit.verified).toBe(false);
    expect(reductionOf(nonStrict.audit)?.status).toBe("unverified");
    expect(nonStrict.audit.guarantees).not.toContain("verified-reduction");
    expect(nonStrict.code).not.toContain("function unused() {}");
  });

  it("refuses a truncated reduction through restoreProgram", async () => {
    const result = await restoreProgram(DEGRADED_FIXTURE, {
      reduce: true,
      replays: 2,
      reduction: { maxRounds: 1 },
    });

    expect(result.audit.status).not.toBe("verified");
    expect(reductionOf(result.audit)?.status).toBe("unverified");
    expect(reductionOf(result.audit)?.provenance?.truncated).toBe(true);
    expect(result.audit.guarantees).not.toContain("verified-reduction");
    expect(result.audit.state).toBe("degraded");
    expect(result.audit.complete).toBe(false);
    expect(result.audit.verified).toBe(false);
  });
});

describe("P1-E parse cache measurement is opt-in and byte-identical", () => {
  it("shares parse results only when output, hashes and audit stay identical", async () => {
    const uncached = await reduceVerified(UNUSED_FUNCTION, {
      original: UNUSED_FUNCTION,
      parseCache: false,
      metrics: true,
    });
    const cached = await reduceVerified(UNUSED_FUNCTION, {
      original: UNUSED_FUNCTION,
      parseCache: true,
      metrics: true,
    });

    expect(cached.code).toBe(uncached.code);
    expect(cached.changed).toBe(uncached.changed);
    expect(cached.audit).toEqual(uncached.audit);
    expect(cached.audit.inputHash).toBe(uncached.audit.inputHash);
    expect(cached.audit.outputHash).toBe(uncached.audit.outputHash);
    expect(cached.audit.originalHash).toBe(uncached.audit.originalHash);
    expect(cached.metrics?.parses).toBeLessThan(uncached.metrics?.parses ?? 0);
    expect(cached.metrics?.cacheHits).toBeGreaterThan(0);

    const defaulted = await reduceVerified(UNUSED_FUNCTION, {
      original: UNUSED_FUNCTION,
      metrics: true,
    });

    expect(Reflect.get(defaulted, "metrics")).toBeDefined();
    expect(defaulted.metrics?.parses).toBe(uncached.metrics?.parses);
    expect(defaulted.metrics?.cacheHits).toBe(0);
    expect(Reflect.get(uncached.audit, "parseCache")).toBeUndefined();
  });

  it("preserves parse error behavior with the cache enabled", async () => {
    const broken = "function (";
    const errors = [];

    for (const parseCache of [false, true]) {
      try {
        await reduceVerified(broken, { original: broken, parseCache });
        errors.push(null);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }

    expect(errors[0]).toBe(errors[1]);
    expect(errors[0]).toMatch(/Unexpected token|expected/i);
  });
});

describe("P1-E indirect jump conservative reason codes", () => {
  it("rejects call/apply/bind, duplicate definitions and alias recursion", () => {
    const callBindState = resolveJump(`
      function run() {
        var s = (function () { return 0; }).call(null);
        while (true) {
          switch (s) {
            case 0: s = 1; continue;
            case 1: return "done";
          }
        }
      }
    `);

    expect(callBindState.ok).toBe(false);

    if (!callBindState.ok) {
      expect(callBindState.reason).toBe(JUMP_REASONS.CALL_APPLY_BIND);
      expect(callBindState.evidence.code).toBe(JUMP_CODES.CALL_APPLY_BIND);
    }

    const callBindTable = resolveJump(`
      function run() {
        const J = [1, 2, 3].slice.call(null);
        var s = 0;
        while (true) {
          switch (J[s]) {
            case 1: s = 1; continue;
            case 2: s = 2; continue;
            case 3: return "done";
          }
        }
      }
    `);

    expect(callBindTable.ok).toBe(false);

    if (!callBindTable.ok) {
      expect(callBindTable.reason).toBe(JUMP_REASONS.CALL_APPLY_BIND);
      expect(callBindTable.evidence.code).toBe(JUMP_CODES.CALL_APPLY_BIND);
    }

    const multipleDefinitions = resolveJump(`
      function run() {
        var s = 0;
        var s = 1;
        while (true) {
          switch (s) {
            case 0: s = 1; continue;
            case 1: return "done";
          }
        }
      }
    `);

    expect(multipleDefinitions.ok).toBe(false);

    if (!multipleDefinitions.ok) {
      expect(multipleDefinitions.reason).toBe(
        JUMP_REASONS.MULTIPLE_REACHING_DEFINITIONS
      );
      expect(multipleDefinitions.evidence.code).toBe(
        JUMP_CODES.MULTIPLE_DEFINITIONS
      );
    }

    const recursion = resolveJump(`
      function run() {
        const J = A;
        const A = J;
        var s = 0;
        while (true) {
          switch (J[s]) {
            case 1: s = 1; continue;
            case 2: return "done";
          }
        }
      }
    `);

    expect(recursion.ok).toBe(false);

    if (!recursion.ok) {
      expect(recursion.reason).toBe(JUMP_REASONS.RECURSION);
      expect(recursion.evidence.code).toBe(JUMP_CODES.ALIAS_CYCLE);
    }
  });

  it("still accepts a simple transition table", () => {
    const accepted = resolveJump(`
      function run() {
        const J = [1, 2];
        var s = 0;
        while (true) {
          switch (s) {
            case 0: s = J[s]; continue;
            case 1: return "done";
          }
        }
      }
    `);

    expect(accepted.ok).toBe(true);
  });
});
