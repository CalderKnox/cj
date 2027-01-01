import vm from "node:vm";

import { invalidateCapturedAndGlobals } from "@cj/analysis/call-boundary.js";
import { buildCallGraph } from "@cj/analysis/callgraph.js";
import { buildProgramIR } from "@cj/analysis/ir.js";
import { constantValue, UNKNOWN } from "@cj/analysis/lattice.js";
import { patternMatches, taintPolicyOf } from "@cj/analysis/taint-spec.js";
import { normalizeEntryState } from "@cj/analysis/taint-state.js";
import {
  analyzeTaint,
  createTaintSpec,
  summarizeTaint,
} from "@cj/analysis/taint.js";
import { describe, expect, it } from "vitest";

import { requireValue } from "./analysis/fixtures.js";
import { buildFixture, findFunction } from "./analysis/helpers.js";

function runTaint(
  code: string,
  options: NonNullable<Parameters<typeof analyzeTaint>[1]> = {}
) {
  const fixture = buildFixture(code);
  const report = analyzeTaint(fixture.program, options);

  return { fixture, report };
}

describe("wave7 taint global object prefixes", () => {
  it("normalizes known global object prefixes for dotted patterns", () => {
    expect(
      patternMatches(
        "document.cookie",
        "global:window.document.cookie",
        null,
        false
      )
    ).toBe(true);
    expect(
      patternMatches(
        "localStorage.*",
        "global:window.localStorage.token",
        null,
        false
      )
    ).toBe(true);
    expect(
      patternMatches(
        "process.env.*",
        "globalThis.process.env.SECRET",
        null,
        false
      )
    ).toBe(true);
    expect(
      patternMatches(
        "location.*",
        "global.self.location.hash",
        "location",
        false
      )
    ).toBe(true);
    expect(
      patternMatches("window.name", "global:window.name", "name", false)
    ).toBe(true);
    expect(
      patternMatches(
        "document.cookie",
        "window#b0.document.cookie",
        null,
        false
      )
    ).toBe(false);
  });

  it("detects sources behind window, globalThis, global and self", () => {
    for (const expression of [
      "window.document.cookie",
      "globalThis.process.env.SECRET",
      "global.location.href",
      "self.sessionStorage.token",
    ]) {
      const { report } = runTaint(`const value = ${expression}; eval(value);`);
      const finding = requireValue(report.findings[0], "finding");

      expect(finding.sink.name).toBe("eval");
      expect(finding.source.accessPath).toContain(expression);
    }

    const { report } = runTaint(
      "window.localStorage.token; const value = window.localStorage.token; eval(value);"
    );

    expect(report.findings).toHaveLength(1);
  });

  it("does not treat a shadowed local window binding as the global object", () => {
    const { report } = runTaint(
      "const window = { document: { cookie: 'safe' } }; eval(window.document.cookie);"
    );

    expect(report.findings).toEqual([]);
  });
});

describe("wave7 taint sanitizer and sink matching", () => {
  it("does not trust arbitrary method calls as sanitizers", () => {
    const argument = runTaint(
      "const value = document.cookie; eval(obj.escapeHtml(value));"
    ).report;
    const receiver = runTaint(
      "const value = document.cookie; eval(value.escapeHtml('safe'));"
    ).report;

    expect(argument.findings).toHaveLength(1);
    expect(receiver.findings).toHaveLength(1);
    expect(receiver.findings[0]?.source.accessPath).toContain(
      "document.cookie"
    );
  });

  it("keeps exact global sanitizers and the safe method whitelist", () => {
    const globalCall = runTaint(
      "const value = document.cookie; const clean = escapeHtml(value); eval(clean);"
    ).report;
    const qualified = runTaint(
      "const value = document.cookie; const clean = window.encodeURIComponent(value); eval(clean);"
    ).report;
    const safeMethod = runTaint(
      "const value = document.cookie; const clean = Number.parseInt(value); eval(clean);"
    ).report;

    expect(globalCall.findings).toEqual([]);
    expect(qualified.findings).toEqual([]);
    expect(safeMethod.findings).toEqual([]);
  });

  it("preserves receiver taint when a shadowed safe receiver is bound", () => {
    const { report } = runTaint(
      "const Number = document.cookie; const out = Number.parseInt('1'); eval(out);"
    );

    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]?.source.accessPath).toContain("document.cookie");
  });

  it("does not match arbitrary bare sink methods but keeps DOM sinks", () => {
    const arbitrary = runTaint(
      "const value = document.cookie; obj.eval(value);"
    ).report;
    const dom = runTaint(
      "const el = {}; el.insertAdjacentHTML('beforeend', document.cookie);"
    ).report;

    expect(arbitrary.findings).toEqual([]);
    expect(dom.findings).toHaveLength(1);
    expect(dom.findings[0]?.sink.name).toBe("insertAdjacentHTML");
  });

  it("never lets a sanitizer suppress a configured source or sink", () => {
    const spec = createTaintSpec({
      sources: ["dual"],
      sinks: ["dual"],
      sanitizers: ["dual"],
    });
    const policy = taintPolicyOf(
      { accessPath: "global:dual", name: "dual" },
      spec
    );

    expect(policy.source).toBe("dual");
    expect(policy.sink).toBe("dual");
    expect(policy.sanitized).toBe(false);

    const sinkOnly = taintPolicyOf(
      { accessPath: "global:dual", name: "dual" },
      createTaintSpec({ sinks: ["dual"], sanitizers: ["dual"] })
    );

    expect(sinkOnly.sink).toBe("dual");
    expect(sinkOnly.sanitized).toBe(false);
  });

  it("matches only exact global/qualified call shapes", () => {
    expect(
      patternMatches("escapeHtml", "global:escapeHtml", "escapeHtml", false)
    ).toBe(true);
    expect(
      patternMatches(
        "escapeHtml",
        "global:window.escapeHtml",
        "escapeHtml",
        false
      )
    ).toBe(true);
    expect(
      patternMatches("escapeHtml", "obj#b0.escapeHtml", "escapeHtml", false)
    ).toBe(false);
    expect(patternMatches("eval", "obj#b0.eval", "eval", false)).toBe(false);
  });
});

describe("wave7 taint interprocedural hardening", () => {
  it("merges recursion self-edge seeds with the entry state", () => {
    const fixture = buildFixture(
      [
        "function recurse(input) {",
        "  if (input) { document.write(input); }",
        "  recurse(document.cookie);",
        "}",
      ].join("\n")
    );
    const recurse = requireValue(
      findFunction(fixture.functions, "recurse"),
      "recurse CFG"
    );
    const call = requireValue(
      fixture
        .referencesFor(recurse)
        .calls.find((entry) => entry.name === "recurse"),
      "recursive call"
    );
    const callGraph = {
      functions: [
        { id: "self", cfgId: recurse.id, cfg: recurse },
        { id: "program", cfgId: fixture.program.id, cfg: fixture.program },
      ],
      calls: [{ id: "c1", nodeId: call.nodeId, name: "recurse" }],
      edges: [{ caller: "self", callee: "self", callId: "c1" }],
    };

    const report = analyzeTaint(recurse, { callGraph });

    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]?.sink.name).toBe("document.write");
  });

  it("fails closed when a call graph edge references a missing node", () => {
    const fixture = buildFixture(
      [
        "function writeIt(value) { document.write(value); }",
        "writeIt(document.cookie);",
      ].join("\n")
    );
    const writeIt = requireValue(
      findFunction(fixture.functions, "writeIt"),
      "writeIt CFG"
    );
    const call = requireValue(
      fixture
        .referencesFor(fixture.program)
        .calls.find((entry) => entry.name === "writeIt"),
      "call"
    );
    const report = analyzeTaint(fixture.program, {
      callGraph: {
        functions: [
          {
            id: fixture.program.id,
            cfgId: fixture.program.id,
            cfg: fixture.program,
          },
          { id: "fn1", cfgId: writeIt.id, cfg: writeIt },
        ],
        calls: [{ id: "c1", nodeId: call.nodeId, name: "writeIt" }],
        edges: [
          { caller: fixture.program.id, callee: "fn-missing", callId: "c1" },
        ],
      },
    });

    expect(report.complete).toBe(false);
    expect(report.limitations).toContain("callgraph-incomplete");
  });
});

describe("wave7 taint entry state and spec validation", () => {
  it("accepts valid entry state and rejects malformed sources or provenance", () => {
    const valid = normalizeEntryState(
      new Map([
        [
          "global:value",
          {
            sources: new Set(["src:document.cookie@1"]),
            provenance: [
              {
                nodeId: 1,
                accessPath: "global:value",
                kind: "source" as const,
              },
            ],
            unknown: false,
            sanitized: false,
          },
        ],
      ])
    );
    const info = requireValue(valid.get("global:value"), "entry info");

    expect([...info.sources]).toEqual(["src:document.cookie@1"]);
    expect(info.provenance).toHaveLength(1);

    // SAFETY: deliberately malformed input exercises the runtime validation path.
    const malformedSources = {
      sources: ["src:document.cookie@1"],
      provenance: [],
      unknown: false,
      sanitized: false,
    } as never;

    expect(() =>
      normalizeEntryState(new Map([["global:value", malformedSources]]))
    ).toThrow(TypeError);
    expect(() =>
      normalizeEntryState(
        new Map([
          [
            "global:value",
            // SAFETY: deliberately omits provenance to exercise validation.
            { sources: new Set(["src:document.cookie@1"]) } as never,
          ],
        ])
      )
    ).toThrow(TypeError);
  });

  it("rejects invalid patterns instead of falling back to defaults", () => {
    // SAFETY: deliberately invalid runtime inputs exercise createTaintSpec().
    const invalid = "eval" as never;

    expect(() => createTaintSpec({ sinks: invalid })).toThrow(TypeError);
    // SAFETY: deliberately invalid entry type exercises runtime validation.
    expect(() => createTaintSpec({ sinks: [1 as never] })).toThrow(TypeError);
    expect(() => createTaintSpec({ sanitizers: [""] })).toThrow(TypeError);

    const cause = new Error("iterator failed");
    const sinks = new Set<string>();
    Object.defineProperty(sinks, Symbol.iterator, {
      value() {
        throw cause;
      },
    });

    expect(() => createTaintSpec({ sinks })).toThrow(
      expect.objectContaining({ name: "TypeError", cause })
    );

    // SAFETY: vm evaluation returns a real cross-realm Set instance.
    const crossRealmSet = vm.runInNewContext(
      "new Set(['customSink'])"
    ) as ReadonlySet<string>;

    expect(createTaintSpec({ sinks: crossRealmSet }).sinks).toEqual([
      "customSink",
    ]);
    expect(createTaintSpec({ sinks: [] }).sinks).toEqual([]);
  });
});

describe("wave7 call boundary validation", () => {
  it("invalidates captured and global bindings for valid contexts", () => {
    const state = new Map([
      ["local", constantValue(1)],
      ["captured", constantValue(2)],
      ["global:g", constantValue(3)],
    ]);
    const result = invalidateCapturedAndGlobals(state, {
      capturedKeys: new Set(["captured"]),
    });

    expect(result.get("local")).toEqual(constantValue(1));
    expect(result.get("captured")).toEqual(UNKNOWN);
    expect(result.get("global:g")).toEqual(UNKNOWN);
  });

  it("invalidates all bindings for malformed contexts and capturedKeys", () => {
    const state = new Map([
      ["local", constantValue(1)],
      ["global:g", constantValue(2)],
    ]);
    const contexts = [
      // SAFETY: deliberately malformed contexts exercise fail-closed validation.
      { capturedKeys: new Set([1]) } as never,
      // SAFETY: deliberately malformed contexts exercise fail-closed validation.
      { capturedKeys: ["local"] } as never,
      // SAFETY: deliberately invalid context exercises fail-closed validation.
      null as never,
    ];

    for (const context of contexts) {
      const result = invalidateCapturedAndGlobals(state, context);

      expect(result.get("local")).toEqual(UNKNOWN);
      expect(result.get("global:g")).toEqual(UNKNOWN);
    }
  });
});

describe("wave7 taint summary and callgraph hardening", () => {
  it("rejects unknown or prototype confidence keys in summaries", () => {
    const { report } = runTaint(
      "const value = document.cookie; document.write(value);"
    );
    const invalid = {
      ...report,
      findings: report.findings.map((finding) => ({
        ...finding,
        // SAFETY: deliberately invalid confidence exercises whitelist rejection.
        confidence: "__proto__" as never,
      })),
    };

    expect(() => summarizeTaint(invalid)).toThrow(TypeError);

    const summary = summarizeTaint(report);

    expect(Object.keys(summary.confidence).sort()).toEqual([
      "high",
      "low",
      "medium",
    ]);
    expect(Number.isNaN(summary.confidence.high)).toBe(false);
  });

  it("requires maxCalls to be a strict positive integer", () => {
    const fixture = buildFixture("f(); g();");

    for (const maxCalls of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() => buildCallGraph(fixture, { maxCalls })).toThrow(
        /positive integer/
      );
    }
  });

  it("records a limitation for dangling call target function ids", () => {
    const fixture = buildFixture("function f() {} f();");
    const ir = buildProgramIR(fixture);
    const corrupted = {
      ...ir,
      ops: ir.ops.map((op) =>
        op.targets.length > 0 ? { ...op, targets: ["fn999"] } : op
      ),
    };
    const graph = buildCallGraph(fixture, { ir: corrupted });

    expect(graph.complete).toBe(false);
    expect(graph.limitations).toContain("dangling-target");
    expect(graph.edges.some((edge) => edge.callee === "fn999")).toBe(false);
  });
});
