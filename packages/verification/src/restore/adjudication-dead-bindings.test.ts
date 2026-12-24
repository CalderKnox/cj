import generateModule from "@babel/generator";
import { parse } from "@babel/parser";
import type { ParserOptions } from "@babel/parser";
import traverseModule from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import type { Program } from "@babel/types";
import type {
  DecisionEntry,
  DecisionVerdict,
} from "@cj/restore/model/decision.js";
import { createStats, snapshotStats } from "@cj/restore/model/stats.js";
import { runDeadBindings } from "@cj/restore/transformer/declaration/dead-bindings.js";
import { describe, expect, it } from "vitest";

import { firstOf } from "./pass-fixtures.js";

const traverse = traverseModule;
const generate = generateModule;

const PASS = "deadBindings";
const KIND = "remove-binding";
const ACCEPT_CHECK = "unreferenced-binding-pure-init";

function resourceParserPlugins() {
  const plugins = ["explicitResourceManagement"];
  // SAFETY: Babel's installed parser supports this plugin even though its
  // published PluginConfig union lags the parser feature.
  return plugins as ParserOptions["plugins"];
}

interface Span {
  type: string;
  start: number | null | undefined;
  end: number | null | undefined;
}

interface ProgramPathHolder {
  programPath: NodePath<Program> | null;
}

interface RefusalCase {
  name: string;
  code: string;
  family: string;
  refusalCode: string;
  category: string;
  nodeType: string;
  span?: boolean;
  parserPlugins?: ParserOptions["plugins"];
}

function parseProgram(
  code: string,
  sourceType: ParserOptions["sourceType"] = "script",
  parserPlugins: ParserOptions["plugins"] = []
) {
  const ast = parse(code, { sourceType, plugins: parserPlugins });
  const holder: ProgramPathHolder = { programPath: null };

  traverse(ast, {
    Program(path) {
      holder.programPath = path;
      path.stop();
    },
  });

  const { programPath } = holder;

  if (programPath === null) {
    throw new Error("parse produced no Program path");
  }

  return { ast, programPath };
}

function runFixture(
  code: string,
  options: {
    sourceType?: ParserOptions["sourceType"];
    parserPlugins?: ParserOptions["plugins"];
  } = {}
) {
  const { ast, programPath } = parseProgram(
    code,
    options.sourceType,
    options.parserPlugins
  );

  const stats = createStats();

  runDeadBindings(programPath, stats);

  return { ast, stats, entries: stats.decisions.entries };
}

/** 收集原始 AST 中可能被记录的节点 span，用于验证决策锚点。 */
function collectSpans(code: string) {
  const { ast } = parseProgram(code);
  const spans: Span[] = [];

  traverse(ast, {
    enter(path) {
      const { type, start, end } = path.node;

      if (
        type === "Program" ||
        type === "FunctionDeclaration" ||
        type === "VariableDeclarator" ||
        type === "ClassDeclaration"
      ) {
        spans.push({ type, start, end });
      }
    },
  });

  return spans;
}

function entriesWith(
  entries: DecisionEntry[],
  verdict: DecisionVerdict,
  check: string
) {
  return entries.filter(
    (entry) => entry.verdict === verdict && entry.check === check
  );
}

function findByCode(entries: DecisionEntry[], code: string) {
  const entry = entries.find((candidate) => candidate.code === code);

  if (entry === undefined) {
    throw new Error(`missing decision ${code}`);
  }

  return entry;
}

function sliceSpan(code: string, entry: DecisionEntry) {
  return code.slice(entry.start ?? 0, entry.end ?? 0);
}

function expectOriginalSpan(
  entry: DecisionEntry,
  code: string,
  spans: Span[],
  snippet: string
) {
  expect(Number.isInteger(entry.start)).toBe(true);
  expect(Number.isInteger(entry.end)).toBe(true);
  expect(sliceSpan(code, entry)).toBe(snippet);
  expect(spans).toContainEqual({
    type: entry.nodeType,
    start: entry.start,
    end: entry.end,
  });
}

describe("deadBindings adjudication · accept", () => {
  it("accepts an ordinary const with a pure initializer", () => {
    const code = "(function () { const unused = {}; return 1; })();";
    const { stats, entries } = runFixture(code);
    const accepts = entriesWith(entries, "accept", ACCEPT_CHECK);

    expect(accepts).toHaveLength(1);
    expect(accepts[0]).toMatchObject({ nodeType: "VariableDeclarator" });
    expect(stats.deadBindingRemoval).toBe(1);
  });

  it("records each removed function declaration and declarator with its own span", () => {
    const code = [
      "(function () {",
      "  var a = 1;",
      "  var b = 2;",
      "  function unused() { return 1; }",
      "  return a;",
      "})();",
    ].join("\n");

    const { stats, entries } = runFixture(code);
    const spans = collectSpans(code);

    const functions = entriesWith(entries, "accept", ACCEPT_CHECK).filter(
      (entry) => entry.nodeType === "FunctionDeclaration"
    );
    const declarators = entriesWith(entries, "accept", ACCEPT_CHECK).filter(
      (entry) => entry.nodeType === "VariableDeclarator"
    );

    expect(functions).toHaveLength(1);

    const functionEntry = firstOf(functions);

    expect(functionEntry).toMatchObject({
      pass: PASS,
      kind: KIND,
      verdict: "accept",
      check: ACCEPT_CHECK,
      code: null,
    });

    expectOriginalSpan(
      functionEntry,
      code,
      spans,
      "function unused() { return 1; }"
    );

    expect(declarators).toHaveLength(1);

    const declaratorEntry = firstOf(declarators);

    expect(declaratorEntry).toMatchObject({
      pass: PASS,
      kind: KIND,
      verdict: "accept",
      check: ACCEPT_CHECK,
      code: null,
    });

    expectOriginalSpan(declaratorEntry, code, spans, "b = 2");

    expect(stats.deadBindingRemoval).toBe(2);
    expect(stats.decisions.counts).toEqual({
      accept: 2,
      reject: 1,
      defer: 0,
    });
  });

  it("records a declarator removed from a partially dead declaration", () => {
    const code = [
      "(function () {",
      "  var a = 1, b = 2;",
      "  return a;",
      "})();",
    ].join("\n");

    const { stats, entries } = runFixture(code);
    const spans = collectSpans(code);
    const declarators = entriesWith(entries, "accept", ACCEPT_CHECK);

    expect(declarators).toHaveLength(1);

    const declaratorEntry = firstOf(declarators);

    expect(declaratorEntry.nodeType).toBe("VariableDeclarator");

    expectOriginalSpan(declaratorEntry, code, spans, "b = 2");

    expect(stats.deadBindingRemoval).toBe(1);
  });

  it("records inner bindings deleted together with an outer function using their own spans", () => {
    const code = [
      "(function () {",
      "  function outer() {",
      "    var inner = 1;",
      "    function innerFn() {}",
      "  }",
      "  return 1;",
      "})();",
    ].join("\n");

    const { entries } = runFixture(code);
    const spans = collectSpans(code);
    const accepts = entriesWith(entries, "accept", ACCEPT_CHECK);
    const snippets = accepts.map((entry) => sliceSpan(code, entry));

    expect(accepts).toHaveLength(3);
    expect(snippets).toContain(
      [
        "function outer() {",
        "    var inner = 1;",
        "    function innerFn() {}",
        "  }",
      ].join("\n")
    );
    expect(snippets).toContain("function innerFn() {}");
    expect(snippets).toContain("inner = 1");

    // 每个记录用自己的 span，且不重复记录同一节点。
    expect(
      new Set(accepts.map((entry) => `${entry.start}:${entry.end}`)).size
    ).toBe(3);

    for (const entry of accepts) {
      expect(entry).toMatchObject({
        pass: PASS,
        kind: KIND,
        check: ACCEPT_CHECK,
        code: null,
      });
      expect(spans).toContainEqual({
        type: entry.nodeType,
        start: entry.start,
        end: entry.end,
      });
    }
  });

  it("keeps dispositions deterministic across repeated runs", () => {
    const code = [
      "(function () {",
      "  function outer() {",
      "    var a = 1;",
      "    var b = 2;",
      "    function inner() {}",
      "  }",
      "  class C {}",
      "  return 1;",
      "})();",
    ].join("\n");

    const runs = Array.from({ length: 3 }, () => runFixture(code).entries);
    const firstRun = firstOf(runs);

    expect(firstOf(runs.slice(1))).toEqual(firstRun);
    expect(firstOf(runs.slice(2))).toEqual(firstRun);
    expect(firstRun.map((entry) => entry.ordinal)).toEqual(
      firstRun.map((_, index) => index)
    );
  });
});

describe("deadBindings adjudication · refuse", () => {
  const cases: RefusalCase[] = [
    {
      name: "program scope",
      code: "(function () { return 1; })();",
      family: "hoisting",
      refusalCode: "program-scope",
      category: "bind",
      nodeType: "Program",
      span: false,
    },
    {
      name: "class declaration",
      code: "(function () { class C {} return 1; })();",
      family: "observable-write",
      refusalCode: "class-declaration",
      category: "bind",
      nodeType: "ClassDeclaration",
    },
    {
      name: "directive promotion of a function",
      code: '(function () { function unused() {} "use strict"; return 1; })();',
      family: "directive-prologue",
      refusalCode: "directive-promotion",
      category: "control",
      nodeType: "FunctionDeclaration",
    },
    {
      name: "Annex B block function",
      code: "(function () { if (true) { function f() {} } return 1; })();",
      family: "hoisting",
      refusalCode: "annex-b-function",
      category: "bind",
      nodeType: "FunctionDeclaration",
    },
    {
      name: "destructuring declaration",
      code: "(function () { var { x } = { x: 1 }; return 1; })();",
      family: "observable-write",
      refusalCode: "destructuring-declaration",
      category: "read",
      nodeType: "VariableDeclarator",
    },
    {
      name: "for-head binding",
      code: "(function () { for (var i = 0; ; ) break; return 1; })();",
      family: "hoisting",
      refusalCode: "for-head-binding",
      category: "bind",
      nodeType: "VariableDeclarator",
    },
    {
      name: "resource declaration",
      code: "(function () { using resource = {}; return 1; })();",
      family: "observable-write",
      refusalCode: "resource-declaration",
      category: "observable-write",
      nodeType: "VariableDeclarator",
      parserPlugins: resourceParserPlugins(),
    },
    {
      name: "async resource declaration",
      code: "(async function () { await using resource = {}; return 1; })();",
      family: "observable-write",
      refusalCode: "resource-declaration",
      category: "observable-write",
      nodeType: "VariableDeclarator",
      parserPlugins: resourceParserPlugins(),
    },
    {
      name: "effectful initializer",
      code: "(function () { var x = sideEffect(); return 1; })();",
      family: "effect-none",
      refusalCode: "effectful-initializer",
      category: "call",
      nodeType: "VariableDeclarator",
    },
  ];

  for (const testCase of cases) {
    it(`records a reject for ${testCase.name}`, () => {
      const { ast, stats, entries } = runFixture(testCase.code, {
        parserPlugins: testCase.parserPlugins,
      });
      const rejects = entriesWith(entries, "reject", testCase.family).filter(
        (entry) => entry.code === testCase.refusalCode
      );

      expect(rejects).toHaveLength(1);

      const reject = firstOf(rejects);

      expect(reject).toMatchObject({
        pass: PASS,
        kind: KIND,
        nodeType: testCase.nodeType,
        verdict: "reject",
        check: testCase.family,
        code: testCase.refusalCode,
      });

      if (testCase.span === false) {
        expect(reject).toMatchObject({
          start: null,
          end: null,
          path: "Program",
        });
      } else {
        expect(Number.isInteger(reject.start)).toBe(true);
        expect(Number.isInteger(reject.end)).toBe(true);
      }

      expect(stats.refusals).toContainEqual(
        expect.objectContaining({
          code: testCase.refusalCode,
          category: testCase.category,
        })
      );

      if (testCase.refusalCode === "resource-declaration") {
        expect(entriesWith(entries, "accept", ACCEPT_CHECK)).toHaveLength(0);
        expect(generate(ast).code).toContain("using resource");
      }
    });
  }

  it("records the dynamic-scope reject with a stable Program anchor", () => {
    const code = '(function () { var unused; eval("1"); return 1; })();';
    const first = runFixture(code);
    const second = runFixture(code);

    expect(first.entries).toHaveLength(1);
    expect(firstOf(first.entries)).toMatchObject({
      pass: PASS,
      kind: KIND,
      nodeType: "Program",
      start: null,
      end: null,
      path: "Program",
      verdict: "reject",
      check: "dynamic-scope",
      code: "direct-eval",
    });
    expect(firstOf(second.entries).anchorId).toBe(
      firstOf(first.entries).anchorId
    );
    expect(first.stats.refusals).toHaveLength(1);
    expect(first.stats.deadBindingRemoval).toBe(0);
  });

  it("anchors the program-scope reject on Program without a mutable span", () => {
    const code = "(function () { return 1; })();";
    const first = runFixture(code);
    const second = runFixture(code);
    const reject = findByCode(first.entries, "program-scope");

    expect(reject).toMatchObject({
      nodeType: "Program",
      start: null,
      end: null,
      path: "Program",
      check: "hoisting",
      code: "program-scope",
    });
    expect(findByCode(second.entries, "program-scope").anchorId).toBe(
      reject.anchorId
    );
  });

  it("records directive promotion when a whole declaration would be removed", () => {
    const code = '(function () { var unused = 1; "use strict"; return 1; })();';
    const { entries } = runFixture(code);
    const rejects = entriesWith(entries, "reject", "directive-prologue");

    expect(rejects).toHaveLength(1);

    const reject = firstOf(rejects);

    expect(reject.nodeType).toBe("VariableDeclaration");
    expect(reject.code).toBe("directive-promotion");
  });
});

describe("deadBindings adjudication · data and behavior boundaries", () => {
  it("stores only plain JSON data in decisions", () => {
    const code = [
      "(function () {",
      "  var a = 1;",
      "  function unused() {}",
      "  return a;",
      "})();",
    ].join("\n");
    const { entries } = runFixture(code);

    for (const entry of entries) {
      expect(JSON.parse(JSON.stringify(entry))).toEqual(entry);
    }
  });

  it("leaves snapshot and generated output unchanged", () => {
    const code = [
      "(function () {",
      "  var a = 1;",
      "  var b = 2;",
      "  function unused() { return 1; }",
      "  return a;",
      "})();",
    ].join("\n");
    const { ast, stats } = runFixture(code);

    expect(snapshotStats(stats)).toEqual({
      pureStatementRemoval: 0,
      deadBranchFold: 0,
      deadBindingRemoval: 2,
      refusals: [
        {
          code: "program-scope",
          category: "bind",
          reason: "顶层绑定可能创建全局属性 / 模块导出",
        },
      ],
    });
    expect(snapshotStats(stats)).not.toHaveProperty("decisions");
    expect(generate(ast).code).toBe(
      ["(function () {", "  var a = 1;", "  return a;", "})();"].join("\n")
    );
  });
});
