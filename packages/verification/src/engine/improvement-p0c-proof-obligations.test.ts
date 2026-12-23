/* oxlint-disable anti-slop/no-known-value-widening, anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unsafe-type-assertion -- proof obligation tests inject malformed and adversarial metadata fixtures */
import fs from "node:fs";
import path from "node:path";

import {
  PINNED_PROBE_IDS,
  PINNED_PROBE_SET_HASH,
  PROBES,
  PROBE_IDS,
  PROBE_SET_HASH,
  PROOF_OBLIGATIONS,
  runProbes,
  validateProofObligationMapping,
} from "@cj/engine/verify/index.js";
import {
  normalizeProbeCheckSource,
  probeSetHashFor,
} from "@cj/engine/verify/probes/index.js";
import type { Probe } from "@cj/engine/verify/probes/types.js";
import { describe, expect, it } from "vitest";

import { checkEngineProofObligations } from "../vv/validate/engine.js";
import { withSandbox } from "./sandbox-fixture.js";

const EXPECTED_OBLIGATIONS = [
  "PO-1",
  "PO-2",
  "PO-3",
  "PO-4",
  "PO-5",
  "PO-6",
  "PO-7",
  "PO-8",
] as const;

const subjects = () =>
  PROBES.map((probe) => ({ id: probe.id, category: probe.category }));

describe("P0-C proof obligation mapping", () => {
  it("maps every proof obligation to existing probes, tests and lanes", () => {
    expect(PROOF_OBLIGATIONS.map((entry) => entry.id)).toEqual([
      ...EXPECTED_OBLIGATIONS,
    ]);
    expect(new Set(PROBE_IDS).size).toBe(PROBE_IDS.length);
    expect(PROBE_IDS).toEqual([...PINNED_PROBE_IDS]);
    expect(PROBE_SET_HASH).toBe(PINNED_PROBE_SET_HASH);
    expect(validateProofObligationMapping(PROBES)).toEqual([]);

    const mappedIds = new Set(
      PROOF_OBLIGATIONS.flatMap((obligation) =>
        obligation.probes.map((probe) => probe.id)
      )
    );

    for (const probeId of PROBE_IDS) {
      expect(mappedIds.has(probeId), `unmapped built-in probe ${probeId}`).toBe(
        true
      );
    }

    for (const obligation of PROOF_OBLIGATIONS) {
      expect(
        obligation.probes.length,
        `${obligation.id} probes`
      ).toBeGreaterThan(0);
    }

    const root = process.cwd();
    const laneSource = fs.readFileSync(
      path.join(root, "packages/verification/src/vv/validate/engine.ts"),
      "utf-8"
    );

    for (const obligation of PROOF_OBLIGATIONS) {
      expect(
        obligation.probes.length +
          obligation.testFiles.length +
          obligation.lanes.length,
        obligation.id
      ).toBeGreaterThan(0);

      for (const probe of obligation.probes) {
        const actual = PROBES.find((entry) => entry.id === probe.id);

        expect(actual, `${obligation.id}:${probe.id}`).toBeDefined();
        expect(actual?.category, `${obligation.id}:${probe.id}`).toBe(
          probe.category
        );
      }

      for (const file of obligation.testFiles) {
        const full = path.join(root, file);

        expect(fs.existsSync(full), `${obligation.id} test ${file}`).toBe(true);

        const source = fs.readFileSync(full, "utf-8");

        expect(source, `${obligation.id} test ${file}`).toMatch(/\bit\s*\(/);
      }

      for (const lane of obligation.lanes) {
        expect(laneSource, `${obligation.id} lane ${lane}`).toContain(
          JSON.stringify(lane)
        );
      }
    }
  });

  it("hashes distinct probe check logic without token collisions", () => {
    expect(
      normalizeProbeCheckSource("check(value) { return f(1, 2); }")
    ).not.toBe(normalizeProbeCheckSource("check(value) { return f(12); }"));
    expect(
      normalizeProbeCheckSource("check(value) { return (a + b) * c; }")
    ).not.toBe(normalizeProbeCheckSource("check(value) { return a + b * c; }"));
    expect(
      normalizeProbeCheckSource("check(value) { return `a b`; }")
    ).not.toBe(normalizeProbeCheckSource("check(value) { return `ab`; }"));
    expect(
      normalizeProbeCheckSource("function check(v) { return\n true; }")
    ).not.toBe(normalizeProbeCheckSource("function check(v) { return true; }"));
    expect(
      normalizeProbeCheckSource("function check(a, b) { a\n++b; return 0; }")
    ).not.toBe(
      normalizeProbeCheckSource("function check(a, b) { a++; b; return 0; }")
    );
    expect(
      normalizeProbeCheckSource('function check(v) { return v === "\\101"; }')
    ).not.toBe(
      normalizeProbeCheckSource('function check(v) { return v === "101"; }')
    );
    expect(
      normalizeProbeCheckSource("function check(v) {\n  return true;\n}")
    ).toBe(normalizeProbeCheckSource("function check(v) { return true; }"));

    const base = PROBES[0];

    if (!base) {
      throw new Error("expected built-in probes");
    }

    const f = (...args: number[]) => args.length > 0;
    const a = 1;
    const b = 2;
    const c = 3;
    const commaArguments: Probe["check"] = () => f(1, 2);
    const singleArgument: Probe["check"] = () => f(12);
    const groupedPrecedence: Probe["check"] = () => (a + b) * c > 0;
    const flatPrecedence: Probe["check"] = () => a + b * c > 0;
    const templateSpace: Probe["check"] = () => `a b`.length === 3;
    const templateTight: Probe["check"] = () => `ab`.length === 2;
    const hashFor = (check: Probe["check"]) =>
      probeSetHashFor([{ ...base, check }]);
    const hashes = [
      commaArguments,
      singleArgument,
      groupedPrecedence,
      flatPrecedence,
      templateSpace,
      templateTight,
    ].map(hashFor);

    expect(new Set(hashes).size).toBe(hashes.length);
    expect(hashFor(commaArguments)).not.toBe(hashFor(singleArgument));
    expect(hashFor(groupedPrecedence)).not.toBe(hashFor(flatPrecedence));
    expect(hashFor(templateSpace)).not.toBe(hashFor(templateTight));

    const mutatedCheck: Probe["check"] = (value) => value === false;
    const mutated = PROBES.map((probe) =>
      probe.id === "isolation.host-globals"
        ? { ...probe, check: mutatedCheck }
        : probe
    );

    expect(probeSetHashFor(mutated)).not.toBe(PROBE_SET_HASH);
  });

  it("fails closed when probe definitions are stripped or subjects are malformed", () => {
    expect(validateProofObligationMapping(PROBES)).toEqual([]);

    const stripped = PROBES.map((probe) => ({
      id: probe.id,
      category: probe.category,
    }));
    const strippedIssues = validateProofObligationMapping(stripped);

    expect(strippedIssues).toContainEqual(
      expect.objectContaining({
        code: "probe-set-hash-mismatch",
        detail: expect.stringContaining("probe definition incomplete"),
      })
    );

    const malformed = [null, ...stripped];

    // @ts-expect-error - non-object subjects are injected to exercise the runtime boundary.
    expect(() => validateProofObligationMapping(malformed)).not.toThrow();
    // @ts-expect-error - non-object subjects are injected to exercise the runtime boundary.
    expect(validateProofObligationMapping(malformed)).toContainEqual(
      expect.objectContaining({ code: "probe-set-mismatch" })
    );
  });

  it("fails when a required probe is deleted, renamed or recategorized", () => {
    const base = subjects();

    const deleted = validateProofObligationMapping(
      base.filter((entry) => entry.id !== "isolation.bootstrap-traces")
    );

    expect(deleted).toContainEqual(
      expect.objectContaining({
        code: "probe-missing",
        obligationId: "PO-2",
        probeId: "isolation.bootstrap-traces",
      })
    );

    const renamed = validateProofObligationMapping(
      base.map((entry) =>
        entry.id === "isolation.bootstrap-traces"
          ? { ...entry, id: "isolation.bootstrap-renamed" }
          : entry
      )
    );

    expect(renamed).toContainEqual(
      expect.objectContaining({
        code: "probe-missing",
        obligationId: "PO-2",
        probeId: "isolation.bootstrap-traces",
      })
    );

    const recategorized = validateProofObligationMapping(
      base.map((entry) =>
        entry.id === "isolation.bootstrap-traces"
          ? { ...entry, category: "dom" }
          : entry
      )
    );

    expect(recategorized).toContainEqual(
      expect.objectContaining({
        code: "probe-category-mismatch",
        obligationId: "PO-2",
        probeId: "isolation.bootstrap-traces",
      })
    );

    const prefixChanged = validateProofObligationMapping(
      base.map((entry) =>
        entry.id === "identity.intl" ? { ...entry, category: "dom" } : entry
      )
    );

    expect(prefixChanged).toContainEqual(
      expect.objectContaining({
        code: "prefix-category-mismatch",
        obligationId: "PO-6",
        probeId: "identity.intl",
      })
    );

    const duplicated = validateProofObligationMapping([
      ...base,
      { id: "isolation.host-globals", category: "isolation" },
    ]);

    expect(duplicated).toContainEqual(
      expect.objectContaining({ code: "probe-duplicate" })
    );

    const unmapped = validateProofObligationMapping([
      ...base,
      { id: "isolation.extra-probe", category: "isolation" },
    ]);

    expect(unmapped).toContainEqual(
      expect.objectContaining({
        code: "probe-unmapped",
        probeId: "isolation.extra-probe",
      })
    );
    expect(unmapped).toContainEqual(
      expect.objectContaining({ code: "probe-set-mismatch" })
    );
  });

  it("refuses proxy, getter and malformed probe metadata without invoking accessors", () => {
    const base = subjects();
    let getterTouched = false;
    const getterSubject: { id: string; category?: string } = {
      id: "isolation.host-globals",
    };
    Object.defineProperty(getterSubject, "category", {
      enumerable: true,
      configurable: true,
      get() {
        getterTouched = true;
        throw new Error("category getter must not run");
      },
    });
    // SAFETY: deliberately adversarial subject fixture matching the public
    // subject shape only for compile-time inference; runtime validation must
    // reject it without invoking the accessor.
    const withGetter = base.map((entry) =>
      entry.id === "isolation.host-globals"
        ? (getterSubject as {
            readonly id: string;
            readonly category: string;
          })
        : entry
    );

    expect(() => validateProofObligationMapping(withGetter)).not.toThrow();
    expect(getterTouched).toBe(false);
    expect(validateProofObligationMapping(withGetter)).toContainEqual(
      expect.objectContaining({ code: "probe-set-mismatch" })
    );

    let proxyTouched = false;
    const proxySubject = new Proxy(
      { id: "isolation.host-globals", category: "isolation" },
      {
        get() {
          proxyTouched = true;
          throw new Error("subject get trap must not run");
        },
        getOwnPropertyDescriptor() {
          proxyTouched = true;
          throw new Error("descriptor trap must not run");
        },
      }
    );
    // SAFETY: hostile Proxy fixture exercises runtime subject refusal.
    const withProxy = base.map((entry) =>
      entry.id === "isolation.host-globals"
        ? (proxySubject as unknown as {
            readonly id: string;
            readonly category: string;
          })
        : entry
    );

    expect(() => validateProofObligationMapping(withProxy)).not.toThrow();
    expect(proxyTouched).toBe(false);
    expect(validateProofObligationMapping(withProxy)).toContainEqual(
      expect.objectContaining({ code: "probe-set-mismatch" })
    );

    const baseProbe = PROBES[0];
    if (!baseProbe) {
      throw new Error("expected built-in probe");
    }
    let definitionTouched = false;
    const getterDefinition: {
      id: string;
      category: string;
      check: Probe["check"];
      description?: string;
    } = {
      id: baseProbe.id,
      category: baseProbe.category,
      check: baseProbe.check,
    };
    Object.defineProperty(getterDefinition, "description", {
      enumerable: true,
      configurable: true,
      get() {
        definitionTouched = true;
        throw new Error("description getter must not run");
      },
    });
    // SAFETY: probe definition fixture injects an accessor to prove hash
    // validation refuses it without invoking the getter.
    const withDefinitionGetter = PROBES.map((probe) =>
      probe.id === baseProbe.id ? (getterDefinition as unknown as Probe) : probe
    ) as unknown as Probe[];

    expect(() =>
      validateProofObligationMapping(withDefinitionGetter)
    ).not.toThrow();
    expect(definitionTouched).toBe(false);
    expect(validateProofObligationMapping(withDefinitionGetter)).toContainEqual(
      expect.objectContaining({
        code: "probe-set-hash-mismatch",
        detail: expect.stringContaining("probe definition incomplete"),
      })
    );
  });

  it("fails when a required probe is not executed or reports the wrong category", () => {
    const missingExecution = validateProofObligationMapping(
      PROBES,
      PROBES.filter((probe) => probe.id !== "isolation.host-globals").map(
        (probe) => ({ id: probe.id, category: probe.category })
      )
    );

    expect(missingExecution).toContainEqual(
      expect.objectContaining({
        code: "probe-not-executed",
        obligationId: "PO-1",
        probeId: "isolation.host-globals",
      })
    );

    const wrongResultCategory = validateProofObligationMapping(
      PROBES,
      PROBES.map((probe) => ({
        id: probe.id,
        category: probe.id === "native.tostring" ? "dom" : probe.category,
      }))
    );

    expect(wrongResultCategory).toContainEqual(
      expect.objectContaining({
        code: "result-category-mismatch",
        obligationId: "PO-6",
        probeId: "native.tostring",
      })
    );

    const duplicateResult = validateProofObligationMapping(PROBES, [
      ...PROBES.map((probe) => ({ id: probe.id, category: probe.category })),
      { id: "isolation.host-globals", category: "isolation" },
    ]);

    expect(duplicateResult).toContainEqual(
      expect.objectContaining({
        code: "result-duplicate",
        probeId: "isolation.host-globals",
      })
    );

    const unexpectedResult = validateProofObligationMapping(PROBES, [
      ...PROBES.map((probe) => ({ id: probe.id, category: probe.category })),
      { id: "isolation.extra-probe", category: "isolation" },
    ]);

    expect(unexpectedResult).toContainEqual(
      expect.objectContaining({
        code: "result-unexpected",
        probeId: "isolation.extra-probe",
      })
    );
  });

  it("includes mapping evidence in probe reports and fails closed on drift", async () => {
    await withSandbox({ runtime: "quickjs" }, (sandbox) => {
      const report = runProbes(sandbox);

      expect(report.proofObligations).toMatchObject({
        status: "pass",
        issues: [],
      });
      expect(report.proofObligations?.obligations).toHaveLength(8);
      expect(report.total).toBe(PINNED_PROBE_IDS.length);
      expect(report.probeSetHash).toBe(PINNED_PROBE_SET_HASH);
    });

    await withSandbox({ runtime: "quickjs" }, (sandbox) => {
      const filtered = runProbes(sandbox, {
        filter: (probe) => probe.id === "dom.ready-state",
      });

      expect(filtered.status).toBe("pass");
      expect(filtered.proofObligations).toBeNull();

      const custom = runProbes(sandbox, {
        probes: PROBES.slice(0, 1),
      });

      expect(custom.proofObligations).toBeNull();
    });

    const probe = PROBES.find(
      (entry) => entry.id === "isolation.bootstrap-traces"
    );

    if (!probe) {
      throw new Error("expected isolation.bootstrap-traces probe");
    }

    const original = probe.category;
    // SAFETY: probe objects are plain definitions; the test mutates one
    // category only to prove runProbes fails closed and restores it below.
    (probe as { category: string }).category = "dom";

    try {
      await withSandbox({ runtime: "quickjs" }, (sandbox) => {
        const report = runProbes(sandbox);

        expect(report.status).toBe("fail");
        expect(report.proofObligations?.status).toBe("fail");
        expect(report.proofObligations?.issues).toContainEqual(
          expect.objectContaining({
            code: "probe-category-mismatch",
            obligationId: "PO-2",
            probeId: "isolation.bootstrap-traces",
          })
        );
        expect(report.proofObligations?.issues).toContainEqual(
          expect.objectContaining({
            code: "probe-set-hash-mismatch",
          })
        );
        expect(
          report.results.some((entry) =>
            entry.id.startsWith("proof-obligation.")
          )
        ).toBe(true);
      });
    } finally {
      // SAFETY: restores the same mutable probe category changed above.
      (probe as { category: string }).category = original;
    }

    expect(validateProofObligationMapping(PROBES)).toEqual([]);
  });

  it("engine lane helper fails closed on missing or mismatched proof evidence", async () => {
    await withSandbox({ runtime: "quickjs" }, (sandbox) => {
      const report = runProbes(sandbox);
      const acceptedFindings: Parameters<
        typeof checkEngineProofObligations
      >[2] = [];
      const acceptedChecks: Parameters<typeof checkEngineProofObligations>[3] =
        [];

      expect(
        checkEngineProofObligations(
          "quickjs",
          report,
          acceptedFindings,
          acceptedChecks
        )
      ).toBe(true);
      expect(acceptedFindings).toEqual([]);
      expect(acceptedChecks).toContainEqual(
        expect.objectContaining({
          id: "engine/quickjs/proof-obligations",
          status: "pass",
        })
      );

      const cases = [
        {
          label: "missing proof obligations",
          report: { ...report, proofObligations: null },
        },
        {
          label: "failing status",
          report: {
            ...report,
            proofObligations: report.proofObligations
              ? { ...report.proofObligations, status: "fail" as const }
              : null,
          },
        },
        {
          label: "issues present",
          report: {
            ...report,
            proofObligations: report.proofObligations
              ? {
                  ...report.proofObligations,
                  issues: [
                    {
                      code: "probe-missing" as const,
                      obligationId: "PO-2" as const,
                      probeId: "isolation.bootstrap-traces",
                      detail: "missing",
                    },
                  ],
                }
              : null,
          },
        },
        {
          label: "probe set hash drift",
          report: { ...report, probeSetHash: "0".repeat(64) },
        },
        {
          label: "probe count drift",
          report: { ...report, total: report.total - 1 },
        },
      ];

      for (const { label, report: rejected } of cases) {
        const findings: Parameters<typeof checkEngineProofObligations>[2] = [];
        const checks: Parameters<typeof checkEngineProofObligations>[3] = [];

        expect(
          checkEngineProofObligations("quickjs", rejected, findings, checks),
          label
        ).toBe(false);
        expect(findings, label).toContainEqual(
          expect.objectContaining({
            severity: "error",
            code: "engine-proof-obligation-failed",
          })
        );
        expect(checks, label).toContainEqual(
          expect.objectContaining({
            id: "engine/quickjs/proof-obligations",
            status: "fail",
          })
        );
      }
    });
  });
});
