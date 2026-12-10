import { parse } from "@babel/parser";
import {
  buildContract,
  checkContract,
  checkInternalBindings,
} from "@cj/restore/model/contract.js";
import type {
  ContractCheck,
  ContractFailure,
  InternalBindingCheck,
  InternalBindings,
} from "@cj/restore/model/contract.js";
import { describe, expect, it } from "vitest";

type SourceType = "script" | "module";

function ast(code: string, sourceType: SourceType = "script") {
  return parse(code, {
    sourceType,
    allowReturnOutsideFunction: true,
  });
}

function script(code: string) {
  return ast(code, "script");
}

function moduleAst(code: string) {
  return ast(code, "module");
}

/** 以扩展方式构建输入契约，再用同一 plan 校验输出。 */
function check(
  inputCode: string,
  outputCode: string,
  plan: InternalBindings,
  sourceType: SourceType = "script"
) {
  return checkContract(
    buildContract(ast(inputCode, sourceType), { internalBindings: plan }),
    ast(outputCode, sourceType),
    null,
    { internalBindings: plan }
  );
}

function failureOf(result: ContractCheck | InternalBindingCheck) {
  if (result.failure === null) {
    throw new Error("expected a contract failure");
  }

  return result.failure;
}

function expectRefusal(
  result: ContractCheck | InternalBindingCheck,
  reason: string
) {
  expect(result.ok).toBe(false);

  const failure: ContractFailure = failureOf(result);

  expect(failure.check).toBe("internalBindings");
  expect(failure.code).toBe("contract-violation");
  expect(failure.reason).toBe(reason);
}

type InvalidPlanFixture =
  | { readonly bogus: readonly never[] }
  | { readonly added: readonly number[] }
  | "helper";

/**
 * 故意传入运行时非法的 plan 形状；`buildContract()` 在边界处做 schema 校验。
 */
function invalidPlan(plan: InvalidPlanFixture) {
  // SAFETY: this adversarial fixture deliberately violates InternalBindings so
  // the runtime plan validator is exercised.
  return plan as InternalBindings;
}

describe("contract: default behavior regression", () => {
  it("buildContract keeps the legacy three-field shape", () => {
    const contract = buildContract(script("var x = 1; function f() {}"));

    expect(Object.keys(contract)).toEqual([
      "directives",
      "moduleLinkage",
      "programBindings",
    ]);
    expect(contract).toEqual({
      directives: [],
      moduleLinkage: [],
      programBindings: ["f", "x"],
    });
  });

  it("checkContract accepts identical contracts", () => {
    const input = buildContract(script('"use strict"; var x = 1;'));

    expect(checkContract(input, script('"use strict"; var x = 1;'))).toEqual({
      ok: true,
      checks: {
        parse: "pass",
        directives: "pass",
        moduleLinkage: "pass",
        programBindings: "pass",
      },
      failure: null,
    });
  });

  it("checkContract still rejects a new top-level let/const by name", () => {
    // 默认契约只比较名字集合，不区分声明种类；新路径必须显式启用。
    const result = checkContract(
      buildContract(script("var x = 1;")),
      script("var x = 1; let y = 2;")
    );

    expect(result).toEqual({
      ok: false,
      checks: {
        parse: "pass",
        directives: "pass",
        moduleLinkage: "pass",
        programBindings: "fail",
      },
      failure: {
        check: "programBindings",
        code: "contract-violation",
        message: "重建改变了 programBindings 契约",
      },
    });
  });

  it("checkContract still rejects a removed top-level binding by name", () => {
    const result = checkContract(
      buildContract(script("var x = 1; function f() {}")),
      script("var x = 1;")
    );

    expect(result.ok).toBe(false);
    expect(failureOf(result).check).toBe("programBindings");
  });

  it("keeps forced-failure semantics byte-identical", () => {
    const result = checkContract(
      buildContract(script("var x = 1;")),
      script("var x = 1;"),
      "moduleLinkage"
    );

    expect(result).toEqual({
      ok: false,
      checks: {
        parse: "pass",
        directives: "pass",
        moduleLinkage: "fail",
        programBindings: "pass",
      },
      failure: {
        check: "moduleLinkage",
        code: "contract-violation",
        message: "forced failure for fault-injection test",
      },
    });
  });

  it("keeps parse failure semantics", () => {
    const result = checkContract(buildContract(script("var x = 1;")), null);

    expect(result.ok).toBe(false);
    expect(result.checks.parse).toBe("fail");
    expect(failureOf(result).message).toBe("重建结果无法解析");
  });

  it("does not attach internal-binding metadata without the option", () => {
    expect(buildContract(script("let x = 1;"))).not.toHaveProperty(
      "internalBindingFacts"
    );
  });
});

describe("contract: accept internal bindings", () => {
  it("accepts an added top-level let", () => {
    const result = check("var x = 1;", "var x = 1; let helper = 2;", [
      "helper",
    ]);

    expect(result.ok).toBe(true);
    expect(result.checks.internalBindings).toBe("pass");
  });

  it("accepts an added top-level const", () => {
    const result = check("var x = 1;", "var x = 1; const helper = 2;", [
      "helper",
    ]);

    expect(result.ok).toBe(true);
  });

  it("accepts an added internal binding alongside unchanged public bindings", () => {
    const result = check(
      "var x = 1; function visible() {}",
      "var x = 1; function visible() {} let helper = 2;",
      ["helper"]
    );

    expect(result.ok).toBe(true);
  });

  it("accepts a removed top-level let when removal is declared", () => {
    const result = check("var x = 1; let helper = 2;", "var x = 1;", {
      removed: ["helper"],
    });

    expect(result.ok).toBe(true);
  });

  it("accepts a removed top-level const when removal is declared", () => {
    const result = check("var x = 1; const helper = 2;", "var x = 1;", {
      removed: ["helper"],
    });

    expect(result.ok).toBe(true);
  });

  it("accepts removal when a global assignment does not reference it", () => {
    const result = check(
      "let helper = 1; globalThis.answer = 42;",
      "globalThis.answer = 42;",
      { removed: ["helper"] }
    );

    expect(result.ok).toBe(true);
  });

  it("leaves bindings inside a retained wrapper untouched", () => {
    const code = "(function () { var helper = 1; return helper; })();";

    const result = check(code, code, ["helper"]);

    expect(result.ok).toBe(true);
    expect(buildContract(script(code)).programBindings).toEqual([]);
  });

  it("ignores a declared name absent from both sides", () => {
    const result = check("var x = 1;", "var x = 1;", ["notPresent"]);

    expect(result.ok).toBe(true);
  });

  it("keeps module linkage unchanged while removing an internal binding", () => {
    const result = check(
      'import a from "a"; let helper = 1;',
      'import a from "a";',
      { removed: ["helper"] },
      "module"
    );

    expect(result.ok).toBe(true);
  });

  it("keeps directives unchanged while adding an internal binding", () => {
    const result = check(
      '"use strict"; var x = 1;',
      '"use strict"; var x = 1; let helper = 2;',
      ["helper"]
    );

    expect(result.ok).toBe(true);
  });

  it("allows same-kind var/var and let/let names that did not change", () => {
    expect(check("var helper = 1;", "var helper = 2;", ["helper"]).ok).toBe(
      true
    );
    expect(check("let helper = 1;", "let helper = 2;", ["helper"]).ok).toBe(
      true
    );
  });

  it("auto-enables the plan recorded on an extended input contract", () => {
    const input = buildContract(script("var x = 1; let helper = 2;"), {
      internalBindings: { removed: ["helper"] },
    });

    const result = checkContract(input, script("var x = 1;"));

    expect(result.ok).toBe(true);
    expect(result.checks.internalBindings).toBe("pass");
  });

  it("standalone checkInternalBindings accepts a safe addition", () => {
    const result = checkInternalBindings(
      buildContract(script("var x = 1;")),
      script("var x = 1; let helper = 2;"),
      { internalBindings: ["helper"] }
    );

    expect(result).toEqual({
      ok: true,
      checks: { internalBindings: "pass" },
      failure: null,
    });
  });

  it("standalone checkInternalBindings is a no-op without a plan", () => {
    const result = checkInternalBindings(
      buildContract(script("var x = 1;")),
      script("var x = 1; let helper = 2;")
    );

    expect(result.ok).toBe(true);
  });
});

describe("contract: refuse unsafe internal bindings", () => {
  it("refuses an added top-level var (global own enumerable property)", () => {
    const result = check("var x = 1;", "var x = 1; var helper = 2;", [
      "helper",
    ]);

    expectRefusal(result, "internal-binding-global-property");
  });

  it("refuses an added top-level function", () => {
    const result = check("var x = 1;", "var x = 1; function helper() {}", [
      "helper",
    ]);

    expectRefusal(result, "internal-binding-global-property");
  });

  it("refuses an added top-level class (only let/const are allowed)", () => {
    const result = check("var x = 1;", "var x = 1; class Helper {}", [
      "Helper",
    ]);

    expectRefusal(result, "internal-binding-global-property");
  });

  it("refuses a removed top-level var", () => {
    const result = check("var x = 1; var helper = 2;", "var x = 1;", {
      removed: ["helper"],
    });

    expectRefusal(result, "internal-binding-global-property");
  });

  it("refuses a removed top-level function", () => {
    const result = check("var x = 1; function helper() {}", "var x = 1;", {
      removed: ["helper"],
    });

    expectRefusal(result, "internal-binding-global-property");
  });

  it("refuses var -> let on the same name", () => {
    const result = check("var helper = 1;", "let helper = 1;", ["helper"]);

    expectRefusal(result, "internal-binding-global-property");
  });

  it("refuses let -> var on the same name", () => {
    const result = check("let helper = 1;", "var helper = 1;", ["helper"]);

    expectRefusal(result, "internal-binding-global-property");
  });

  it("refuses an undeclared addition", () => {
    const result = checkContract(
      buildContract(script("var x = 1;")),
      script("var x = 1; let helper = 2;")
    );

    expect(result.ok).toBe(false);
    expect(failureOf(result).check).toBe("programBindings");
  });

  it("refuses an undeclared removal", () => {
    const plan = { removed: ["other"] };
    const result = checkContract(
      buildContract(script("var x = 1; let helper = 2;"), {
        internalBindings: plan,
      }),
      script("var x = 1;"),
      null,
      { internalBindings: plan }
    );

    expectRefusal(result, "internal-binding-undeclared-removal");
  });

  it("keeps default name-set comparison when the plan is empty", () => {
    const result = checkContract(
      buildContract(script("var x = 1; let helper = 2;")),
      script("var x = 1;"),
      null,
      { internalBindings: [] }
    );

    expect(result.ok).toBe(false);
    expect(failureOf(result).check).toBe("programBindings");
  });

  it("refuses a removal that was not declared as removed", () => {
    const result = check("var x = 1; let helper = 2;", "var x = 1;", {
      added: ["helper"],
    });

    expectRefusal(result, "internal-binding-removal-not-declared");
  });

  it("refuses an addition that was not declared as added", () => {
    const result = check("var x = 1;", "var x = 1; let helper = 2;", {
      removed: ["helper"],
    });

    expectRefusal(result, "internal-binding-addition-not-declared");
  });

  it("refuses removing a CJS-exported internal binding", () => {
    const result = check(
      "let helper = 1; module.exports = { helper };",
      "module.exports = {};",
      { removed: ["helper"] }
    );

    expectRefusal(result, "internal-binding-exported");
  });

  it("refuses removing a binding read by direct eval", () => {
    const result = check('let helper = 1; eval("helper");', 'eval("helper");', {
      removed: ["helper"],
    });

    expectRefusal(result, "internal-binding-dynamic-read");
  });

  it("refuses removing a binding when with-scope exists", () => {
    const result = check("let helper = 1; with ({}) {}", "with ({}) {}", {
      removed: ["helper"],
    });

    expectRefusal(result, "internal-binding-dynamic-read");
  });

  it("refuses removing a binding read through a dynamic global property", () => {
    const result = check(
      "let helper = 1; globalThis[key];",
      "globalThis[key];",
      { removed: ["helper"] }
    );

    expectRefusal(result, "internal-binding-dynamic-read");
  });

  it("refuses removing a binding observed as a global property", () => {
    const result = check(
      "let helper = 1; globalThis.helper;",
      "globalThis.helper;",
      { removed: ["helper"] }
    );

    expectRefusal(result, "internal-binding-host-observed");
  });

  it("refuses removing a binding exposed through a global closure", () => {
    const result = check(
      "let helper = 1; globalThis.expose = () => helper;",
      "globalThis.expose = () => 1;",
      { removed: ["helper"] }
    );

    expectRefusal(result, "internal-binding-host-observed");
  });

  it("refuses adding a binding exposed through a global closure", () => {
    const result = check(
      "var x = 1;",
      "var x = 1; let helper = 2; globalThis.expose = () => helper;",
      ["helper"]
    );

    expectRefusal(result, "internal-binding-host-observed");
  });

  it("refuses removing a binding observed through window / top-level this", () => {
    expect(
      failureOf(
        check("let helper = 1; window.helper;", "window.helper;", {
          removed: ["helper"],
        })
      ).reason
    ).toBe("internal-binding-host-observed");

    expect(
      failureOf(
        check("let helper = 1; this.helper;", "this.helper;", {
          removed: ["helper"],
        })
      ).reason
    ).toBe("internal-binding-host-observed");
  });

  it("refuses removal while output still has an unbound reference", () => {
    const result = check("let helper = 1;", "helper;", {
      removed: ["helper"],
    });

    expectRefusal(result, "internal-binding-removed-still-referenced");
  });

  it("refuses a moduleLinkage change in extended mode", () => {
    const result = check(
      'import a from "a"; let helper = 1;',
      'import b from "b";',
      { removed: ["helper"] },
      "module"
    );

    expect(result.ok).toBe(false);
    expect(failureOf(result).check).toBe("moduleLinkage");
  });

  it("refuses a directives change in extended mode", () => {
    const result = check('"use strict"; var x = 1;', "var x = 1;", [
      "missingHelper",
    ]);

    expect(result.ok).toBe(false);
    expect(failureOf(result).check).toBe("directives");
  });

  it("refuses a removal when input metadata is missing", () => {
    const result = checkContract(
      buildContract(script("let helper = 1;")),
      script(""),
      null,
      { internalBindings: { removed: ["helper"] } }
    );

    expectRefusal(result, "internal-binding-metadata-missing");
  });

  it("reports parse failure in extended mode", () => {
    const result = checkContract(
      buildContract(script("var x = 1;"), { internalBindings: ["helper"] }),
      null,
      null,
      { internalBindings: ["helper"] }
    );

    expect(result.ok).toBe(false);
    expect(result.checks.parse).toBe("fail");
    expect(failureOf(result).check).toBe("parse");
  });

  it("standalone checkInternalBindings refuses an unsafe addition", () => {
    const result = checkInternalBindings(
      buildContract(script("var x = 1;")),
      script("var x = 1; var helper = 2;"),
      { internalBindings: ["helper"] }
    );

    expect(result.ok).toBe(false);
    expect(failureOf(result).reason).toBe("internal-binding-global-property");
  });

  it("standalone checkInternalBindings refuses an exported removal", () => {
    const input = buildContract(
      script("let helper = 1; module.exports = { helper };"),
      {
        internalBindings: { removed: ["helper"] },
      }
    );

    const result = checkInternalBindings(
      input,
      script("module.exports = {};"),
      {
        internalBindings: { removed: ["helper"] },
      }
    );

    expect(result.ok).toBe(false);
    expect(failureOf(result).reason).toBe("internal-binding-exported");
  });

  it("standalone checkInternalBindings refuses a missing output AST", () => {
    const result = checkInternalBindings(
      buildContract(script("var x = 1;")),
      null,
      {
        internalBindings: ["helper"],
      }
    );

    expect(result.ok).toBe(false);
    expect(failureOf(result).reason).toBe("parse");
  });
});

describe("contract: plan validation", () => {
  it("records kinds, safety and permissions in the extended contract", () => {
    const contract = buildContract(
      moduleAst("let helper = 1; export { helper };"),
      { internalBindings: { removed: ["helper"] } }
    );

    expect(contract.internalBindingFacts).toEqual({
      sourceType: "module",
      kinds: { helper: ["let"] },
      safety: {
        helper: { exported: true, dynamicRead: false, hostObserved: false },
      },
      permissions: { helper: { added: false, removed: true } },
    });
  });

  it("rejects unknown plan keys", () => {
    expect(() =>
      buildContract(script("var x = 1;"), {
        internalBindings: invalidPlan({ bogus: [] }),
      })
    ).toThrow(TypeError);
  });

  it("rejects non-string names", () => {
    expect(() =>
      buildContract(script("var x = 1;"), {
        internalBindings: invalidPlan({ added: [1] }),
      })
    ).toThrow(TypeError);
  });

  it("rejects non-array plan value", () => {
    expect(() =>
      buildContract(script("var x = 1;"), {
        internalBindings: invalidPlan("helper"),
      })
    ).toThrow(TypeError);
  });

  it("keeps extended success checks distinct from the legacy checks", () => {
    const result = check("var x = 1;", "var x = 1; let helper = 2;", [
      "helper",
    ]);

    expect(result.checks).toEqual({
      parse: "pass",
      directives: "pass",
      moduleLinkage: "pass",
      programBindings: "pass",
      internalBindings: "pass",
    });
  });

  it("marks both programBindings and internalBindings on a policy refusal", () => {
    const result = check("var x = 1;", "var x = 1; var helper = 2;", [
      "helper",
    ]);

    expect(result.checks.programBindings).toBe("fail");
    expect(result.checks.internalBindings).toBe("fail");
  });
});
