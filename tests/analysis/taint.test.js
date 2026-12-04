import { describe, expect, it } from "vitest";

import { analyzeProgram } from "../../src/analysis/index.js";
import {
  analyzeTaint,
  createTaintSpec,
  summarizeTaint,
} from "../../src/analysis/taint.js";
import { buildFixture } from "./helpers.js";

/**
 * 在 fixture 的 Program CFG 上运行污点分析。
 *
 * @param {string} code
 * @param {object} [options]
 */
function run(code, options = {}) {
  const fixture = buildFixture(code);
  const report = analyzeTaint(fixture.program, options);

  return { fixture, report };
}

describe(createTaintSpec, () => {
  it("normalizes defaults deterministically", () => {
    const spec = createTaintSpec();
    expect(spec.sources).toContain("document.cookie");
    expect(spec.sources).toContain("location.*");
    expect(spec.sources).toContain("URLSearchParams");
    expect(spec.sinks).toContain("eval");
    expect(spec.sinks).toContain("innerHTML");
    expect(spec.sanitizers).toContain("encodeURIComponent");
    expect(spec.patternsArePrefixes).toBe(false);
  });

  it("lets callers override configured patterns", () => {
    const spec = createTaintSpec({
      sources: ["userInput"],
      sinks: new Set(["mySink"]),
      sanitizers: ["clean"],
      patternsArePrefixes: true,
    });

    expect(spec.sources).toEqual(["userInput"]);
    expect(spec.sinks).toEqual(["mySink"]);
    expect(spec.sanitizers).toEqual(["clean"]);
    expect(spec.patternsArePrefixes).toBe(true);
  });
});

describe(analyzeTaint, () => {
  it("reports a direct source to sink flow", () => {
    const { report } = run("const value = document.cookie; eval(value);");

    expect(report.findings).toHaveLength(1);
    const [finding] = report.findings;
    expect(finding.code).toBe("tainted-flow");
    expect(finding.source.accessPath).toBe("global:document.cookie");
    expect(finding.sink.name).toBe("eval");
    expect(finding.sink.argumentIndex).toBe(0);
    expect(finding.confidence).toBe("high");
    expect(finding.trace[0].kind).toBe("source");
    expect(finding.trace.at(-1).kind).toBe("sink");
  });

  it("fails closed on tagged-template sinks", () => {
    const { report } = run(
      "const value = document.cookie; document.write`${value}`;"
    );

    expect(report.findings).toEqual([]);
    expect(report.complete).toBe(false);
    expect(report.limitations).toContain("tagged-template-not-modeled");
  });

  it("reports nothing when the source never reaches the sink", () => {
    const { report } = run(
      "const value = document.cookie; const safe = 'ok'; document.write(safe);"
    );

    expect(report.findings).toEqual([]);
    expect(report.complete).toBe(false);
    expect(report.limitations).toContain("interprocedural-disabled");
  });

  it("clears the flow through a sanitizer", () => {
    const { report } = run(
      "const value = document.cookie; const clean = encodeURIComponent(value); document.write(clean);"
    );

    expect(report.findings).toEqual([]);
  });

  it("propagates through assignment chains and field paths", () => {
    const { report } = run(
      "const box = {}; box.value = document.cookie; document.body.innerHTML = box.value;"
    );

    expect(report.findings).toHaveLength(1);
    expect(report.findings[0].sink.name).toBe("innerHTML");
    expect(report.findings[0].source.accessPath).toBe("global:document.cookie");
  });

  it("taints a sink at a branch merge when either branch is tainted", () => {
    const { report } = run(
      [
        "const box = {};",
        "if (flag) { box.value = document.cookie; } else { box.value = 'safe'; }",
        "document.body.innerHTML = box.value;",
      ].join("\n")
    );

    expect(report.findings).toHaveLength(1);
    expect(report.findings[0].sink.nodeId).toBeGreaterThan(0);
  });

  it("supports custom sources, sinks and sanitizers", () => {
    const { report } = run(
      [
        "const raw = userInput;",
        "const trust = mySanitizer(raw);",
        "mySink(raw);",
        "mySink(trust);",
      ].join("\n"),
      {
        sources: ["userInput"],
        sinks: ["mySink"],
        sanitizers: ["mySanitizer"],
      }
    );

    expect(report.findings).toHaveLength(1);
    expect(report.findings[0].sink.name).toBe("mySink");
  });

  it("matches segment wildcards for fields and receivers", () => {
    const { report } = run(
      [
        "const el = {};",
        "const fromLocation = location.href;",
        "el.innerHTML = fromLocation;",
      ].join("\n"),
      { sinks: ["*.innerHTML"] }
    );

    expect(report.findings).toHaveLength(1);
    expect(report.findings[0].sink.name).toBe("*.innerHTML");
    expect(report.findings[0].source.accessPath).toBe("global:location.href");
  });

  it("keeps taint through unknown calls and downgrades confidence", () => {
    const { report } = run(
      "const value = document.cookie; const output = mystery(value); document.write(output);"
    );

    expect(report.findings).toHaveLength(1);
    expect(report.findings[0].confidence).toBe("medium");
  });

  it("deduplicates repeated sources and produces deterministic output", () => {
    const code =
      "const value = document.cookie; document.write(value || value);";

    const first = run(code).report;
    const second = run(code).report;

    expect(first.findings).toHaveLength(1);
    expect(summarizeTaint(first)).toEqual(summarizeTaint(second));
    expect(first.findings[0].trace.map((step) => step.kind)).toEqual([
      "source",
      "sink",
    ]);
  });

  it("sorts findings by sink node then source id", () => {
    const { report } = run(
      [
        "const a = document.cookie;",
        "const b = location.href;",
        "document.write(a);",
        "document.write(b);",
      ].join("\n")
    );

    expect(report.findings).toHaveLength(2);
    const sinkIds = report.findings.map((finding) => finding.sink.nodeId);
    expect(sinkIds).toEqual([...sinkIds].sort((left, right) => left - right));
  });

  it("includes source and sink node ids in the trace", () => {
    const { report } = run("const value = document.cookie; eval(value);");
    const [finding] = report.findings;

    expect(finding.trace[0]).toMatchObject({
      kind: "source",
      nodeId: finding.source.nodeId,
    });
    expect(finding.trace.at(-1)).toMatchObject({
      kind: "sink",
      nodeId: finding.sink.nodeId,
    });
    expect(finding.trace.length).toBeGreaterThanOrEqual(2);
  });

  it("marks direct eval as incomplete while still reporting flows", () => {
    const { report } = run("const value = document.cookie; eval(value);");

    expect(report.complete).toBe(false);
    expect(report.limitations).toContain("direct-eval");
    expect(report.findings).toHaveLength(1);
  });

  it("never marks a sanitized result as tainted even when its argument is tainted", () => {
    const { report } = run(
      "const value = document.cookie; const safe = Number(value); eval(safe);"
    );

    expect(report.findings).toEqual([]);
  });

  it("survives a missing or partial call graph without crashing", () => {
    const { report } = run("const value = userInput; sink(value);", {
      sources: ["userInput"],
      sinks: ["sink"],
      callGraph: {},
    });

    expect(Array.isArray(report.findings)).toBe(true);
    expect(report.findings).toHaveLength(1);
    expect(report.complete).toBe(false);
    expect(report.limitations).toContain("interprocedural-incomplete");
  });

  it("propagates a tainted call-site argument to a sink inside the callee", () => {
    const fixture = buildFixture(
      [
        "function writeIt(p) { document.write(p); }",
        "writeIt(document.cookie);",
      ].join("\n")
    );

    const { program } = fixture;

    const callee = fixture.functions.find(
      (cfg) => cfg.kind === "function" && cfg.name === "writeIt"
    );

    expect(callee).toBeTruthy();

    const { calls } = fixture.referencesFor(program);
    const call = calls.find((entry) => entry.name === "writeIt");
    expect(call).toBeTruthy();

    const callGraph = {
      functions: [
        { id: program.id, cfgId: program.id, cfg: program },
        { id: callee.id, cfgId: callee.id, cfg: callee },
      ],
      calls: [{ id: "c1", nodeId: call.nodeId, name: "writeIt" }],
      edges: [{ caller: program.id, callee: callee.id, callId: "c1" }],
    };

    const report = analyzeTaint(program, { callGraph });
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0].sink.name).toBe("document.write");
    expect(report.findings[0].source.accessPath).toBe("global:document.cookie");
  });

  it("propagates through a multi-hop call chain to a fixpoint", () => {
    const fixture = buildFixture(
      [
        "function sink(v) { eval(v); }",
        "function mid(v) { sink(v); }",
        "mid(document.cookie);",
      ].join("\n")
    );

    const { program } = fixture;

    const mid = fixture.functions.find(
      (cfg) => cfg.kind === "function" && cfg.name === "mid"
    );

    const sink = fixture.functions.find(
      (cfg) => cfg.kind === "function" && cfg.name === "sink"
    );

    expect(mid).toBeDefined();
    expect(sink).toBeDefined();

    const callMid = fixture
      .referencesFor(program)
      .calls.find((call) => call.name === "mid");

    const callSink = fixture
      .referencesFor(mid)
      .calls.find((call) => call.name === "sink");

    expect(callMid).toBeDefined();
    expect(callSink).toBeDefined();

    const callGraph = {
      functions: [
        { id: program.id, cfg: program },
        { id: mid.id, cfg: mid },
        { id: sink.id, cfg: sink },
      ],
      calls: [
        { id: "c1", nodeId: callMid.nodeId, name: "mid" },
        { id: "c2", nodeId: callSink.nodeId, name: "sink" },
      ],
      edges: [
        { caller: program.id, callee: mid.id, callId: "c1" },
        { caller: mid.id, callee: sink.id, callId: "c2" },
      ],
    };

    const report = analyzeTaint(program, { callGraph });

    const flow = report.findings.find(
      (finding) => finding.sink.name === "eval"
    );

    expect(flow).toBeTruthy();
    expect(flow.source.accessPath).toBe("global:document.cookie");
  });

  it("propagates zero-parameter return sources through the generated call graph", () => {
    const report = analyzeProgram(
      [
        "function g() { return document.cookie; }",
        "function f() { return g(); }",
        "document.write(f());",
      ].join("\n")
    );

    const flow = report.taint.findings.find(
      (finding) => finding.code === "tainted-flow"
    );

    expect(flow).toBeTruthy();
    expect(flow.sink.name).toBe("document.write");
    expect(flow.source.accessPath).toContain("document.cookie");
  });

  it("propagates taint from a method receiver", () => {
    const { report } = run("const s = document.cookie; eval(s.trim());");

    const flow = report.findings.find(
      (finding) => finding.sink.name === "eval"
    );

    expect(flow).toBeTruthy();
    expect(flow.source.accessPath).toContain("document.cookie");
  });

  it("fails closed when the supplied call graph is incomplete or has unresolved calls", () => {
    const { report } = run("const value = userInput; sink(value);", {
      sources: ["userInput"],
      sinks: ["sink"],
      callGraph: {
        functions: [],
        complete: false,
        unresolvedCalls: [{ id: "u1" }],
      },
    });

    expect(report.complete).toBe(false);
    expect(report.limitations).toContain("callgraph-incomplete");
    expect(report.limitations).toContain("unresolved-calls");
  });
});

describe(summarizeTaint, () => {
  it("produces a plain JSON-safe summary", () => {
    const { report } = run(
      "const value = document.cookie; document.write(value);"
    );

    const summary = summarizeTaint(report);

    expect(summary.findingCount).toBe(1);
    expect(summary.confidence.high).toBe(1);
    expect(summary.complete).toBe(false);
    expect(Array.isArray(summary.limitations)).toBe(true);
    expect(Array.isArray(summary.stateAtExit)).toBe(true);
    expect(() => JSON.stringify(summary)).not.toThrow();
  });

  it("serializes exit state deterministically", () => {
    const { report } = run(
      "const value = document.cookie; document.write(value);"
    );

    const summary = summarizeTaint(report);

    const state = summary.stateAtExit.find((entry) =>
      entry.accessPath.startsWith("value")
    );

    expect(state).toBeTruthy();
    expect(state.sources).toHaveLength(1);
    expect(state.unknown).toBe(false);
    expect(state.sanitized).toBe(false);
  });
});
