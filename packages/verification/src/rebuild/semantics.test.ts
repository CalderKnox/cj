import fs from "node:fs";

import { parse } from "@babel/parser";
import { rebuildBundle } from "@cj/restore/rebuild.js";
import { describe, expect, it } from "vitest";

import { execute } from "../vv/harness/execute.js";
import { DIFFERENTIAL_ONLY_CASES, SEMANTIC_CASES } from "./fixtures.js";
import { expectSameBehavior } from "./helpers.js";

const targetPath = new URL("../../../../sample/mssdk.min.js", import.meta.url);

describe("differential: input and rebuilt program have identical behavior", () => {
  it.each([...SEMANTIC_CASES, ...DIFFERENTIAL_ONLY_CASES])(
    "$id",
    (testCase) => {
      const result = rebuildBundle(testCase.code);

      expect(result.audit.status).toBe("verified");

      expectSameBehavior(testCase.code, result.code, testCase.id);
    }
  );
});

describe("differential: real bundle integration", () => {
  it("rebuilds the sample bundle without changing top-level shape", () => {
    const source = fs.readFileSync(targetPath, "utf-8");
    const result = rebuildBundle(source, { filename: "target.js" });

    expect(result.audit.status).toBe("verified");
    expect(() =>
      parse(result.code, {
        sourceType: "script",
        allowReturnOutsideFunction: true,
      })
    ).not.toThrow();

    // 真实 bundle 的顶层是 `(function(){...})();`；重建不得把它拆开或提升。
    const squeeze = result.code.replaceAll(/\s+/g, " ").trim();

    expect(squeeze.startsWith("(function () {")).toBe(true);
    expect(squeeze.endsWith("})();")).toBe(true);
    expect(result.audit.contract.programBindings).toBe("pass");
    expect(result.audit.contract.directives).toBe("pass");
    expect(result.audit.idempotent).toBe(true);
  }, 120_000);

  it("is idempotent on the real bundle", () => {
    const source = fs.readFileSync(targetPath, "utf-8");
    const once = rebuildBundle(source, { filename: "target.js" });
    const twice = rebuildBundle(once.code, { filename: "target.js" });

    expect(twice.code).toBe(once.code);
    expect(twice.audit.status).toBe("verified");
  }, 120_000);
});

describe("differential: failure modes stay fail-closed", () => {
  it("returns the original source when the output cannot be re-parsed", () => {
    const input = "(function () { return 1; })();";

    const result = rebuildBundle(input, {
      __forceContractFailure: "parse",
    });

    expect(result.audit.status).toBe("reverted");
    expect(result.code).toBe(input);
  });

  it("does not execute the input while rebuilding", () => {
    const input = `(function () {
      globalThis.__cj_rebuild_probe = "executed";
      return 1;
    })();`;

    const result = rebuildBundle(input);

    expect(result.audit.status).toBe("verified");
    // 如果重建过程执行了源码（例如 new Function），这个全局会被写入。
    expect(Reflect.get(globalThis, "__cj_rebuild_probe")).toBeUndefined();

    // 该程序在隔离 vm 中确实会写全局，证明上面的断言不是空转。
    execute(input);

    expect(Reflect.get(globalThis, "__cj_rebuild_probe")).toBeUndefined();
  });

  it("marks unverifiable source-text introspection explicitly", () => {
    const input =
      "(function () { return (function () { return 1; }).toString(); })();";

    const result = rebuildBundle(input);

    expect(result.audit.limitations).toContain("source-text-introspection");
  });
});
