import { analyzeProgram } from "@cj/analysis";
import {
  analyzeTaint,
  createTaintSpec,
  summarizeTaint,
} from "@cj/analysis/taint.js";
import { describe, expect, it } from "vitest";

import { requireValue } from "./fixtures.js";
import { buildFixture } from "./helpers.js";

/** 在 fixture 的 Program CFG 上运行污点分析。 */
function run(
  code: string,
  options: NonNullable<Parameters<typeof analyzeTaint>[1]> = {}
) {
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

    const finding = requireValue(report.findings[0], "finding");

    expect(finding.code).toBe("tainted-flow");
    expect(finding.source.accessPath).toBe("global:document.cookie");
    expect(finding.sink.name).toBe("eval");
    expect(finding.sink.argumentIndex).toBe(0);
    expect(finding.confidence).toBe("high");
    expect(requireValue(finding.trace[0], "first trace step").kind).toBe(
      "source"
    );
    expect(requireValue(finding.trace.at(-1), "last trace step").kind).toBe(
      "sink"
    );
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
    expect(requireValue(report.findings[0], "finding").sink.name).toBe(
      "innerHTML"
    );
    expect(requireValue(report.findings[0], "finding").source.accessPath).toBe(
      "global:document.cookie"
    );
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
    expect(
      requireValue(report.findings[0], "finding").sink.nodeId
    ).toBeGreaterThan(0);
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
    expect(requireValue(report.findings[0], "finding").sink.name).toBe(
      "mySink"
    );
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
    expect(requireValue(report.findings[0], "finding").sink.name).toBe(
      "*.innerHTML"
    );
    expect(requireValue(report.findings[0], "finding").source.accessPath).toBe(
      "global:location.href"
    );
  });

  it("keeps taint through unknown calls and downgrades confidence", () => {
    const { report } = run(
      "const value = document.cookie; const output = mystery(value); document.write(output);"
    );

    expect(report.findings).toHaveLength(1);
    expect(requireValue(report.findings[0], "finding").confidence).toBe(
      "medium"
    );
  });

  it("deduplicates repeated sources and produces deterministic output", () => {
    const code =
      "const value = document.cookie; document.write(value || value);";

    const first = run(code).report;
    const second = run(code).report;

    expect(first.findings).toHaveLength(1);
    expect(summarizeTaint(first)).toEqual(summarizeTaint(second));
    expect(
      requireValue(first.findings[0], "finding").trace.map((step) => step.kind)
    ).toEqual(["source", "sink"]);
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
    const finding = requireValue(report.findings[0], "finding");

    expect(requireValue(finding.trace[0], "first trace step")).toMatchObject({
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

    const calleeCfg = requireValue(callee, "writeIt CFG");

    const { calls } = fixture.referencesFor(program);
    const call = calls.find((entry) => entry.name === "writeIt");

    expect(call).toBeTruthy();

    const writeItCall = requireValue(call, "writeIt call");

    const callGraph = {
      functions: [
        { id: program.id, cfgId: program.id, cfg: program },
        { id: calleeCfg.id, cfgId: calleeCfg.id, cfg: calleeCfg },
      ],
      calls: [{ id: "c1", nodeId: writeItCall.nodeId, name: "writeIt" }],
      edges: [{ caller: program.id, callee: calleeCfg.id, callId: "c1" }],
    };

    const report = analyzeTaint(program, { callGraph });

    expect(report.findings).toHaveLength(1);
    expect(requireValue(report.findings[0], "finding").sink.name).toBe(
      "document.write"
    );
    expect(requireValue(report.findings[0], "finding").source.accessPath).toBe(
      "global:document.cookie"
    );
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

    const midCfg = requireValue(mid, "mid CFG");
    const sinkCfg = requireValue(sink, "sink CFG");

    const callMid = fixture
      .referencesFor(program)
      .calls.find((call) => call.name === "mid");

    const callSink = fixture
      .referencesFor(midCfg)
      .calls.find((call) => call.name === "sink");

    expect(callMid).toBeDefined();
    expect(callSink).toBeDefined();

    const midCall = requireValue(callMid, "mid call");
    const sinkCall = requireValue(callSink, "sink call");

    const callGraph = {
      functions: [
        { id: program.id, cfg: program },
        { id: midCfg.id, cfg: midCfg },
        { id: sinkCfg.id, cfg: sinkCfg },
      ],
      calls: [
        { id: "c1", nodeId: midCall.nodeId, name: "mid" },
        { id: "c2", nodeId: sinkCall.nodeId, name: "sink" },
      ],
      edges: [
        { caller: program.id, callee: midCfg.id, callId: "c1" },
        { caller: midCfg.id, callee: sinkCfg.id, callId: "c2" },
      ],
    };

    const report = analyzeTaint(program, { callGraph });

    const flow = report.findings.find(
      (finding) => finding.sink.name === "eval"
    );

    expect(flow).toBeTruthy();

    const observed = requireValue(flow, "taint flow");

    expect(observed.source.accessPath).toBe("global:document.cookie");
  });

  it("propagates zero-parameter return sources through the generated call graph", () => {
    const report = analyzeProgram(
      [
        "function g() { return document.cookie; }",
        "function f() { return g(); }",
        "document.write(f());",
      ].join("\n")
    );

    if (!report.taint) {
      throw new Error("expected a taint report");
    }

    const flow = report.taint.findings.find(
      (finding) => finding.code === "tainted-flow"
    );

    expect(flow).toBeTruthy();

    const observed = requireValue(flow, "taint flow");

    expect(requireValue(observed.sink, "sink").name).toBe("document.write");
    expect(requireValue(observed.source, "source").accessPath).toContain(
      "document.cookie"
    );
  });

  it("propagates taint from a method receiver", () => {
    const { report } = run("const s = document.cookie; eval(s.trim());");

    const flow = report.findings.find(
      (finding) => finding.sink.name === "eval"
    );

    expect(flow).toBeTruthy();
    expect(requireValue(flow, "taint flow").source.accessPath).toContain(
      "document.cookie"
    );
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

    const entry = requireValue(state, "exit state");

    expect(entry.sources).toHaveLength(1);
    expect(entry.unknown).toBe(false);
    expect(entry.sanitized).toBe(false);
  });
});

describe("taint side-effect and fail-closed coverage", () => {
  it.each([
    ['"search"', 1],
    ["0", 1],
    ['"hash"', 0],
    ["1", 0],
    ["[search]", 0],
  ] as const)(
    "matches destructured key %s against exact sources",
    (key, count) => {
      const { report } = run(
        `const { ${key}: input } = location; eval(input);`,
        {
          sources: ["location.search", "location.0"],
        }
      );

      expect(report.findings).toHaveLength(count);
    }
  );

  it("propagates taint through destructuring defaults", () => {
    const object = run(
      "const { value = document.cookie } = {}; eval(value);"
    ).report;
    const array = run(
      "const [ value = document.cookie ] = []; eval(value);"
    ).report;

    expect(object.findings).toHaveLength(1);
    expect(
      requireValue(object.findings[0], "object default finding").source
        .accessPath
    ).toContain("document.cookie");
    expect(array.findings).toHaveLength(1);
  });

  it("captures sources in computed member / object keys and callee keys", () => {
    const assignment = run(
      [
        "let slot;",
        "const box = {};",
        "box[(slot = document.cookie, 'value')] = 1;",
        "eval(slot);",
      ].join("\n")
    ).report;
    const objectKey = run(
      [
        "let slot;",
        "const box = { [(slot = document.cookie, 'a')]: 1 };",
        "eval(slot);",
      ].join("\n")
    ).report;
    const calleeKey = run(
      [
        "let slot;",
        "const fn = () => {};",
        "fn[(slot = document.cookie, 'call')]();",
        "eval(slot);",
      ].join("\n")
    ).report;

    expect(assignment.findings).toHaveLength(1);
    expect(objectKey.findings).toHaveLength(1);
    expect(calleeKey.findings).toHaveLength(1);
  });

  it("evaluates assignment target receiver before computed key", () => {
    const options = { sources: ["userInput"], sinks: ["sink"] };
    const receiverFirst = run(
      [
        "let o, x;",
        "(o = 'clean', x = 'clean', o)[x = userInput] = 1;",
        "sink(x);",
      ].join("\n"),
      options
    ).report;
    const keyFirst = run(
      [
        "let o, x;",
        "(o = x = userInput, o)[x = 'clean'] = 1;",
        "sink(x);",
      ].join("\n"),
      options
    ).report;

    expect(receiverFirst.findings).toHaveLength(1);
    expect(keyFirst.findings).toEqual([]);
  });

  it("evaluates member chain keys inner to outer", () => {
    const options = { sources: ["userInput"], sinks: ["sink"] };
    const innerFirst = run(
      [
        "let x;",
        "const o = {};",
        "const v = o[x = 'inner'][x = userInput];",
        "sink(x);",
      ].join("\n"),
      options
    ).report;
    const outerLast = run(
      [
        "let x;",
        "const o = {};",
        "const v = o[x = userInput][x = 'clean'];",
        "sink(x);",
      ].join("\n"),
      options
    ).report;

    expect(innerFirst.findings).toHaveLength(1);
    expect(outerLast.findings).toEqual([]);
  });

  it("does not taint clean defaults or clean computed keys", () => {
    const { report } = run(
      [
        "let slot;",
        "const { value = 'safe' } = {};",
        "const box = { [(slot = 'safe', 'k')]: value };",
        "const { clean = encodeURIComponent(document.cookie) } = {};",
        "eval(value);",
        "eval(slot);",
        "eval(clean);",
        "eval(box);",
      ].join("\n")
    );

    expect(report.findings).toEqual([]);
  });

  it("fails closed for indirect eval and Function constructors", () => {
    const indirect = run(
      "const value = document.cookie; window.eval(value);"
    ).report;
    const constructorReport = run(
      "const value = document.cookie; const build = Function(value); build();"
    ).report;
    const shadowed = run(
      [
        "function Function(input) { return input; }",
        "const value = document.cookie;",
        "const passthrough = Function(value);",
        "eval(passthrough);",
      ].join("\n")
    ).report;

    expect(indirect.findings).toHaveLength(1);
    expect(indirect.complete).toBe(false);
    expect(indirect.limitations).toContain("indirect-eval");
    expect(constructorReport.complete).toBe(false);
    expect(constructorReport.limitations).toContain("function-constructor");
    expect(shadowed.limitations).not.toContain("function-constructor");
  });

  it("fails closed when closures capture bindings or functions use arguments", () => {
    const closure = run(
      [
        "function outer() {",
        "  const captured = document.cookie;",
        "  function inner() { eval(captured); }",
        "  return inner;",
        "}",
      ].join("\n")
    ).report;
    const globalRead = run(
      "function read() { return document.cookie; } eval(document.cookie);"
    ).report;

    expect(closure.complete).toBe(false);
    expect(closure.limitations).toContain("closure-capture-not-modeled");
    expect(globalRead.limitations).not.toContain("closure-capture-not-modeled");

    const fixture = buildFixture(
      [
        "function readsArguments() { eval(arguments[0]); }",
        "function plain(input) { eval(input); }",
      ].join("\n")
    );
    const withArguments = requireValue(
      fixture.functions.find((cfg) => cfg.name === "readsArguments"),
      "readsArguments CFG"
    );
    const withoutArguments = requireValue(
      fixture.functions.find((cfg) => cfg.name === "plain"),
      "plain CFG"
    );
    const argumentsReport = analyzeTaint(withArguments, {
      sources: ["userInput"],
      sinks: ["eval"],
    });
    const plainReport = analyzeTaint(withoutArguments, {
      sources: ["userInput"],
      sinks: ["eval"],
    });

    expect(argumentsReport.complete).toBe(false);
    expect(argumentsReport.limitations).toContain("arguments-not-modeled");
    expect(plainReport.limitations).not.toContain("arguments-not-modeled");
  });

  it("reports destructured writes to write-only sinks and ignores clean ones", () => {
    const object = run(
      "const el = {}; const obj = { h: document.cookie }; ({ h: el.innerHTML } = obj);"
    ).report;
    const array = run(
      "const el = {}; const obj = [document.cookie]; [el.innerHTML] = obj;"
    ).report;
    const fallback = run(
      "const el = {}; ({ h: el.innerHTML = document.cookie } = {});"
    ).report;
    const clean = run(
      "const el = {}; ({ h: el.innerHTML } = { h: encodeURIComponent(document.cookie) });"
    ).report;

    expect(object.findings).toHaveLength(1);
    expect(requireValue(object.findings[0], "object finding").sink.name).toBe(
      "innerHTML"
    );
    expect(array.findings).toHaveLength(1);
    expect(fallback.findings).toHaveLength(1);
    expect(clean.findings).toEqual([]);
  });

  it("merges branch state for conditional and logical expression writes", () => {
    const conditional = run(
      "let x; const c = flag; c ? (x = document.cookie) : (x = 'safe'); eval(x);"
    ).report;
    const reversed = run(
      "let x; const c = flag; c ? (x = 'safe') : (x = document.cookie); eval(x);"
    ).report;
    const logical = run(
      "let x; const c = flag; (x = document.cookie) && (x = 'safe'); eval(x);"
    ).report;
    const clean = run(
      [
        "let x;",
        "const c = flag;",
        "c ? (x = 'safe') : (x = encodeURIComponent(document.cookie));",
        "eval(x);",
      ].join("\n")
    ).report;

    expect(conditional.findings).toHaveLength(1);
    expect(reversed.findings).toHaveLength(1);
    expect(logical.findings).toHaveLength(1);
    expect(clean.findings).toEqual([]);
  });

  it("fails closed on interprocedural budgets and falls back on invalid ones", () => {
    const fixture = buildFixture(
      [
        "function sinkIt(v) { document.write(v); }",
        "function mid(v) { sinkIt(v); }",
        "mid(document.cookie);",
      ].join("\n")
    );
    const { program } = fixture;
    const mid = requireValue(
      fixture.functions.find((cfg) => cfg.name === "mid"),
      "mid CFG"
    );
    const sinkIt = requireValue(
      fixture.functions.find((cfg) => cfg.name === "sinkIt"),
      "sinkIt CFG"
    );
    const callMid = requireValue(
      fixture.referencesFor(program).calls.find((call) => call.name === "mid"),
      "mid call"
    );
    const callSink = requireValue(
      fixture.referencesFor(mid).calls.find((call) => call.name === "sinkIt"),
      "sink call"
    );
    const callGraph = {
      functions: [
        { id: program.id, cfg: program },
        { id: mid.id, cfg: mid },
        { id: sinkIt.id, cfg: sinkIt },
      ],
      calls: [
        { id: "c1", nodeId: callMid.nodeId, name: "mid" },
        { id: "c2", nodeId: callSink.nodeId, name: "sinkIt" },
      ],
      edges: [
        { caller: program.id, callee: mid.id, callId: "c1" },
        { caller: mid.id, callee: sinkIt.id, callId: "c2" },
      ],
    };

    const exhausted = analyzeTaint(program, {
      callGraph,
      maxInterproceduralRounds: 1,
    });

    expect(exhausted.complete).toBe(false);
    expect(exhausted.converged).toBe(false);
    expect(exhausted.limitations).toContain("interprocedural-budget-exceeded");

    const fallback = analyzeTaint(program, {
      callGraph,
      maxInterproceduralRounds: Number.NaN,
      maxIterations: Number.NaN,
    });

    expect(fallback.converged).toBe(true);
    expect(fallback.limitations).not.toContain(
      "interprocedural-budget-exceeded"
    );
    expect(fallback.limitations).not.toContain("iteration-budget-exceeded");
    expect(fallback.findings).toHaveLength(1);
  });
});

describe("taint short-circuit and exported class coverage", () => {
  it("preserves taint when logical assignment may skip its right side", () => {
    for (const operator of ["&&=", "||=", "??="]) {
      const { report } = run(
        [
          "let x = document.cookie;",
          "let flag = 1;",
          `flag ${operator} (x = 'safe');`,
          "eval(x);",
        ].join("\n")
      );

      expect(report.findings, operator).toHaveLength(1);
    }

    const mayTaint = run(
      [
        "let x = 'safe';",
        "let flag = 1;",
        "flag ||= (x = document.cookie);",
        "eval(x);",
      ].join("\n")
    ).report;
    const sanitized = run(
      [
        "let x = 'safe';",
        "let flag = 1;",
        "flag ??= (x = encodeURIComponent(document.cookie));",
        "eval(x);",
      ].join("\n")
    ).report;
    const clean = run(
      [
        "let x = 'safe';",
        "let flag = 1;",
        "flag &&= (x = 'safe');",
        "flag ||= (x = 'safe');",
        "flag ??= (x = 'safe');",
        "eval(x);",
      ].join("\n")
    ).report;

    expect(mayTaint.findings).toHaveLength(1);
    expect(sanitized.findings).toEqual([]);
    expect(clean.findings).toEqual([]);
  });

  it("preserves taint when optional chains skip keys and arguments", () => {
    const optionalCall = run(
      [
        "const fn = null;",
        "let x = document.cookie;",
        "fn?.(x = 'safe');",
        "eval(x);",
      ].join("\n")
    ).report;
    const optionalKey = run(
      [
        "const target = null;",
        "let x = document.cookie;",
        "target?.[x = 'safe'];",
        "eval(x);",
      ].join("\n")
    ).report;
    const optionalMethod = run(
      [
        "const target = null;",
        "let x = document.cookie;",
        "target?.m(x = 'safe');",
        "eval(x);",
      ].join("\n")
    ).report;
    const dynamicKey = run(
      [
        "const getTarget = () => null;",
        "let x = document.cookie;",
        "getTarget()?.[x = 'safe'];",
        "eval(x);",
      ].join("\n")
    ).report;
    const chainKey = run(
      [
        "const target = null;",
        "let x = document.cookie;",
        "target?.m[x = 'safe'];",
        "eval(x);",
      ].join("\n")
    ).report;
    const calleeKey = run(
      [
        "const target = null;",
        "let x = document.cookie;",
        "target?.[x = 'safe']();",
        "eval(x);",
      ].join("\n")
    ).report;

    for (const report of [
      optionalCall,
      optionalKey,
      optionalMethod,
      dynamicKey,
      chainKey,
      calleeKey,
    ]) {
      expect(report.findings).toHaveLength(1);
    }

    const executedKey = run(
      [
        "const target = {};",
        "let x;",
        "target?.[x = document.cookie];",
        "eval(x);",
      ].join("\n")
    ).report;
    const parenthesizedKey = run(
      [
        "const target = null;",
        "let x = document.cookie;",
        "(target?.m)[x = 'safe'];",
        "eval(x);",
      ].join("\n")
    ).report;
    const clean = run(
      [
        "const fn = null;",
        "const target = null;",
        "let x = 'safe';",
        "fn?.(x = 'safe');",
        "target?.[x = 'safe'];",
        "target?.m(x = 'safe');",
        "eval(x);",
      ].join("\n")
    ).report;

    expect(executedKey.findings).toHaveLength(1);
    expect(parenthesizedKey.findings).toEqual([]);
    expect(clean.findings).toEqual([]);
  });

  it("evaluates exported class declarations and default classes", () => {
    const named = buildFixture(
      [
        "let x = 'safe';",
        "export class C {",
        "  [x = document.cookie]() {}",
        "  static { x = document.cookie; }",
        "}",
        "eval(x);",
      ].join("\n"),
      { sourceType: "module" }
    );
    const defaultClass = buildFixture(
      [
        "let x = 'safe';",
        "export default class {",
        "  static { x = document.cookie; }",
        "}",
        "eval(x);",
      ].join("\n"),
      { sourceType: "module" }
    );
    const clean = buildFixture(
      [
        "let x = 'safe';",
        "export class C {",
        "  static { x = encodeURIComponent(document.cookie); }",
        "}",
        "eval(x);",
      ].join("\n"),
      { sourceType: "module" }
    );

    expect(analyzeTaint(named.program).findings).toHaveLength(1);
    expect(analyzeTaint(defaultClass.program).findings).toHaveLength(1);
    expect(analyzeTaint(clean.program).findings).toEqual([]);
  });
});

describe("taint destructuring defaults and static-block control flow", () => {
  it("merges destructuring default side effects and target order", () => {
    const object = run(
      [
        "let x = document.cookie;",
        "({ y = (x = 'safe') } = { y: 1 });",
        "eval(x);",
      ].join("\n")
    ).report;
    const array = run(
      [
        "let x = document.cookie;",
        "const [ y = (x = 'safe') ] = [1];",
        "eval(x);",
      ].join("\n")
    ).report;
    const targetOrder = run(
      [
        "let x = 'safe';",
        "const box = {};",
        "[ box[(x = 'clean')] = (x = document.cookie) ] = [];",
        "eval(x);",
      ].join("\n")
    ).report;
    const clean = run(
      [
        "let x = 'safe';",
        "const box = {};",
        "[ box[(x = 'clean')] = (x = 'safe') ] = [];",
        "eval(x);",
      ].join("\n")
    ).report;

    expect(object.findings).toHaveLength(1);
    expect(array.findings).toHaveLength(1);
    expect(targetOrder.findings).toHaveLength(1);
    expect(clean.findings).toEqual([]);
  });

  it("merges static-block branch and loop states", () => {
    const ifSkip = run(
      [
        "let x = document.cookie;",
        "class C { static { if (flag) { x = 'safe'; } } }",
        "eval(x);",
      ].join("\n")
    ).report;
    const ifElse = run(
      [
        "let x = 'safe';",
        "class C { static { if (flag) { x = document.cookie; } else { x = 'safe'; } } }",
        "eval(x);",
      ].join("\n")
    ).report;
    const whileSkip = run(
      [
        "let x = document.cookie;",
        "class C { static { while (flag) { x = 'safe'; } } }",
        "eval(x);",
      ].join("\n")
    ).report;
    const doWhileOrder = run(
      [
        "let x = 'safe';",
        "class C { static { do { x = 'safe'; } while (x = document.cookie); } }",
        "eval(x);",
      ].join("\n")
    ).report;
    const forOf = run(
      [
        "let y = 'safe';",
        "class C { static { for (const x of document.cookie) { y = x; } } }",
        "eval(y);",
      ].join("\n")
    ).report;
    const forOfSkip = run(
      [
        "let y = document.cookie;",
        "class C { static { for (const x of []) { y = 'safe'; } } }",
        "eval(y);",
      ].join("\n")
    ).report;
    const clean = run(
      [
        "let x = 'safe';",
        "class C { static { if (flag) { x = 'safe'; } else { x = 'safe'; } } }",
        "eval(x);",
      ].join("\n")
    ).report;

    for (const report of [
      ifSkip,
      ifElse,
      whileSkip,
      doWhileOrder,
      forOf,
      forOfSkip,
    ]) {
      expect(report.findings).toHaveLength(1);
    }

    expect(clean.findings).toEqual([]);
  });

  it("merges static-block try and switch states", () => {
    const catchMaybe = run(
      [
        "let x = document.cookie;",
        "class C { static { try { maybeThrow(); } catch { x = 'safe'; } } }",
        "eval(x);",
      ].join("\n")
    ).report;
    const tryPartial = run(
      [
        "let x = document.cookie;",
        "class C { static { try { maybeThrow(); x = 'safe'; } catch {} } }",
        "eval(x);",
      ].join("\n")
    ).report;
    const finalizer = run(
      [
        "let x = document.cookie;",
        "class C { static { try { } finally { x = 'safe'; } } }",
        "eval(x);",
      ].join("\n")
    ).report;
    const switchSkip = run(
      [
        "let x = document.cookie;",
        "class C { static { switch (v) { case 1: x = 'safe'; } } }",
        "eval(x);",
      ].join("\n")
    ).report;
    const switchFallthrough = run(
      [
        "let x = 'safe';",
        "class C { static { switch (v) { case 1: x = document.cookie; case (x = 'safe'): eval(x); } } }",
      ].join("\n")
    ).report;
    const clean = run(
      [
        "let x = 'safe';",
        "class C { static { try { x = 'safe'; } catch { x = 'safe'; } switch (v) { case 1: x = 'safe'; } } }",
        "eval(x);",
      ].join("\n")
    ).report;

    expect(catchMaybe.findings).toHaveLength(1);
    expect(tryPartial.findings).toHaveLength(1);
    expect(finalizer.findings).toEqual([]);
    expect(switchSkip.findings).toHaveLength(1);
    expect(switchFallthrough.findings).toHaveLength(1);
    expect(clean.findings).toEqual([]);
  });
});
