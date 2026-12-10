import vm from "node:vm";

import { rebuildBundle, restoreProgram } from "cj";
import { describe, expect, it } from "vitest";

const TRIAL = { transforms: { scalarPropagation: true } };

type RebuildOptions = NonNullable<Parameters<typeof rebuildBundle>[1]>;
type RebuildResult = ReturnType<typeof rebuildBundle>;

function trial(code: string, options: RebuildOptions = {}) {
  return rebuildBundle(code, { ...TRIAL, ...options });
}

function normalize(code: string) {
  return code.replaceAll(/\s+/g, " ").trim();
}

function run(code: string, expression: string) {
  return vm.runInNewContext(
    `(() => { ${code}; return (${expression}); })()`,
    {},
    {
      timeout: 1000,
    }
  );
}

function refusalCodes(audit: RebuildResult["audit"]) {
  return audit.refusals.map((entry) => entry.code);
}

describe("scalar propagation · cross-block constants", () => {
  it("folds a same-value if/else join through the normal rebuild entry", () => {
    const code = "function f(p){let x;if(p){x=7}else{x=7}return x+1}";
    const result = trial(code);

    expect(result.audit.status).toBe("verified");
    expect(normalize(result.code)).toContain("return 8;");
    expect(run(result.code, "f(true)")).toBe(8);
    expect(run(result.code, "f(false)")).toBe(8);
  });

  it("proves a switch join that straight-line local propagation leaves alone", () => {
    const code =
      "function f(p){let x;switch(p){case 1:x=7;break;default:x=7}return x+1}";
    const baseline = rebuildBundle(code);
    const result = trial(code);

    expect(normalize(baseline.code)).toContain("return x + 1;");
    expect(normalize(result.code)).toContain("return 8;");
    expect(result.audit.transforms.scalarReplacement).toBeGreaterThan(0);
    const factStats = result.audit.transforms.scalarFactStats;

    if (!factStats) {
      throw new Error("expected scalar fact statistics");
    }

    expect(factStats.proven).toBeGreaterThan(0);
    expect(run(result.code, "f(1)")).toBe(8);
    expect(run(result.code, "f(2)")).toBe(8);
  });

  it("keeps QuickJS equivalence for the trial output", async () => {
    const code =
      "function f(p){let x;switch(p){case 1:x=7;break;default:x=7}return x+1}f(1);f(2);";
    const result = await restoreProgram(code, TRIAL);

    expect(normalize(result.code)).toContain("return 8;");
    expect(result.audit.status).toBe("verified");
    expect(result.audit.equivalence.status).toBe("equivalent");
  });
});

describe("scalar propagation · refusals", () => {
  it("keeps a read when the join has different constants", () => {
    const code = "function f(p){let x;if(p){x=7}else{x=9}return x+1}";
    const result = trial(code);

    expect(normalize(result.code)).toContain("return x + 1;");
    expect(refusalCodes(result.audit)).toContain("scalar-non-constant-join");
    expect(run(result.code, "f(true)")).toBe(8);
    expect(run(result.code, "f(false)")).toBe(10);
  });

  it("keeps a read when only one branch assigns", () => {
    const code = "function f(p){let x;if(p){x=7}return x+1}";
    const result = trial(code);

    expect(normalize(result.code)).toContain("return x + 1;");
    expect(refusalCodes(result.audit)).toContain("scalar-non-constant-join");
    expect(Number.isNaN(run(result.code, "f(false)"))).toBe(true);
  });

  it("refuses a TDZ read in its own initializer", () => {
    const code = "function f(){let x=x+1;return x}";
    const result = trial(code);

    expect(normalize(result.code)).toContain("let x = x + 1;");
    expect(refusalCodes(result.audit)).toContain("scalar-uninitialized");
    expect(() => run(result.code, "f()")).toThrow(
      /Cannot access 'x' before initialization/
    );
  });

  it("refuses a value after a closure write and an unknown call", () => {
    const code =
      "function f(p){let x=1;const g=()=>{x=9};if(p){g()}return x+1}";
    const result = trial(code);

    expect(normalize(result.code)).toContain("return x + 1;");
    expect(refusalCodes(result.audit)).toContain("scalar-closure-write");
    expect(run(result.code, "f(true)")).toBe(10);
    expect(run(result.code, "f(false)")).toBe(2);
  });

  it("refuses a signed-zero join", () => {
    const code =
      "function f(p){let x;if(p){x=0}else{x=-0}return Object.is(x,-0)}";
    const result = trial(code);

    expect(normalize(result.code)).toContain("Object.is(x, -0)");
    expect(refusalCodes(result.audit)).toContain(
      "scalar-signed-zero-ambiguity"
    );
    expect(run(result.code, "f(true)")).toBe(false);
    expect(run(result.code, "f(false)")).toBe(true);
  });

  it("refuses a NaN join instead of introducing a shadowable global", () => {
    const code =
      "function f(p){let x;if(p){x=NaN}else{x=NaN}return Number.isNaN(x)}";
    const result = trial(code);

    expect(normalize(result.code)).toContain("Number.isNaN(x)");
    expect(run(result.code, "f(true)")).toBe(true);
  });
});

describe("scalar propagation · unlocked dead branches", () => {
  it("deletes a branch after propagation proves the test", () => {
    const code =
      'function f(p){let x;if(p){x=7}else{x=7}if(x===7){console.log("yes")}else{console.log("no")}}';
    const result = trial(code);

    expect(normalize(result.code)).toContain('console.log("yes")');
    expect(normalize(result.code)).not.toContain('console.log("no")');
    expect(result.audit.transforms.deadBranchFold).toBeGreaterThan(0);
  });

  it("keeps a removed branch's var hoisting visible", () => {
    const code =
      'function f(p){let x;if(p){x=7}else{x=7}if(x===7){console.log("yes")}else{var y=2}return y}';
    const result = trial(code);

    expect(normalize(result.code)).toContain("var y");
    expect(refusalCodes(result.audit)).toContain("hoisted-binding-in-branch");
    expect(run(result.code, "f(true)")).toBeUndefined();
  });

  it("preserves an observable condition effect", () => {
    const code =
      'function f(p){let x;if(p){x=7}else{x=7}if(console.log("t"),x===7){return 1}else{return 2}}';
    const result = trial(code);

    expect(normalize(result.code)).toContain('console.log("t")');
    expect(run(result.code, "f(true)")).toBe(1);
  });

  it("refuses a branch whose kept block would become a directive", () => {
    const code = 'function f(){if(true)"x";return 1}';
    const result = trial(code);

    expect(refusalCodes(result.audit)).toContain("directive-branch");
  });
});

describe("scalar propagation · determinism and fallback", () => {
  it("is deterministic and idempotent on the normal rebuild entry", () => {
    const code =
      "function f(p){let x;switch(p){case 1:x=7;break;default:x=7}return x+1}";
    const first = trial(code);
    const second = trial(code);
    const again = trial(first.code);

    expect(first.code).toBe(second.code);
    expect(first.audit.transforms).toEqual(second.audit.transforms);
    expect(again.code).toBe(first.code);
    expect(again.audit.status).toBe("verified");
  });

  it("returns the original input when the fixed point is not reached", () => {
    const code =
      "function f(p){let x;switch(p){case 1:x=7;break;default:x=7}return x+1}";
    const result = trial(code, { maxRounds: 1 });

    expect(result.audit.status).toBe("reverted");
    expect(result.audit.converged).toBe(false);
    expect(result.audit.stopReason).toBe("max-rounds");
    expect(result.code).toBe(code);
  });
});

describe("scalar propagation · adversarial read points", () => {
  it("folds a same-value ternary read and preserves both paths", () => {
    const code = "function f(p){let x=p?7:7;return x+1}";
    const result = trial(code);

    expect(result.audit.status).toBe("verified");
    expect(normalize(result.code)).toContain("return 8;");
    expect(run(result.code, "f(true)")).toBe(8);
    expect(run(result.code, "f(false)")).toBe(8);
  });

  it("refuses a ternary join with different constants", () => {
    const code = "function f(p){let x=p?7:9;return x+1}";
    const result = trial(code);

    expect(normalize(result.code)).toContain("return x + 1;");
    expect(refusalCodes(result.audit)).toContain("scalar-non-constant-join");
    expect(run(result.code, "f(true)")).toBe(8);
    expect(run(result.code, "f(false)")).toBe(10);
  });

  it("refuses a short-circuit assignment whose left side is unknown", () => {
    const code = "function f(a){let x=a||7;return x+1}";
    const result = trial(code);

    expect(normalize(result.code)).toContain("return x + 1;");
    expect(refusalCodes(result.audit)).toContain("scalar-non-constant-join");
    expect(run(result.code, "f(0)")).toBe(8);
    expect(run(result.code, "f(1)")).toBe(2);
  });

  it("keeps a same-node write's new value for the following read", () => {
    const code = "function f(){let x=1;x=x+1;return x}";
    const result = trial(code);

    expect(result.audit.status).toBe("verified");
    expect(run(result.code, "f()")).toBe(2);
  });

  it("refuses a join across a try/catch that may write the binding", () => {
    const code =
      "function f(p){let x=1;try{if(p)throw 1;x=2}catch(e){}return x}";
    const result = trial(code);

    expect(normalize(result.code)).toContain("try");
    expect(run(result.code, "f(true)")).toBe(1);
    expect(run(result.code, "f(false)")).toBe(2);
  });

  it("does not fold a binding read through an aliased member write", () => {
    const code = "function f(){const o={v:1};const a=o;a.v=2;return o.v+o.v}";
    const result = trial(code);

    expect(normalize(result.code)).toContain("o.v");
    expect(run(result.code, "f()")).toBe(4);
  });

  it("proves reads inside a top-level function that is never called", () => {
    const code = "function g(){let x;if(1){x=7}else{x=7}return x+1} const y=1;";
    const result = trial(code);

    expect(result.audit.status).toBe("verified");
    expect(normalize(result.code)).toContain("return 8;");
    expect(run(result.code, "g()")).toBe(8);
  });

  it("preserves evaluation order and effects when a branch is folded", () => {
    const code =
      'function f(p){let x;if(p){console.log("a");x=7}else{console.log("b");x=7}return x+1}';
    const result = trial(code);

    expect(normalize(result.code)).toContain("return 8;");
    expect(runWithLogs(result.code, "f(true)")).toEqual({
      value: 8,
      logs: ["a"],
    });
    expect(runWithLogs(result.code, "f(false)")).toEqual({
      value: 8,
      logs: ["b"],
    });
  });
});

function runWithLogs(code: string, expression: string) {
  const logs: string[] = [];

  const value = vm.runInNewContext(
    `(() => { ${code}; return (${expression}); })()`,
    { console: { log: (...args: unknown[]) => logs.push(args.join(" ")) } },
    { timeout: 1000 }
  );

  return { value, logs };
}
