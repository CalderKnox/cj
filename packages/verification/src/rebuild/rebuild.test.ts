import { parse } from "@babel/parser";
import { rebuildBundle } from "@cj/restore/rebuild.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { expectSameBehavior } from "./helpers.js";

const squeeze = (code: string) => code.replaceAll(/\s+/g, " ").trim();

function rejectionOf(result: ReturnType<typeof rebuildBundle>) {
  if (!result.audit.rejection) {
    throw new Error("expected an audit rejection");
  }

  return result.audit.rejection;
}

describe("rebuildBundle: result contract", () => {
  it("returns code, changed and a verified audit", () => {
    const input = "(function () { var unused; return 1; })();";
    const result = rebuildBundle(input);

    expect(result.code).toBeTypeOf("string");
    expect(result.changed).toBe(true);
    expect(result.audit.status).toBe("verified");
    expect(result.audit.rejection).toBeNull();
    expect(result.audit.inputHash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.audit.outputHash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.audit.transforms.deadBindingRemoval).toBe(1);
    expect(result.audit.transforms.pureStatementRemoval).toBe(0);
    expect(result.audit.transforms.deadBranchFold).toBe(0);
    expect(result.audit.limitations).toContain("source-text-not-preserved");
  });

  it("does not rewrite when there is nothing to rebuild", () => {
    const input = "console.log(1);";
    const result = rebuildBundle(input);

    expect(result.changed).toBe(false);
    expect(result.code).toBe(input);
    expect(result.audit.status).toBe("verified");
  });

  it("is idempotent and deterministic", () => {
    const input =
      '(function () { var unused; 0; if (false) { log.push("dead"); } return 0x10 * 2; })();';

    const first = rebuildBundle(input);
    const second = rebuildBundle(input);
    const third = rebuildBundle(first.code);

    expect(second.code).toBe(first.code);
    expect(second.audit.outputHash).toBe(first.audit.outputHash);
    expect(third.code).toBe(first.code);
    expect(first.audit.idempotent).toBe(true);
  });

  it("reports the MECE effect summary of the input program", () => {
    const input = 'var a = 1; (function () { log.push("x"); })();';
    const result = rebuildBundle(input);

    expect(result.audit.effects.program).toEqual([
      { index: 0, type: "VariableDeclaration", category: "bind" },
      { index: 1, type: "ExpressionStatement", category: "call" },
    ]);
    expect(result.audit.effects.counts.bind).toBe(1);
    expect(result.audit.effects.counts.call).toBe(1);
  });

  it("records a rejected audit instead of claiming an unproven result", () => {
    const input = "(function () { var unused; return 1; })();";

    const result = rebuildBundle(input, {
      // 注入一个故意破坏模块链接的“证明”以验证 fail-closed 路径。
      __forceContractFailure: "moduleLinkage",
    });

    expect(result.audit.status).toBe("reverted");
    expect(result.code).toBe(input);
    expect(result.changed).toBe(false);
    expect(rejectionOf(result).code).toBe("contract-violation");
    expect(rejectionOf(result).check).toBe("moduleLinkage");
  });

  it("keeps an unverified result only when strict is disabled", () => {
    const input = "(function () { var unused; return 1; })();";

    const result = rebuildBundle(input, {
      strict: false,
      __forceContractFailure: "moduleLinkage",
    });

    expect(result.audit.status).toBe("unverified");
    expect(result.code).not.toBe(input);
    expect(result.audit.guarantees).toEqual([]);
  });

  it("honours transform selection", () => {
    const input = "(function () { var unused; 0; return 1; })();";

    const result = rebuildBundle(input, {
      transforms: {
        deadBindings: false,
        pureStatements: false,
        deadBranches: false,
        es6Syntax: false,
      },
    });

    expect(result.code).toContain("var unused");
    expect(result.code).toContain("0;");
    expect(result.audit.transforms.deadBindingRemoval).toBe(0);
    expect(result.audit.transforms.pureStatementRemoval).toBe(0);
  });
});

describe("rebuildBundle: test-only hooks", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("rejects __forceContractFailure outside a test process before rebuilding", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VITEST", "");
    vi.stubEnv("CJ_ALLOW_TEST_HOOKS", "");

    expect(() =>
      rebuildBundle("(function () { var unused; return 1; })();", {
        __forceContractFailure: "moduleLinkage",
      })
    ).toThrow(/test-only hook/);
  });

  it("keeps __forceContractFailure available inside the test process", () => {
    const input = "(function () { var unused; return 1; })();";

    const result = rebuildBundle(input, {
      __forceContractFailure: "moduleLinkage",
    });

    expect(result.audit.status).toBe("reverted");
    expect(result.code).toBe(input);
    expect(rejectionOf(result).check).toBe("moduleLinkage");
  });

  it("honours the explicit CJ_ALLOW_TEST_HOOKS escape hatch", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VITEST", "");
    vi.stubEnv("CJ_ALLOW_TEST_HOOKS", "1");

    const result = rebuildBundle("(function () { var unused; return 1; })();", {
      __forceContractFailure: "moduleLinkage",
      strict: false,
    });

    expect(result.audit.status).toBe("unverified");
    expect(rejectionOf(result).check).toBe("moduleLinkage");
  });
});

describe("rebuildBundle: structural transforms", () => {
  it("removes pure expression statements inside function bodies", () => {
    const input =
      '(function () { 0; "x"; 1 + 2; log.push("keep"); return 1; })();';

    const result = rebuildBundle(input);
    const output = squeeze(result.code);

    expect(output).not.toContain("1 + 2");
    expect(output).not.toContain('"x"');
    expect(output).toContain('log.push("keep")');
    expect(result.audit.transforms.pureStatementRemoval).toBe(3);
  });

  it("keeps pure statements at Program level (completion value)", () => {
    const input = '1; "x"; (function () { return 2; })();';
    const result = rebuildBundle(input);
    const output = squeeze(result.code);

    expect(output).toMatch(/^1; "x";/);
    expect(result.audit.transforms.pureStatementRemoval).toBe(0);
  });

  it("removes unreferenced local bindings", () => {
    const input =
      "(function (x) { var a = 1; var b = 2; let c = 3; const d = 4; function g() { return a; } return g() + x; })();";

    const result = rebuildBundle(input, {
      transforms: { es6Syntax: false },
    });
    const output = squeeze(result.code);

    expect(output).toContain("var a = 1");
    expect(output).not.toMatch(/\bvar b\b/);
    expect(output).not.toMatch(/\blet c\b/);
    expect(output).not.toMatch(/\bconst d\b/);
    expect(result.audit.transforms.deadBindingRemoval).toBe(3);
  });

  it("refuses to remove a binding that would promote a string to a directive", () => {
    const input =
      'function f() { var unused; "use strict", g(); return this === undefined; } function g() {} result = f();';

    const result = rebuildBundle(input, {
      transforms: { pureStatements: false, es6Syntax: false },
    });
    const output = squeeze(result.code);

    expect(output).toContain('var unused; "use strict"');
    expect(result.audit.transforms.deadBindingRemoval).toBe(0);
    expect(result.audit.refusals.map((entry) => entry.code)).toContain(
      "directive-promotion"
    );
    expect(result.audit.status).toBe("verified");
    expectSameBehavior(input, result.code, "directive-promotion");
  });

  it("refuses to remove a binding whose initializer is effectful", () => {
    const input =
      "(function () { var unused = log.push('init'); return 1; })();";

    const result = rebuildBundle(input, {
      transforms: { es6Syntax: false },
    });
    const output = squeeze(result.code);

    expect(output).toContain("var unused = log.push");
    expect(result.audit.refusals.map((entry) => entry.code)).toContain(
      "effectful-initializer"
    );
  });

  it("refuses to remove top-level bindings", () => {
    const input =
      "var global = 1; function helper() {} (function () { return 1; })();";

    const result = rebuildBundle(input);
    const output = squeeze(result.code);

    expect(output).toContain("var global = 1");
    expect(output).toContain("function helper()");
  });

  it("folds constant dead branches", () => {
    const input =
      'function f() { if (false) { log.push("dead"); } if (true) { return 1; } }';

    const result = rebuildBundle(input);
    const output = squeeze(result.code);

    expect(output).not.toContain("dead");
    expect(output).not.toContain("if (true)");
    expect(output).toContain("return 1");
    expect(result.audit.transforms.deadBranchFold).toBe(2);
  });

  it("keeps dead branches that hoist var or function bindings", () => {
    const cases = [
      "(function () { if (false) { var x = 1; } return typeof x + '#' + x; })();",
      "(function () { if (false) { function f() {} } return typeof f; })();",
    ];

    for (const input of cases) {
      const result = rebuildBundle(input);
      const output = squeeze(result.code);
      expect(output).toContain("if (false)");
      expect(result.audit.transforms.deadBranchFold).toBe(0);
      expect(result.audit.refusals.map((entry) => entry.code)).toContain(
        "hoisted-binding-in-branch"
      );
    }
  });

  it("never removes or reorders top-level effectful statements", () => {
    const input = "var n = 0; n++; n = n + 1; (function () { return n; })();";
    const result = rebuildBundle(input);
    const output = squeeze(result.code);

    const increment = output.indexOf("n++");
    const assignment = output.indexOf("n = 2");
    const returned = output.indexOf("return n");
    expect(increment).toBeGreaterThan(-1);
    expect(assignment).toBeGreaterThan(increment);
    expect(returned).toBeGreaterThan(assignment);
  });
});

describe("rebuildBundle: option safety", () => {
  it("rejects semantics-changing options", () => {
    expect(() => rebuildBundle("1;", { decodeStrings: true })).toThrow(
      /semantics/i
    );
    expect(() => rebuildBundle("1;", { sandbox: true })).toThrow(/sandbox/i);
    expect(() => rebuildBundle("1;", { sandboxOptions: {} })).toThrow(
      /sandbox/i
    );
  });

  it("rejects invalid transform selections", () => {
    // SAFETY: this test intentionally passes an invalid runtime transform value.
    expect(() =>
      rebuildBundle("1;", { transforms: { deadBindings: "yes" as never } })
    ).toThrow(/transforms/i);
  });

  it("keeps output parseable for modules", () => {
    const input =
      "import x from 'm'; export const y = 0x10 * 2; export default function f() { return y; }";

    const result = rebuildBundle(input, { sourceType: "module" });

    expect(() =>
      parse(result.code, { sourceType: "module", plugins: [] })
    ).not.toThrow();
    expect(squeeze(result.code)).toContain('import x from "m"');
    expect(squeeze(result.code)).toContain("export default function f");
    expect(result.audit.contract.moduleLinkage).toBe("pass");

    const again = rebuildBundle(result.code, { sourceType: "module" });
    expect(again.code).toBe(result.code);
    expect(again.audit.status).toBe("verified");
  });
});
