import { parse } from "@babel/parser";
import traverse from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import { CALL_REASON_CODES, resolveCall } from "@cj/analysis/call-resolve.js";
import { calleeIdentityOf } from "@cj/analysis/call-shape.js";
import { buildProgramCFG } from "@cj/analysis/cfg.js";
import { proposeDeductions } from "@cj/analysis/constraint-helpers.js";
import type { BoundStrictness } from "@cj/analysis/constraint-helpers.js";
import type { ConstraintFact } from "@cj/analysis/constraint-types.js";
import {
  collectConstraints,
  solveConstraints,
} from "@cj/analysis/constraints.js";
import type { CollectedConstraint } from "@cj/analysis/constraints.js";
import { buildCPG } from "@cj/analysis/cpg.js";
import {
  normalizeDynamicObservations,
  sourceHash,
} from "@cj/analysis/dynamic.js";
import { analyzeProgram } from "@cj/analysis/index.js";
import { mergeInsights } from "@cj/analysis/insight-judgement.js";
import { investigate } from "@cj/analysis/insight.js";
import {
  createBindingTable,
  extractReferences,
} from "@cj/analysis/references.js";
import { createRestoreEvidence } from "@cj/analysis/restore-evidence.js";
import type { SymbolicConstant } from "@cj/analysis/symbolic-shared.js";
import { executeSymbolically } from "@cj/analysis/symbolic.js";
import { crossValidateTrace, normalizeTrace } from "@cj/analysis/trace.js";
import { describe, expect, it } from "vitest";

import { buildFixture } from "./helpers.js";

function globalConstraint(
  overrides: Pick<CollectedConstraint, "id" | "kind" | "left"> &
    Partial<CollectedConstraint>
) {
  return {
    source: "abstract",
    definite: false,
    cfgId: 0,
    pathId: null,
    nodeId: null,
    text: "",
    ...overrides,
  } satisfies CollectedConstraint;
}

function symbol(name: string) {
  return {
    kind: "symbol",
    id: `s:${name}`,
    name,
    bindingKey: name,
  } as const;
}

function constant(value: SymbolicConstant["value"]) {
  return { kind: "constant", value } as const;
}

function resolveAll(code: string, maxResolutionSteps?: number) {
  const ast = parse(code, {
    sourceType: "unambiguous",
    allowReturnOutsideFunction: true,
  });
  let programPath: NodePath<t.Program> | null = null;

  traverse(ast, {
    Program(path: NodePath<t.Program>) {
      programPath = path;
      path.stop();
    },
  });

  if (!programPath) {
    throw new Error("fixture has no Program");
  }

  const programCFG = buildProgramCFG(programPath);
  const table = createBindingTable();
  const referencesById = new Map<
    number,
    ReturnType<typeof extractReferences>
  >();

  for (const cfg of programCFG.functions) {
    referencesById.set(cfg.id, extractReferences(cfg, table));
  }

  const context = {
    functionByNode: programCFG.functionByNode,
    functionIdByCfgId: new Map(
      programCFG.functions.map((cfg, index) => [cfg.id, `fn${index}`])
    ),
    ...(maxResolutionSteps === undefined ? {} : { maxResolutionSteps }),
  };
  const outcomes = [];

  for (const cfg of programCFG.functions) {
    const references = referencesById.get(cfg.id);

    if (!references) {
      throw new Error("missing references");
    }

    for (const call of references.calls) {
      const identity = calleeIdentityOf(call.path.node, call.path, table);
      outcomes.push({
        name: identity.name,
        outcome: resolveCall(identity, call.path, context),
      });
    }
  }

  return outcomes;
}

function onlyCall(code: string, maxResolutionSteps?: number) {
  const entry = resolveAll(code, maxResolutionSteps)[0];

  if (!entry) {
    throw new Error("expected a resolved call");
  }

  return entry.outcome;
}

function namedCall(code: string, name: string) {
  const entry = resolveAll(code).find((candidate) => candidate.name === name);

  if (!entry) {
    throw new Error(`expected a call named ${name}`);
  }

  return entry.outcome;
}

describe("P1-E constraint state propagation", () => {
  it("blocks global deductions on contradictory facts and reports contradictory", () => {
    const contradictory = solveConstraints([
      globalConstraint({
        id: "c0",
        definite: true,
        kind: "eq",
        left: symbol("x"),
        right: constant(1),
      }),
      globalConstraint({
        id: "c1",
        definite: true,
        kind: "eq",
        left: symbol("x"),
        right: constant(2),
      }),
      globalConstraint({
        id: "c2",
        kind: "eq",
        left: symbol("y"),
        right: constant(3),
      }),
    ]);

    expect(contradictory.state).toBe("contradictory");
    expect(contradictory.complete).toBe(false);
    expect(contradictory.deductions).toEqual([]);
    expect(contradictory.limitations).toContain("constraints-contradictory");

    const consistent = solveConstraints([
      globalConstraint({
        id: "c0",
        kind: "eq",
        left: symbol("x"),
        right: constant(1),
      }),
    ]);

    expect(consistent.state).toBe("complete");
    expect(consistent.complete).toBe(true);
    expect(consistent.deductions.some((entry) => entry.value === 1)).toBe(true);
  });

  it("keeps directly contradicted facts fail-closed in proposeDeductions", () => {
    const term = symbol("x");
    const makeFact = (contradicted: boolean) =>
      ({
        term,
        bindingKey: "x",
        constants: new Map(),
        mayConstants: new Map([["1", { value: 1, evidence: ["c0"] }]]),
        impossible: new Map(),
        types: new Set(),
        typeofs: new Set(),
        typeEvidence: [],
        truthiness: new Set(),
        mayTruthiness: new Set(),
        ranges: [],
        unknownObservations: 0,
        contradicted,
        nullish: false,
        lower: null,
        upper: null,
        evidence: new Set(["c0"]),
      }) satisfies ConstraintFact;
    const strictness = new WeakMap<ConstraintFact, BoundStrictness>();

    expect(
      proposeDeductions(makeFact(false), strictness).some(
        (entry) => entry.kind === "value" && entry.value === 1
      )
    ).toBe(true);
    expect(proposeDeductions(makeFact(true), strictness)).toEqual([]);
  });

  it("treats opaque unsupported constraints as degraded and suppresses deductions", () => {
    const solved = solveConstraints([
      globalConstraint({
        id: "c0",
        kind: "truthy",
        left: { kind: "operator", operator: "call", args: [] },
      }),
      globalConstraint({
        id: "c1",
        kind: "eq",
        left: symbol("y"),
        right: constant(3),
      }),
    ]);

    expect(solved.stats.opaque).toBeGreaterThan(0);
    expect(solved.state).toBe("degraded");
    expect(solved.deductions).toEqual([]);
    expect(solved.limitations).toContain("constraints-opaque");
  });

  it("treats upstream limitations as incomplete even if complete is true", () => {
    const fixture = buildFixture("function f(a) { return a; }");
    const cfg = fixture.program;
    const result = {
      ...executeSymbolically(cfg),
      complete: true,
      limitations: ["implicit-effect"],
    };
    const collected = collectConstraints({
      programCFG: fixture,
      symbolicResults: new Map([[cfg.id, result]]),
    });

    expect(result.complete).toBe(true);
    expect(collected.complete).toBe(false);
    expect(collected.state).toBe("degraded");
    expect(collected.limitations).toContain("constraints-input-incomplete");
  });

  it("does not emit proven insights when unsupported constraints are present", () => {
    const result = investigate(
      `
      function f(o) {
        if (o.flag) { return 1; }
        const answer = 2;
        return answer;
      }
      `
    );

    expect(result.limitations).toContain("constraints-opaque");
    expect(
      result.insights.some((entry) => entry.code.startsWith("proven-"))
    ).toBe(false);
    expect(result.state).toBe("degraded");
    expect(result.complete).toBe(false);
  });
});

describe("P1-E provenance and unbound external evidence", () => {
  it("keeps trace binding, truncation and conflict provenance", () => {
    const code = "function f() { return 1; }";
    const missing = normalizeTrace(
      { complete: true, calls: [] },
      { sourceHash: sourceHash(code) }
    );

    expect(missing.bound).toBe(false);
    expect(missing.provenance.binding).toBe("unbound");
    expect(missing.provenance.sourceHash).toBeNull();
    expect(missing.state).toBe("degraded");

    const bound = normalizeTrace(
      { sourceHash: sourceHash(code), complete: true, calls: [] },
      { sourceHash: sourceHash(code) }
    );

    expect(bound.bound).toBe(true);
    expect(bound.provenance.binding).toBe("bound");
    expect(bound.state).toBe("complete");

    const unboundValidation = crossValidateTrace({
      trace: missing,
      callgraph: null,
      types: null,
      taintFindings: [],
    });

    expect(unboundValidation.bound).toBe(false);
    expect(unboundValidation.provenance.binding).toBe("unbound");
    expect(unboundValidation.complete).toBe(false);
    expect(unboundValidation.state).toBe("degraded");
  });

  it("fails closed when the expected trace hash is missing or empty", () => {
    const code = "function f() { return 1; }";
    const hash = sourceHash(code);
    const unboundDefault = normalizeTrace({
      sourceHash: hash,
      complete: true,
      calls: [],
    });

    expect(unboundDefault.bound).toBe(false);
    expect(unboundDefault.complete).toBe(false);
    expect(unboundDefault.state).toBe("degraded");
    expect(unboundDefault.provenance.binding).toBe("unbound");
    expect(unboundDefault.limitations).toContain("trace-unbound");

    const emptyExpected = normalizeTrace(
      { sourceHash: "", complete: true, calls: [] },
      { sourceHash: "" }
    );

    expect(emptyExpected.bound).toBe(false);
    expect(emptyExpected.complete).toBe(false);
    expect(emptyExpected.state).toBe("degraded");
    expect(emptyExpected.provenance.sourceHash).toBeNull();

    const nonEmptyExpected = normalizeTrace(
      { sourceHash: "", complete: true, calls: [] },
      { sourceHash: hash }
    );

    expect(nonEmptyExpected.bound).toBe(false);
    expect(nonEmptyExpected.limitations).toContain("trace-unbound");
  });

  it("keeps AST trace inputs unbound unless an explicit matching hash is supplied", () => {
    const code = "function f() { return call(); }";
    const hash = sourceHash(code);
    const trace = {
      sourceHash: hash,
      complete: true,
      calls: [{ name: "ghost", line: 1 }],
    };
    const file = parse(code, { sourceType: "script" });

    for (const input of [file, file.program]) {
      const unbound = investigate(input, { trace });

      expect(unbound.trace?.bound).toBe(false);
      expect(unbound.trace?.complete).toBe(false);
      expect(unbound.provenance.layers.trace?.binding).toBe("unbound");
      expect(unbound.state).toBe("degraded");
      expect(
        unbound.insights.find((entry) => entry.code === "trace/call-unmatched")
          ?.verdict
      ).toBe("inconclusive");

      const bound = investigate(input, { sourceHash: hash, trace });

      expect(bound.trace?.bound).toBe(true);
      expect(bound.provenance.layers.trace?.binding).toBe("bound");

      const complete = investigate(input, {
        sourceHash: hash,
        trace: { sourceHash: hash, complete: true, calls: [] },
      });

      expect(complete.trace?.bound).toBe(true);
      expect(complete.trace?.complete).toBe(true);
    }
  });

  it("recomputes binding for forged pre-normalized traces", () => {
    const code = "function f() { return 1; }";
    const boundTrace = normalizeTrace(
      { sourceHash: sourceHash(code), complete: true, calls: [] },
      { sourceHash: sourceHash(code) }
    );
    const forged = normalizeTrace(
      { sourceHash: sourceHash(code), complete: true, calls: [] },
      { sourceHash: sourceHash(code) }
    );
    Reflect.set(forged, "sourceHash", null);
    Reflect.set(forged, "bound", true);
    Reflect.set(forged, "complete", true);
    Reflect.set(forged, "limitations", []);
    const report = crossValidateTrace({ trace: forged });

    expect(report.bound).toBe(false);
    expect(report.complete).toBe(false);
    expect(report.state).toBe("degraded");
    expect(report.provenance.binding).toBe("unbound");
    expect(report.limitations).toContain("trace-unbound");

    const forgedProvenance = normalizeTrace(
      { sourceHash: sourceHash(code), complete: true, calls: [] },
      { sourceHash: sourceHash(code) }
    );
    Reflect.set(forgedProvenance, "bound", true);
    Reflect.set(forgedProvenance, "complete", true);
    Reflect.set(forgedProvenance, "limitations", []);
    Reflect.set(forgedProvenance, "provenance", {
      ...boundTrace.provenance,
      sourceHash: null,
      binding: "unbound",
    });
    const provenanceReport = crossValidateTrace({
      trace: forgedProvenance,
    });

    expect(provenanceReport.bound).toBe(false);
    expect(provenanceReport.state).toBe("degraded");
  });

  it("reports dynamic-taint capability incomplete for an unbound trace", () => {
    const code = "function f() { return 1; }";
    const hash = sourceHash(code);
    const bound = investigate(code, {
      trace: { sourceHash: hash, complete: true, taint: [] },
    });
    const boundCapability = bound.capabilities.find(
      (entry) => entry.id === "investigate/dynamic-taint"
    );

    expect(boundCapability?.complete).toBe(true);
    expect(boundCapability?.state).toBe("complete");

    const unbound = investigate(code, {
      trace: { sourceHash: "0000000000000000", complete: true, taint: [] },
    });
    const unboundCapability = unbound.capabilities.find(
      (entry) => entry.id === "investigate/dynamic-taint"
    );

    expect(unboundCapability?.available).toBe(true);
    expect(unboundCapability?.complete).toBe(false);
    expect(unboundCapability?.state).toBe("degraded");
  });

  it("does not let an unbound trace support strong semantic conclusions", () => {
    const code = "function f() { return call(); }";
    const trace = {
      sourceHash: "0000000000000000",
      complete: true,
      calls: [{ name: "ghost", line: 1 }],
    };
    const result = investigate(code, { trace });
    const traceInsight = result.insights.find(
      (entry) => entry.code === "trace/call-unmatched"
    );

    expect(result.trace?.bound).toBe(false);
    expect(traceInsight?.verdict).toBe("inconclusive");
    expect(traceInsight?.confidence).toBe("low");
    expect(traceInsight?.contradictory).toBe(false);
    expect(result.state).toBe("degraded");
    expect(result.provenance.layers.trace?.binding).toBe("unbound");
    expect(result.judgement.state).toBe("degraded");

    const boundResult = investigate(code, {
      trace: {
        sourceHash: sourceHash(code),
        complete: true,
        calls: [{ name: "ghost", line: 1 }],
      },
    });
    const boundInsight = boundResult.insights.find(
      (entry) => entry.code === "trace/call-unmatched"
    );

    expect(boundInsight?.verdict).toBe("probable");
    expect(boundResult.provenance.layers.trace?.binding).toBe("bound");
  });

  it("does not let unbound dynamic observations support a contradiction verdict", () => {
    const code = "if (false) { reachable(); }";
    const stale = investigate(code, {
      dynamic: {
        sourceHash: "0000000000000000",
        complete: true,
        branches: [{ line: 1, taken: "true" }],
      },
    });

    expect(
      stale.insights.some((entry) => entry.code === "dynamic-contradiction")
    ).toBe(false);
    expect(stale.limitations).toContain("dynamic-unbound");
    expect(stale.limitations).not.toContain("dynamic-contradiction");
    expect(stale.provenance.layers.dynamic?.binding).toBe("unbound");
    expect(stale.state).toBe("degraded");

    const staleReport = analyzeProgram(code, {
      dynamic: {
        sourceHash: "0000000000000000",
        complete: true,
        branches: [{ line: 1, taken: "true" }],
      },
    });

    expect(staleReport.dynamic?.contradicted).toBe(0);
    expect(staleReport.dynamic?.contradictions).toEqual([]);
    expect(staleReport.dynamic?.compared).toBe(0);
    expect(staleReport.dynamic?.provenance.binding).toBe("unbound");
    expect(staleReport.dynamic?.state).toBe("degraded");
    expect(
      staleReport.findings.some(
        (entry) => entry.code === "dynamic-contradiction"
      )
    ).toBe(false);
    expect(
      staleReport.summary.findings.byCode["dynamic-contradiction"]
    ).toBeUndefined();
    expect(staleReport.summary.dynamic).toMatchObject({
      contradicted: 0,
      compared: 0,
    });
    expect(staleReport.summary.state).toBe("degraded");

    const bound = investigate(code, {
      dynamic: {
        sourceHash: sourceHash(code),
        complete: true,
        branches: [{ line: 1, taken: "true" }],
      },
    });
    const boundFinding = bound.insights.find(
      (entry) => entry.code === "dynamic-contradiction"
    );

    expect(boundFinding?.verdict).toBe("confirmed");
    expect(boundFinding?.contradictory).toBe(true);
    expect(boundFinding?.provenance?.binding).toBe("bound");
    expect(bound.state).toBe("contradictory");
  });

  it("preserves dynamic, CPG and symbolic provenance in run metadata", () => {
    const code = "function f() { return 1; }";
    const hash = sourceHash(code);
    const report = analyzeProgram(code, {
      cpg: true,
      dynamic: {
        sourceHash: "0000000000000000",
        complete: true,
        branches: [],
        taint: [],
      },
    });
    const dynamic = report.dynamic;

    expect(dynamic?.provenance.sourceHash).toBe("0000000000000000");
    expect(dynamic?.provenance.binding).toBe("unbound");
    expect(dynamic?.provenance.state).toBe("degraded");
    expect(report.state).toBe("degraded");
    expect(report.provenance.binding).toBe("unbound");
    expect(report.provenance.sourceHash).toBe(hash);
    expect(report.cpg?.sourceHash).toBe(hash);
    expect(report.cpg?.provenance.binding).toBe("bound");
    expect(report.symbolic?.functions[0]?.provenance.sourceHash).toBe(hash);

    const branchFixture = buildFixture(
      "if (globalFlag) { x = 1; } else { x = 2; }"
    );
    const truncated = executeSymbolically(branchFixture.program, {
      sourceHash: hash,
      budgets: { maxPaths: 1 },
    });

    expect(truncated.provenance.sourceHash).toBe(hash);
    expect(truncated.provenance.truncated).toBe(true);
    expect(truncated.state).toBe("degraded");

    const fixture = buildFixture(code);
    const cpg = buildCPG(fixture, { sourceHash: hash, maxNodes: 2 });

    expect(cpg.sourceHash).toBe(hash);
    expect(cpg.provenance.binding).toBe("bound");
    expect(cpg.provenance.truncated).toBe(true);
    expect(cpg.state).toBe("degraded");
  });

  it("merges insight provenance and exposes capability state", () => {
    const base = {
      code: "custom",
      verb: "verify",
      severity: "warning" as const,
      confidence: "low" as const,
      verdict: "inconclusive" as const,
      title: "alpha",
      explanation: "alpha",
      location: { cfgId: 1, nodeId: 2, functionName: null, line: null },
      subject: { bindingKey: "b1", accessPath: null },
      evidence: [],
      contradictory: false,
    };
    const merged = mergeInsights([
      {
        ...base,
        provenance: {
          sources: ["trace"],
          binding: "bound",
          truncated: false,
          conflicts: [],
        },
      },
      {
        ...base,
        provenance: {
          sources: ["cpg"],
          binding: "unbound",
          truncated: true,
          conflicts: ["cpg-incomplete"],
        },
      },
    ]);

    expect(merged[0]?.provenance).toEqual({
      sources: ["cpg", "trace"],
      binding: "unbound",
      truncated: true,
      conflicts: ["cpg-incomplete"],
    });

    const result = investigate("function f(x){if(x===1)return 2;return 3;}", {
      insight: { maxConstraints: 1 },
    });
    const solving = result.capabilities.find(
      (entry) => entry.id === "analyze/constraint-solving"
    );

    expect(solving?.complete).toBe(false);
    expect(solving?.state).toBe("degraded");
    expect(result.provenance.layers.constraints?.state).toBe("degraded");
  });

  it("marks truncated restore evidence degraded even without a limitation", () => {
    const code = "function f() { const a = 1; return a; }";
    const evidence = createRestoreEvidence(code, {
      cpg: false,
      maxInsights: 1,
    });

    expect(evidence.state).toBe("degraded");
    expect(evidence.complete).toBe(false);
    expect(evidence.provenance.truncated).toBe(true);
    expect(evidence.limitations).toContain("restore-evidence-truncated");
  });
});

describe("P1-E input schema version rejection", () => {
  const invalidVersions: unknown[] = [2, 0, -1, 1.5, "1", null];

  it("rejects unsupported or malformed dynamic schema versions at the library boundary", () => {
    const source = "function f(x) { if (x) { return 1; } return 2; }";
    const hash = sourceHash(source);
    const base = {
      sourceHash: hash,
      complete: true,
      branches: [{ line: 2, taken: true }],
    };
    const accepted = normalizeDynamicObservations(
      base,
      {},
      { sourceHash: hash }
    );
    const migrated = normalizeDynamicObservations(
      { sourceHash: hash, complete: true },
      {},
      { sourceHash: hash }
    );

    expect(accepted.schemaVersion).toBe(1);
    expect(accepted.complete).toBe(true);
    expect(accepted.state).toBe("complete");
    expect(migrated.schemaVersion).toBe(1);
    expect(migrated.complete).toBe(true);
    expect(migrated.state).toBe("complete");

    for (const schemaVersion of invalidVersions) {
      // SAFETY: the test intentionally supplies invalid runtime schema versions.
      const input = { ...base, schemaVersion } as Parameters<
        typeof normalizeDynamicObservations
      >[0];
      const rejected = normalizeDynamicObservations(
        input,
        {},
        { sourceHash: hash }
      );

      expect(rejected.complete, String(schemaVersion)).toBe(false);
      expect(rejected.state, String(schemaVersion)).toBe("degraded");
      expect(rejected.provenance.state, String(schemaVersion)).toBe("degraded");
      expect(rejected.limitations).toContain("dynamic-schema-version");
      expect(rejected.errors.length).toBeGreaterThan(0);
      expect(rejected.schemaVersion).toBe(1);
    }

    // SAFETY: the test intentionally supplies an unsupported schema version to the analysis facade.
    const report = analyzeProgram(source, {
      dynamic: { ...base, schemaVersion: 2 } as NonNullable<
        Parameters<typeof analyzeProgram>[1]
      >["dynamic"],
    });

    expect(report.dynamic?.complete).toBe(false);
    expect(report.dynamic?.state).toBe("degraded");
    expect(report.dynamic?.limitations).toContain("dynamic-schema-version");
    expect(report.complete).toBe(false);
    expect(report.state).toBe("degraded");

    const insight = investigate(source, {
      dynamic: { ...base, schemaVersion: 2 },
    });

    expect(insight.complete).toBe(false);
    expect(insight.state).toBe("degraded");
    expect(insight.limitations).toContain("dynamic-schema-version");
  });

  it("rejects unsupported or malformed trace schema versions at the library boundary", () => {
    const code = "function f() { return 1; }";
    const hash = sourceHash(code);
    const accepted = normalizeTrace(
      { schemaVersion: 1, sourceHash: hash, complete: true, calls: [] },
      { sourceHash: hash }
    );
    const migrated = normalizeTrace(
      { sourceHash: hash, complete: true, calls: [] },
      { sourceHash: hash }
    );

    expect(accepted.schemaVersion).toBe(1);
    expect(accepted.complete).toBe(true);
    expect(accepted.state).toBe("complete");
    expect(migrated.complete).toBe(true);
    expect(migrated.state).toBe("complete");

    for (const schemaVersion of invalidVersions) {
      // SAFETY: the test intentionally supplies invalid runtime schema versions.
      const input = {
        schemaVersion,
        sourceHash: hash,
        complete: true,
        calls: [],
      } as Parameters<typeof normalizeTrace>[0];
      const rejected = normalizeTrace(input, { sourceHash: hash });
      const validation = crossValidateTrace({ trace: rejected });

      expect(rejected.complete, String(schemaVersion)).toBe(false);
      expect(rejected.state, String(schemaVersion)).toBe("degraded");
      expect(rejected.provenance.state, String(schemaVersion)).toBe("degraded");
      expect(rejected.limitations).toContain("trace-schema-version");
      expect(validation.complete).toBe(false);
      expect(validation.state).toBe("degraded");
      expect(validation.limitations).toContain("trace-schema-version");
    }

    const forged = normalizeTrace(
      { sourceHash: hash, complete: true, calls: [] },
      { sourceHash: hash }
    );
    Reflect.set(forged, "schemaVersion", 2);
    const forgedReport = crossValidateTrace({ trace: forged });

    expect(forgedReport.complete).toBe(false);
    expect(forgedReport.state).toBe("degraded");
    expect(forgedReport.limitations).toContain("trace-schema-version");

    const insight = investigate(code, {
      trace: { schemaVersion: 2, sourceHash: hash, complete: true, calls: [] },
    });

    expect(insight.trace?.complete).toBe(false);
    expect(insight.trace?.state).toBe("degraded");
    expect(insight.complete).toBe(false);
    expect(insight.state).toBe("degraded");
    expect(insight.limitations).toContain("trace-schema-version");
  });
});

describe("P1-E conservative call resolution reason codes", () => {
  it("rejects each unsupported indirect category with a structured code", () => {
    expect(onlyCall("function f() {} function f() {} f();")).toMatchObject({
      resolution: "unresolved",
      reasonCode: CALL_REASON_CODES.MULTIPLE_DEFINITIONS,
    });
    expect(onlyCall("let h = () => {}; h = () => {}; h();")).toMatchObject({
      resolution: "unresolved",
      reasonCode: CALL_REASON_CODES.MUTABLE_BINDING,
    });
    expect(
      onlyCall("const o = { get m() { return () => {}; } }; o.m();")
    ).toMatchObject({
      resolution: "unresolved",
      reasonCode: CALL_REASON_CODES.GETTER_OR_PROXY,
    });
    expect(
      namedCall("const o = new Proxy({ m() {} }, {}); o.m();", "m")
    ).toMatchObject({
      resolution: "unresolved",
      reasonCode: CALL_REASON_CODES.GETTER_OR_PROXY,
    });
    expect(onlyCall("function f() {} f.call(null);")).toMatchObject({
      resolution: "unresolved",
      reasonCode: CALL_REASON_CODES.CALL_APPLY_BIND,
    });
    expect(onlyCall("function f() {} f.apply(null, []);")).toMatchObject({
      resolution: "unresolved",
      reasonCode: CALL_REASON_CODES.CALL_APPLY_BIND,
    });
    expect(onlyCall("function f() {} f.bind(null);")).toMatchObject({
      resolution: "unresolved",
      reasonCode: CALL_REASON_CODES.CALL_APPLY_BIND,
    });
    expect(
      namedCall("const o = { m() {} }; mutate(o); o.m();", "m")
    ).toMatchObject({
      resolution: "unresolved",
      reasonCode: CALL_REASON_CODES.IDENTITY_ESCAPE,
    });
    expect(onlyCall("const o = {}; o[key]();")).toMatchObject({
      resolution: "dynamic",
      reasonCode: CALL_REASON_CODES.DYNAMIC_KEY,
    });
    expect(onlyCall("const o = { m() {}, ...s }; o.m();")).toMatchObject({
      resolution: "unresolved",
      reasonCode: CALL_REASON_CODES.DYNAMIC_KEY,
    });
    expect(namedCall("var a = b; var b = a; a.m();", "m")).toMatchObject({
      resolution: "unresolved",
      reasonCode: CALL_REASON_CODES.RECURSION,
    });
    expect(onlyCall("const o = { m() {} }; o.m();", 1)).toMatchObject({
      resolution: "unresolved",
      reasonCode: CALL_REASON_CODES.BUDGET_EXCEEDED,
    });
  });

  it("keeps complete direct and method calls resolved without a reason code", () => {
    expect(onlyCall("function f() {} f();")).toMatchObject({
      resolution: "direct",
      reason: null,
      reasonCode: null,
    });
    expect(onlyCall("const o = { m() {} }; o.m();")).toMatchObject({
      resolution: "method",
      reason: null,
      reasonCode: null,
    });
  });
});
