import { parse, parseExpression } from "@babel/parser";
import traverseModule from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { buildProgramCFG, outgoingOfKind } from "@cj/analysis/cfg.js";
import type { FunctionCFG } from "@cj/analysis/cfg.js";
import { buildDataFlow } from "@cj/analysis/dataflow.js";
import {
  classifyExpressionEffects,
  isPureExpression,
} from "@cj/analysis/effect-model.js";
import { pointOf } from "@cj/analysis/ir-cfg.js";
import { addOp } from "@cj/analysis/ir-core.js";
import type { IROp, ModuleIR } from "@cj/analysis/ir-core.js";
import { runDataflow } from "@cj/analysis/ir-dataflow.js";
import { verifyModule } from "@cj/analysis/ir-verify.js";
import { buildModuleIR } from "@cj/analysis/ir.js";
import { constantOf } from "@cj/analysis/lattice.js";
import { createBindingTable } from "@cj/analysis/references.js";
import { analyzeTaint } from "@cj/analysis/taint.js";
import { describe, expect, it } from "vitest";

import { buildFixture, findFunction } from "./helpers.js";

const traverse = traverseModule;

function requireValue<T>(value: T | null | undefined, description = "value") {
  if (value == null) {
    throw new Error(`missing ${description}`);
  }

  return value;
}

function parseModule(
  code: string,
  parserOptions: Parameters<typeof parse>[1] = {}
) {
  const ast = parse(code, { sourceType: "unambiguous", ...parserOptions });
  let programPath: NodePath<t.Program> | null = null;

  traverse(ast, {
    Program(path: NodePath<t.Program>) {
      programPath = path;
      path.stop();
    },
  });

  return requireValue(programPath, "Program path");
}

function lower(code: string, parserOptions: Parameters<typeof parse>[1] = {}) {
  const programPath = parseModule(code, parserOptions);

  return buildModuleIR(programPath, { table: createBindingTable() });
}

function analyzeIR(
  code: string,
  parserOptions: Parameters<typeof parse>[1] = {}
) {
  const module = lower(code, parserOptions);
  const flow = runDataflow(module);

  return { module, flow };
}

function lastRead(module: ModuleIR, name: string) {
  const op = module.ops
    .filter(
      (entry) =>
        entry.name === "jsir.identifier" && entry.attributes.name === name
    )
    .at(-1);

  return requireValue(op, `read of ${name}`);
}

function constantAt(
  flow: ReturnType<typeof runDataflow>,
  op: Pick<IROp, "id">
) {
  return constantOf(flow.values.get(op.id));
}

function runTaint(
  code: string,
  options: NonNullable<Parameters<typeof analyzeTaint>[1]> = {},
  sourceType: "script" | "module" = "script"
) {
  const fixture = buildFixture(code, { sourceType });
  const report = analyzeTaint(fixture.program, options);

  return { fixture, report };
}

function callGraphFor(
  fixture: ReturnType<typeof buildFixture>,
  calleeName: string
) {
  const { program } = fixture;
  const callee = requireValue(
    fixture.functions.find(
      (cfg) => cfg.kind === "function" && cfg.name === calleeName
    ),
    `${calleeName} CFG`
  );
  const call = requireValue(
    fixture
      .referencesFor(program)
      .calls.find((entry) => entry.name === calleeName),
    `${calleeName} call`
  );

  return {
    functions: [
      { id: program.id, cfg: program },
      { id: callee.id, cfg: callee },
    ],
    calls: [{ id: "c1", nodeId: call.nodeId, name: calleeName }],
    edges: [{ caller: program.id, callee: callee.id, callId: "c1" }],
  };
}

function codeOf(module: ModuleIR) {
  return verifyModule(module).map((entry) => entry.code);
}

describe("wave6 cfg switch completion", () => {
  it("routes default after evaluating later case tests", () => {
    const fixture = buildFixture(`
      function f(x) {
        switch (x) {
          default: return 1;
          case 1: return 2;
        }
      }
    `);
    const cfg = requireValue(findFunction(fixture.functions, "f"), "f CFG");
    const caseTest = requireValue(
      cfg.nodes.find(
        (node) => node.kind === "test" && t.isNumericLiteral(node.node)
      ),
      "case test"
    );
    const defaultCase = requireValue(
      cfg.nodes.find(
        (node) =>
          node.kind === "case" &&
          t.isSwitchCase(node.node) &&
          node.node.test == null
      ),
      "default case"
    );

    expect(
      outgoingOfKind(cfg, caseTest.id, "false").map((edge) => edge.to)
    ).toContain(defaultCase.id);
  });
});

describe("wave6 CJIR v2 completion and dataflow", () => {
  it("invalidates computed-key coercion captures after the key expression", () => {
    const { module, flow } = analyzeIR(`
      let x = 0;
      const k = { toString() { x = 2; return "m"; } };
      class C { [(x = 1, k)]() {} static y = x; }
      x;
    `);
    const read = lastRead(module, "x");

    expect(flow.converged).toBe(true);
    expect(constantAt(flow, read).ok).toBe(false);
  });

  it("keeps var redeclaration without initializer from overwriting a value", () => {
    const { module, flow } = analyzeIR(`
      var x = 1;
      while (p) { var x; x; }
    `);
    const read = lastRead(module, "x");

    expect(constantAt(flow, read)).toEqual({ ok: true, value: 1 });
  });

  it("routes break through deep finally chains", () => {
    const { module, flow } = analyzeIR(`
      let a = 0, b = 0, c = 0, d = 0, e = 0, f = 0;
      do {
        try {
          try {
            try {
              try {
                try {
                  try { break; } finally { f = 1; }
                } finally { e = 1; }
              } finally { d = 1; }
            } finally { c = 1; }
          } finally { b = 1; }
        } finally { a = 1; }
      } while (false);
      a; b; c; d; e; f;
    `);

    expect(flow.converged).toBe(true);

    for (const name of ["a", "b", "c", "d", "e", "f"]) {
      const read = module.ops
        .filter(
          (entry) =>
            entry.name === "jsir.identifier" &&
            entry.attributes.name === name &&
            entry.attributes.scope === "lexical"
        )
        .at(-1);

      expect(constantAt(flow, requireValue(read, name)), name).toEqual({
        ok: true,
        value: 1,
      });
    }
  });

  it("falls back to the default visit budget for invalid maxVisits", () => {
    const { module } = analyzeIR("let x = 1; x;");
    const flow = runDataflow(module, { maxVisits: Number.NaN });

    expect(flow.converged).toBe(true);
  });

  it("runs computed-key coercion before static field initializers", () => {
    const { module, flow } = analyzeIR(`
      let x = 0;
      class A { static [(x = 1)] = (x = 2); }
      x;
    `);
    const read = lastRead(module, "x");

    expect(constantAt(flow, read)).toEqual({ ok: true, value: 2 });
  });

  it("routes coercion-boundary throws into catch handlers", () => {
    const { module, flow } = analyzeIR(
      "let x=0; try { const o = { [k]: 1 }; } catch (e) { x=1; } x;"
    );
    const boundary = requireValue(
      module.ops.find((op) => op.name === "jsir.coercion_boundary"),
      "coercion boundary"
    );
    const outgoing = flow.cfg.succ.get(pointOf(boundary)) ?? [];

    expect(outgoing).toHaveLength(2);
    expect(flow.converged).toBe(true);
    expect(constantAt(flow, lastRead(module, "x")).ok).toBe(false);
  });
});

describe("wave6 CJIR v2 verifier and dynamic scope", () => {
  it("rejects a value op in a stmt_or_ref position", () => {
    const module = lower(`for (x of xs) {}`);
    const loop = requireValue(
      module.ops.find((op) => op.name === "jsir.for_of_statement"),
      "for-of op"
    );
    const valueOp = addOp(module, {
      name: "jsir.identifier",
      block: null,
      attributes: { name: "x", binding: "global:x", scope: "lexical" },
      span: { start: 0, end: 0, line: 1, column: 0 },
      result: true,
    });
    const value = requireValue(valueOp.results[0], "identifier value");

    loop.segments.left = value;
    loop.operands = [value];

    expect(codeOf(module)).toContain("ir/ref-context");
  });

  it("rejects operands whose value id is not defined by the referenced op", () => {
    const module = lower(`let x = 1; x + 1;`);
    const binary = requireValue(
      module.ops.find((op) => op.name === "jsir.binary_expression"),
      "binary op"
    );
    const first = requireValue(binary.operands[0], "left operand");

    binary.operands[0] = { id: 999_999, def: first.def };

    expect(codeOf(module)).toContain("ir/operand-dangling");
  });

  it("rejects AST nodes nested inside attributes", () => {
    const module = lower(`x;`);
    const identifier = requireValue(
      module.ops.find((op) => op.name === "jsir.identifier"),
      "identifier op"
    );

    identifier.attributes.nested = {
      node: { type: "Identifier", name: "x" },
    };

    expect(codeOf(module)).toContain("ir/attribute-node");
  });

  it("marks indirect and optional eval as dynamic scope", () => {
    for (const code of [
      `(0, eval)("x");`,
      `eval?.("x");`,
      `window["eval"]("x");`,
      `new window.Function("return 1");`,
    ]) {
      const module = lower(code);

      expect(module.dynamicScope, code).toBe(true);
      expect(verifyModule(module), code).toEqual([]);
    }

    expect(lower(`x;`).dynamicScope).toBe(false);
  });
});

describe("wave6 effect model coercion and import options", () => {
  const effects = (code: string) =>
    classifyExpressionEffects(parseExpression(code));

  it("keeps syntactic object coercions as user-code calls", () => {
    expect(effects("a + { valueOf() { return 1; } }")).toContain("call");
    expect(effects("+{ valueOf() { return 1; } }")).toContain("call");
    expect(effects("`${{ toString() { return 'x'; } }}`")).toContain("call");
    expect(effects("o[{ toString() { return 'k'; } }]")).toContain("call");
    expect(effects("a === b")).not.toContain("call");
    expect(effects('o["k"]')).not.toContain("call");
    expect(effects("1 + 2")).toEqual(["none"]);
  });

  it("walks import expression options", () => {
    const observed = effects("import(src, f())");

    expect(observed).toContain("call");
    expect(observed).toContain("async");
    expect(isPureExpression(parseExpression("import(src)"))).toBe(false);
  });

  it("treats await of unknown values as a user-code boundary", () => {
    const observed = classifyExpressionEffects(
      parseExpression("await p", { sourceType: "module" })
    );

    expect(observed).toContain("async");
    expect(observed).toContain("call");
  });
});

describe("wave6 dataflow dynamic constructs", () => {
  it("falls back to the default solver budget for invalid maxIterations", () => {
    const fixture = buildFixture("function f() { let x = 1; return x; }");
    const cfg = requireValue(findFunction(fixture.functions, "f"), "f CFG");
    const references = fixture.referencesFor(cfg);
    const report = buildDataFlow(cfg, {
      references,
      maxIterations: Number.NaN,
    });

    expect(report.converged).toBe(true);
  });

  it("fails closed on indirect eval, Function members and class keys", () => {
    const cases = [
      [`function f() { let x = 1; (0, eval)("x = 2"); return x; }`, "eval"],
      [
        `function f() { let x = 1; new window.Function("x = 2")(); return x; }`,
        "Function",
      ],
      [
        `function f() { let x = 1; class C { [eval("1")]() {} } return x; }`,
        "eval",
      ],
      [
        `function f() { let x = 1; function g() { eval("x = 2"); } return x; }`,
        "eval",
      ],
    ] as const;

    for (const [code, text] of cases) {
      const fixture = buildFixture(code);
      const cfg = requireValue(findFunction(fixture.functions, "f"), "f CFG");
      const references = fixture.referencesFor(cfg);
      const report = buildDataFlow(cfg, { references });

      expect(report.complete, code).toBe(false);
      expect(
        report.limitations.some((entry) => entry.includes(text)),
        code
      ).toBe(true);
    }
  });
});

describe("wave6 taint ordering and coverage", () => {
  it("tracks same-statement sequence order both ways", () => {
    const sourceBeforeSink = runTaint(
      "let x; x = document.cookie, eval(x);"
    ).report;
    const sinkBeforeSource = runTaint(
      "let x; eval(x), x = document.cookie;"
    ).report;
    const overwrittenBeforeSink = runTaint(
      "let x = document.cookie; x = 'safe', eval(x);"
    ).report;
    const sinkBeforeOverwrite = runTaint(
      "let x = document.cookie; eval(x), x = 'safe';"
    ).report;

    expect(sourceBeforeSink.findings).toHaveLength(1);
    expect(sinkBeforeSource.findings).toEqual([]);
    expect(overwrittenBeforeSink.findings).toEqual([]);
    expect(sinkBeforeOverwrite.findings).toHaveLength(1);
  });

  it("keeps compound assignment old value before RHS effects", () => {
    const { report } = runTaint(
      "let x = document.cookie; x += (x = 'safe'); eval(x);"
    );

    expect(report.findings).toHaveLength(1);
  });

  it("evaluates member assignment target effects only once", () => {
    const { report } = runTaint(
      "let x; (x = 'safe').y = (x = document.cookie); eval(x);"
    );

    expect(report.findings).toHaveLength(1);
  });

  it("orders tagged template tag before substitutions", () => {
    const { report } = runTaint("let x; (x = document.cookie)`${eval(x)}`;");

    expect(report.findings).toHaveLength(1);
  });

  it("reports write sinks in evaluation order", () => {
    const taintedFirst = runTaint(
      "const el = {}; el.innerHTML = document.cookie, el.innerHTML = 'safe';"
    ).report;
    const cleanFirst = runTaint(
      "const el = {}; el.innerHTML = 'safe', el.innerHTML = document.cookie;"
    ).report;

    expect(taintedFirst.findings).toHaveLength(1);
    expect(cleanFirst.findings).toHaveLength(1);
  });

  it("evaluates class computed keys and static blocks", () => {
    const key = runTaint(
      "let x; class C { [(x = document.cookie)]() {} } eval(x);"
    ).report;
    const block = runTaint(
      "let x; class C { static { x = document.cookie; } } eval(x);"
    ).report;
    const expression = runTaint(
      "let x; const C = class { static { x = document.cookie; } }; eval(x);"
    ).report;

    expect(key.findings).toHaveLength(1);
    expect(block.findings).toHaveLength(1);
    expect(expression.findings).toHaveLength(1);
  });

  it("routes implicit try-body completions into catch state", () => {
    const { report } = runTaint(
      "let x; try { x = document.cookie; foo(); } catch (e) { eval(x); }"
    );

    expect(report.findings).toHaveLength(1);
  });

  it("evaluates arrow implicit return expressions", () => {
    const fixture = buildFixture("const f = () => (x = document.cookie);");
    const arrow = requireValue(
      findFunction(fixture.functions, null),
      "arrow CFG"
    );
    const report = analyzeTaint(arrow);
    const entry = [...report.stateAtExit.entries()].find(([key]) =>
      key.startsWith("global:x")
    );

    expect(entry).toBeTruthy();
    expect(requireValue(entry)[1].sources.size).toBeGreaterThan(0);
  });

  it("evaluates exported declarations and default expressions", () => {
    const { report } = runTaint(
      "export const value = document.cookie; export default eval(value);",
      {},
      "module"
    );

    expect(report.findings).toHaveLength(1);
    expect(requireValue(report.findings[0]).sink.name).toBe("eval");
  });

  it("fails closed for constructor-based Function construction", () => {
    const { report } = runTaint(
      "const value = document.cookie; const build = (() => {}).constructor(value); build();"
    );

    expect(report.complete).toBe(false);
    expect(report.limitations).toContain("function-constructor");
  });

  it("does not crash on an edge without a matching call descriptor", () => {
    const fixture = buildFixture(`
      function writeIt(v) { document.write(v); }
      writeIt(document.cookie);
    `);
    const callee = requireValue(
      findFunction(fixture.functions, "writeIt"),
      "writeIt CFG"
    );
    const report = analyzeTaint(fixture.program, {
      callGraph: {
        functions: [
          { id: fixture.program.id, cfg: fixture.program },
          { id: callee.id, cfg: callee },
        ],
        calls: [],
        edges: [
          { caller: fixture.program.id, callee: callee.id, callId: 99_999 },
        ],
      },
    });

    expect(Array.isArray(report.findings)).toBe(true);
  });

  it("does not seed callees from sources that occur later in the statement", () => {
    const fixture = buildFixture(`
      function writeIt(v) { document.write(v); }
      writeIt(x), x = document.cookie;
    `);
    const callGraph = callGraphFor(fixture, "writeIt");
    const report = analyzeTaint(fixture.program, { callGraph });

    expect(report.findings).toEqual([]);
  });

  it("seeds callees from arguments evaluated earlier in the statement", () => {
    const fixture = buildFixture(`
      function writeIt(v) { document.write(v); }
      x = document.cookie, writeIt(x);
    `);
    const callGraph = callGraphFor(fixture, "writeIt");
    const report = analyzeTaint(fixture.program, { callGraph });

    expect(report.findings).toHaveLength(1);
  });
});

describe("wave6 cfg reachability sanity", () => {
  it("keeps switch default reachable from a single statement", () => {
    const fixture = buildFixture(`
      function f(x) { switch (x) { default: return 1; } }
    `);
    const cfg = requireValue(findFunction(fixture.functions, "f"), "f CFG");
    const defaultCase = requireValue(
      cfg.nodes.find(
        (node) =>
          node.kind === "case" &&
          t.isSwitchCase(node.node) &&
          node.node.test == null
      ),
      "default case"
    );

    expect(cfg.reachable.has(defaultCase.id)).toBe(true);
  });
});

// Keep direct buildProgramCFG import exercised for CFG-level routing checks.
function buildProgram(code: string) {
  const programPath = parseModule(code);
  return buildProgramCFG(programPath);
}

describe("wave6 cfg entry sanity", () => {
  it("keeps empty programs buildable", () => {
    const result = buildProgram("");

    expect(result.program.kind).toBe("program");
  });
});

// Reference pointOf import via a tiny assertion to keep IR point naming stable.
describe("wave6 ir point naming", () => {
  it("keeps deterministic point names", () => {
    const module = lower("x;");
    const identifier = requireValue(
      module.ops.find((op) => op.name === "jsir.identifier"),
      "identifier"
    );

    expect(pointOf(identifier)).toBe(`n${identifier.id}`);
  });
});

function assertReachable(cfg: FunctionCFG, nodeId: number) {
  expect(cfg.reachable.has(nodeId)).toBe(true);
}

describe("wave6 cfg helper acceptance", () => {
  it("marks the function entry reachable", () => {
    const fixture = buildFixture("function f() {}");
    const cfg = requireValue(findFunction(fixture.functions, "f"), "f CFG");

    assertReachable(cfg, cfg.entry);
  });
});
