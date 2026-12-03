import { describe, expect, it } from "vitest";

import { rebuildBundle } from "../../src/restore/rebuild.js";
import { restoreProgram } from "../../src/restore/restore.js";
import { reduceVerified } from "../../src/restore/verified-reduction.js";

const UNUSED_FUNCTION = `
var keep = 1;
function unused() {
  var table = ["aaaa", "bbbb", "cccc", "dddd", "eeee", "ffff", "gggg", "hhhh"];
  return table.join("-");
}
keep;
`;

const USED_FUNCTION = `
function used() {
  var x = 1;
  var y = 2;
  return x + y + Date.now();
}
var result = used();
result;
`;

describe("verified reduction", () => {
  it("stubs an unobserved function body only when the closed runtime agrees", async () => {
    const result = await reduceVerified(UNUSED_FUNCTION, {
      original: UNUSED_FUNCTION,
    });

    expect(result.changed).toBe(true);
    expect(result.audit.accepted).toBeGreaterThan(0);
    expect(result.audit.attempts).toContainEqual(
      expect.objectContaining({
        kind: "stub-function-body",
        status: "accepted",
      })
    );
    expect(result.code).toContain("function unused() {}");
  });

  it("rejects a stub that changes observed behavior", async () => {
    const result = await reduceVerified(USED_FUNCTION, {
      original: USED_FUNCTION,
    });

    expect(result.changed).toBe(false);
    expect(result.audit.accepted).toBe(0);
    expect(result.audit.attempts).toContainEqual(
      expect.objectContaining({
        kind: "stub-function-body",
        status: "rejected",
        reason: "different",
      })
    );
  });

  it("removes an unobserved top-level IIFE", async () => {
    const code = "(function () { var unused = 1; })(); var keep = 1; keep;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).toContain("var keep = 1");
    expect(result.audit.accepted).toBeGreaterThan(0);
  });

  it("unwraps an IIFE when deleting it would change observed behavior", async () => {
    const code =
      "(function () { let x = 1; console.log(x); })(); var keep = 1; keep;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("(function");
    expect(result.code).toContain("console.log");
    expect(result.audit.accepted).toBeGreaterThan(0);
  });

  it("unwraps a nested IIFE with var without creating globals", async () => {
    const code =
      "function outer() { (function () { var x = 1; console.log(x); })(); } outer(); var keep = 1; keep;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("(function");
    expect(result.code).toContain("console.log");
    expect(result.audit.accepted).toBeGreaterThan(0);
  });

  it("does not unwrap a named IIFE that may reference its own name", async () => {
    const code =
      "(function f() { console.log(typeof f); })(); var keep = 1; keep;";
    const result = await reduceVerified(code, { original: code });

    expect(result.code).toContain("function f");
  });

  it("inlines a single-return no-arg IIFE expression", async () => {
    const code = "var x = (function () { return 1 + 2; })(); x;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("(function");
    expect(result.code).toContain("1 + 2");
  });

  it("unwraps a parameterized IIFE by materializing let parameters", async () => {
    const code =
      "(function (a, b) { console.log(a + b); })(1, 2); var keep = 1; keep;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("(function");
    expect(result.code).toContain("console.log(a + b)");
    expect(result.code).toContain("let a = 1");
  });

  it("inlines a parameterized single-return IIFE with literal arguments", async () => {
    const code = "var x = (function (a, b) { return a + b; })(1, 2); x;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("(function");
    expect(result.code).toContain("1 + 2");
  });

  it("inlines an arrow IIFE with an expression body", async () => {
    const code = "var x = (() => 1 + 2)(); x;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("=>");
    expect(result.code).toContain("1 + 2");
  });

  it("refuses parameterized unwrapping when a param collides with a var", async () => {
    const code =
      "(function (p) { var p = 2; console.log(p); })(1); var keep = 1; keep;";
    const result = await reduceVerified(code, { original: code });

    expect(result.code).toContain("function");
  });

  it("hoists a multi-statement IIFE initializer", async () => {
    const code =
      "var x = (function (a) { console.log(a); return a * 2; })(3); x;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("(function");
    expect(result.code).toContain("console.log(a)");
    expect(result.code).toContain("x = a * 2");
    expect(result.code).toContain("let a = 3");
  });

  it("unwraps a top-level IIFE by converting top-level var to let", async () => {
    const code =
      "(function () { var x = 1; console.log(x); })(); var keep = 1; keep;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("(function");
    expect(result.code).toContain("let x = 1");
  });

  it("hoists a top-level var in an IIFE initializer", async () => {
    const code =
      "var y = (function () { var x = 1; console.log(x); return x + 1; })(); y;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("(function");
    expect(result.code).toContain("let x = 1");
    expect(result.code).toContain("y = x + 1");
  });

  it("refuses var-to-let conversion when the var is read before declaration", async () => {
    const code =
      "(function () { console.log(x); var x = 1; })(); var keep = 1; keep;";
    const result = await reduceVerified(code, { original: code });

    expect(result.code).toContain("function");
  });

  it("refuses var-to-let conversion with duplicate var declarations", async () => {
    const code =
      "(function () { var x = 1; var x = 2; console.log(x); })(); var keep = 1; keep;";
    const result = await reduceVerified(code, { original: code });

    expect(result.code).toContain("function");
  });

  it("hoists a multi-statement IIFE assignment", async () => {
    const code =
      "var x = 0; x = (function () { console.log(1); return 2; })(); x;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("(function");
    expect(result.code).toContain("x = 2");
  });

  it("hoists a no-return IIFE assignment to undefined", async () => {
    const code = "var x = 1; x = (function () { console.log(1); })(); x;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("(function");
    expect(result.code).toContain("x = void 0");
  });

  it("does not hoist an IIFE with an early return", async () => {
    const code =
      "var x = (function () { if (Date.now()) return 1; return 2; })(); x;";
    const result = await reduceVerified(code, { original: code });

    expect(result.code).toContain("function");
  });

  it("turns a trailing IIFE return into an expression statement", async () => {
    const code =
      "(function () { console.log(1); return 2; })(); var keep = 1; keep;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("(function");
    expect(result.code).toContain("console.log(1)");
  });

  it("keeps the completion value when inlining an IIFE in completion position", async () => {
    const code = "(function () { return 1; })();";
    const result = await reduceVerified(code, { original: code });

    expect(result.code).not.toContain("(function");
  });

  it("inlines a simple single-return call", async () => {
    const code = "function add(a, b) { return a + b; } var x = add(1, 2); x;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("add(1, 2)");
    expect(result.audit.accepted).toBeGreaterThan(0);
  });

  it("strips an overwritten primitive initializer", async () => {
    const code = 'var version_ = "jsjiami.com.v7"; version_ = 1; version_;';
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).toContain("var version_");
    expect(result.audit.accepted).toBeGreaterThan(0);
  });

  it("is deterministic and idempotent", async () => {
    const first = await reduceVerified(UNUSED_FUNCTION, {
      original: UNUSED_FUNCTION,
    });
    const second = await reduceVerified(UNUSED_FUNCTION, {
      original: UNUSED_FUNCTION,
    });

    expect(second.code).toBe(first.code);
    expect(second.audit.accepted).toBe(first.audit.accepted);

    const again = await reduceVerified(first.code, {
      original: UNUSED_FUNCTION,
    });

    expect(again.changed).toBe(false);
    expect(again.audit.accepted).toBe(0);
  });
});

const PROTOTYPE_WRITING_FUNCTION = `
function patchStringPrototype() {
  const ignored = 12345;
  String.prototype.__cj_probe = 1;
  return ignored + 6;
}
patchStringPrototype();
var keep = 1;
keep;
`;

describe("verified reduction unobservable effects", () => {
  it("refuses to stub a function whose body mutates an intrinsic prototype", async () => {
    const result = await reduceVerified(PROTOTYPE_WRITING_FUNCTION, {
      original: PROTOTYPE_WRITING_FUNCTION,
    });

    expect(result.changed).toBe(false);
    expect(result.audit.accepted).toBe(0);
    expect(result.code).toContain("String.prototype.__cj_probe = 1");
    expect(result.audit.staticRefused).toBeGreaterThan(0);
  });

  it("refuses to remove a top-level IIFE that mutates an intrinsic prototype", async () => {
    const code =
      '(function () { Object.defineProperty(String.prototype, "__cj_iife", { value: 1, configurable: true }); })(); var keep = 1; keep;';
    const result = await reduceVerified(code, { original: code });

    expect(result.code).toContain("Object.defineProperty(String.prototype");
    expect(result.audit.attempts).not.toContainEqual(
      expect.objectContaining({ kind: "remove-statement", status: "accepted" })
    );
    expect(result.audit.staticRefused).toBeGreaterThan(0);
  });

  it("refuses to unwrap a conditional prototype write without a truthiness proof", async () => {
    const code =
      "var flag = 0; var keep = 1; if (flag) String.prototype.__cj_cond = 1; keep;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(false);
    expect(result.code).toContain("if (flag)");
    expect(result.audit.staticRefused).toBeGreaterThan(0);
  });

  it("does not refuse reduction for a prototype write outside the candidate range", async () => {
    const code = UNUSED_FUNCTION.replace(
      "keep;",
      "String.prototype.__outside = 1; keep;"
    );
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).toContain("function unused() {}");
    expect(result.code).toContain("String.prototype.__outside = 1");
    expect(result.audit.staticRefused).toBe(0);
  });
});

describe("verified reduction integration", () => {
  it("runs through restoreProgram and keeps the verified status", async () => {
    const result = await restoreProgram(UNUSED_FUNCTION, {
      reduce: true,
      replays: 2,
    });

    expect(result.audit.status).toBe("verified");
    expect(result.audit.reduction?.status).toBe("verified");
    expect(result.audit.reduction?.accepted).toBeGreaterThan(0);
    expect(result.audit.guarantees).toContain("verified-reduction");
  });

  it("skips reduction when verification is disabled", async () => {
    const result = await restoreProgram(UNUSED_FUNCTION, {
      reduce: true,
      verify: false,
    });

    expect(result.audit.reduction?.status).toBe("skipped");
    expect(result.audit.reduction?.reason).toBe("verification-disabled");
  });

  it("never lets rebuildBundle execute input for reduction", () => {
    expect(() => rebuildBundle(UNUSED_FUNCTION, { reduce: true })).toThrow(
      /never executes input/
    );
  });
});

describe("verified reduction dynamic scope", () => {
  it("fails closed on direct eval", async () => {
    const code = "eval('var z = 1'); var x = (function () { return 1; })(); x;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(false);
    expect(result.audit.status).toBe("skipped");
    expect(result.audit.reason).toBe("direct-eval");
    expect(result.audit.accepted).toBe(0);
  });

  it("fails closed on with statements", async () => {
    const code = "with ({}) { var x = (function () { return 1; })(); } x;";
    const result = await reduceVerified(code, {
      original: code,
      sourceType: "script",
    });

    expect(result.changed).toBe(false);
    expect(result.audit.status).toBe("skipped");
    expect(result.audit.reason).toBe("with-statement");
    expect(result.audit.accepted).toBe(0);
  });

  it("skips reduction through restoreProgram when direct eval is present", async () => {
    const code = "eval('1'); var x = (function () { return 1; })(); x;";
    const result = await restoreProgram(code, { reduce: true, replays: 2 });

    expect(result.audit.reduction?.status).toBe("skipped");
    expect(result.audit.reduction?.reason).toBe("direct-eval");
  });
});

describe("verified reduction audit", () => {
  it("reports a genuine fixed point as converged", async () => {
    const code = "var keep = 1; keep;";
    const result = await reduceVerified(code, { original: code });

    expect(result.audit.converged).toBe(true);
    expect(result.audit.stopReason).toBe("fixed-point");
  });

  it("does not claim convergence when the round budget is exhausted", async () => {
    const result = await reduceVerified(UNUSED_FUNCTION, {
      original: UNUSED_FUNCTION,
      reduction: { maxRounds: 1 },
    });

    expect(result.audit.accepted).toBeGreaterThan(0);
    expect(result.audit.converged).toBe(false);
    expect(result.audit.stopReason).toBe("round-budget");
  });

  it("does not claim convergence when the candidate budget is exhausted", async () => {
    const result = await reduceVerified(UNUSED_FUNCTION, {
      original: UNUSED_FUNCTION,
      reduction: { maxCandidates: 1 },
    });

    expect(result.audit.candidatesTried).toBe(1);
    expect(result.audit.converged).toBe(false);
    expect(result.audit.stopReason).toBe("candidate-budget");
  });
});
