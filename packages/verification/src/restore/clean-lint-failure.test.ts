import type { CleanLintResult } from "@cj/restore/output-lint.js";
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ mode: "fail" }));

const PROFILE = "-D correctness --deny-warnings -f json";
const CONFIG_HASH = "a".repeat(64);

type LintOverrides = Omit<Partial<CleanLintResult>, "configHash"> & {
  configHash?: string | null;
};

type OutputLintResult = ReturnType<
  typeof import("@cj/restore/output-lint.js").lintCleanOutput
>;

function baseLint(overrides: LintOverrides = {}) {
  // SAFETY: the unavailable fixture intentionally sets `configHash: null`
  // (the runtime result does so even though the declaration types it as a
  // string); only `status`, `version` and the diagnostic lists are asserted.
  return {
    status: "pass",
    tool: "oxlint",
    version: "1.95.0",
    profile: PROFILE,
    configHash: CONFIG_HASH,
    diagnostics: [],
    inputDiagnostics: [],
    inherited: [],
    allowedResidue: [],
    introduced: [],
    residueLimit: null,
    residueOverLimit: [],
    inputReportMissing: false,
    error: null,
    ...overrides,
  } as OutputLintResult;
}

vi.mock(import("@cj/restore/output-lint.js"), async (importOriginal) => {
  const actual = await importOriginal();

  return {
    ...actual,
    lintCleanOutput: () => {
      if (state.mode === "throw") {
        throw new Error("lint crashed");
      }

      if (state.mode === "fail") {
        const diagnostic = {
          code: "eslint(no-func-assign)",
          severity: "error",
          message: "f is assigned a value but never declared",
        };

        return baseLint({
          status: "fail",
          diagnostics: [diagnostic],
          introduced: [diagnostic],
        });
      }

      if (state.mode === "residue-limit") {
        const diagnostic = {
          code: "eslint(no-unused-vars)",
          severity: "error",
          message: "Variable 'unused' is declared but never used.",
        };

        return baseLint({
          status: "fail",
          diagnostics: [diagnostic, diagnostic],
          allowedResidue: [diagnostic],
          introduced: [diagnostic],
          residueLimit: 1,
          residueOverLimit: [diagnostic],
        });
      }

      if (state.mode === "unavailable") {
        return baseLint({
          status: "unavailable",
          version: null,
          configHash: null,
          error: {
            code: "oxlint-not-found",
            message: "oxlint is not installed",
          },
        });
      }

      return baseLint();
    },
  };
});

import { cleanBundle } from "@cj/restore/clean.js";

const INPUT = "(function () { var unused; return 7; })();";

describe.each([false, true])(
  "cleanBundle output lint (sandbox=%s)",
  (sandbox) => {
    const options = { sandbox, strict: false, verify: false, replays: 1 };

    it("reverts to the input when the output introduces a lint diagnostic", async () => {
      state.mode = "fail";

      const result = await cleanBundle(INPUT, options);

      expect(result.audit.status).toBe("reverted");
      expect(result.code).toBe(INPUT);
      expect(result.changed).toBe(false);
      expect(result.audit.rejection).toMatchObject({
        code: "output-lint",
        check: "lint",
      });
      expect(result.audit.clean.lint).toMatchObject({
        status: "fail",
        introduced: [{ rule: "eslint(no-func-assign)" }],
      });
      expect(result.audit.guarantees).toEqual([]);
    });

    it("reverts when the lint gate throws instead of crashing clean", async () => {
      state.mode = "throw";

      const result = await cleanBundle(INPUT, options);

      expect(result.audit.status).toBe("reverted");
      expect(result.code).toBe(INPUT);
      expect(result.changed).toBe(false);
      expect(result.audit.rejection).toMatchObject({
        code: "output-lint-unavailable",
        check: "lint",
        message: "lint crashed",
      });
      expect(result.audit.guarantees).toEqual([]);
    });

    it("reverts when oxlint is unavailable instead of claiming verified", async () => {
      state.mode = "unavailable";

      const result = await cleanBundle(INPUT, options);

      expect(result.audit.status).toBe("reverted");
      expect(result.code).toBe(INPUT);
      expect(result.audit.rejection).toMatchObject({
        code: "output-lint-unavailable",
        check: "lint",
      });
      expect(result.audit.clean.lint?.status).toBe("unavailable");
    });

    it("reverts when no-unused-vars residue exceeds an explicit limit", async () => {
      state.mode = "residue-limit";

      const result = await cleanBundle(INPUT, options);

      expect(result.audit.status).toBe("reverted");
      expect(result.audit.rejection).toMatchObject({
        code: "output-lint",
        check: "lint",
      });
      expect(result.audit.clean.lint).toMatchObject({
        status: "fail",
        residueLimit: 1,
        residueOverLimit: 1,
        allowedResidue: 1,
        introduced: [{ rule: "eslint(no-unused-vars)" }],
      });
    });

    it("binds profile, version and configHash when lint passes", async () => {
      state.mode = "pass";

      const result = await cleanBundle(INPUT, options);

      expect(result.audit.status).toBe("verified");
      expect(result.audit.clean).toMatchObject({
        strict: true,
        verification: "required",
        replays: 2,
        overrides: [
          { option: "strict", requested: false, applied: true },
          { option: "verify", requested: false, applied: true },
          { option: "replays", requested: 1, applied: 2 },
        ],
      });
      expect(result.audit.clean.lint).toMatchObject({
        status: "pass",
        tool: "oxlint",
        version: "1.95.0",
        profile: PROFILE,
        configHash: CONFIG_HASH,
        residueLimit: null,
        inputReportMissing: false,
      });
    });
  }
);
