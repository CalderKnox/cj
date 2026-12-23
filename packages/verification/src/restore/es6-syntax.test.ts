import babelGenerate from "@babel/generator";
import { parse } from "@babel/parser";
import traverse from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import { transformSync } from "@cj/core/utils/babel.js";
import { verifyEquivalence } from "@cj/engine/equivalence.js";
import type { JsonObject, JsonSerializable } from "@cj/engine/hash.js";
import { createClosedRuntime, restoreProgram } from "@cj/restore";
import { buildPlugins } from "@cj/restore/deobfuscate.js";
import type {
  DecisionAudit,
  DecisionEntry,
} from "@cj/restore/model/decision.js";
import { createStats } from "@cj/restore/model/stats.js";
import { rebuildBundle } from "@cj/restore/rebuild.js";
import {
  es6SyntaxPass,
  runEs6SyntaxPass,
  shorthandPrePass,
  templateLiteralPrePass,
} from "@cj/restore/transformer/syntax/es6.js";
import { describe, expect, it } from "vitest";

import { expectSameBehavior } from "../rebuild/helpers.js";
import { validateCaseModule } from "../reconstruction/cases/contract.js";
import es6SyntaxCaseModule, {
  ES6_SYNTAX_BENCHMARK,
  ES6_SYNTAX_VARIANTS,
  generateEs6SyntaxCase,
} from "../reconstruction/cases/es6.js";
import { nthOf, asPluginItem } from "./pass-fixtures.js";

const PASS = "es6Syntax";

/** 读取 `rebuildBundle` 结果中的顶层裁决审计。 */
function adjudicationOf(audit: ReturnType<typeof rebuildBundle>["audit"]) {
  const { adjudication } = audit;

  if (!adjudication) {
    throw new Error("expected rebuild adjudication");
  }

  return adjudication;
}

/** 序列化裁决条目中本文件读取的字段。 */
interface DecisionLike {
  pass: string;
  kind: string;
  verdict: string;
  check: string;
}

function isDecisionLike(
  value: JsonSerializable
): value is JsonObject & DecisionLike {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  return (
    typeof Reflect.get(value, "pass") === "string" &&
    typeof Reflect.get(value, "kind") === "string" &&
    typeof Reflect.get(value, "verdict") === "string" &&
    typeof Reflect.get(value, "check") === "string"
  );
}

/** `DecisionAudit.decisions` 是序列化后的裁决条目；夹具逐字段保留。 */
function decisionEntries(audit: DecisionAudit) {
  return (audit.decisions ?? []).filter(isDecisionLike);
}

interface ProgramPathHolder {
  path: NodePath<t.Program> | null;
}

function parseProgram(code: string) {
  const ast = parse(code, { sourceType: "script" });
  const holder: ProgramPathHolder = { path: null };

  traverse(ast, {
    Program(path) {
      holder.path = path;
      path.stop();
    },
  });

  const programPath = holder.path;

  if (!programPath) {
    throw new Error("expected a Program path");
  }

  programPath.scope.crawl();

  return { ast, programPath };
}

/** 不做任何变换时的基线输出，用于判断 pass 是否修改了 AST。 */
function render(code: string) {
  return babelGenerate(parseProgram(code).ast).code;
}

function transform(code: string) {
  const { ast, programPath } = parseProgram(code);
  const stats = createStats();

  runEs6SyntaxPass(programPath, stats);

  return {
    ast,
    code: babelGenerate(ast).code,
    entries: stats.decisions.entries,
    stats,
  };
}

interface DecisionFilter {
  kind?: string;
  verdict?: string;
  check?: string;
  code?: string | null;
}

function decisions(
  entries: readonly DecisionEntry[],
  { kind, verdict, check, code }: DecisionFilter = {}
) {
  return entries.filter(
    (entry) =>
      (kind === undefined || entry.kind === kind) &&
      (verdict === undefined || entry.verdict === verdict) &&
      (check === undefined || entry.check === check) &&
      (code === undefined || entry.code === code)
  );
}

function findNode<T extends t.Node["type"]>(code: string, type: T) {
  const { ast } = parseProgram(code);
  let found: t.Node | null = null;

  traverse(ast, {
    enter(path: NodePath<t.Node>) {
      if (!found && path.node.type === type) {
        found = path.node;
        path.stop();
      }
    },
  });

  // SAFETY: the runtime `type` filter above selects the requested node kind.
  return found as Extract<t.Node, { type: T }> | null;
}

function hasShorthandProperty(code: string) {
  const object = findNode(code, "ObjectExpression");

  return Boolean(
    object &&
    object.properties.some(
      (property) => property.type === "ObjectProperty" && property.shorthand
    )
  );
}

function topLevelBindingNames(code: string) {
  return Object.keys(parseProgram(code).programPath.scope.bindings).sort();
}

interface AcceptCase {
  name: string;
  input: string;
  kind: string;
  check: string;
  code: string | null;
  expect: (code: string, entries: readonly DecisionEntry[]) => void;
}

const ACCEPT_CASES: readonly AcceptCase[] = [
  {
    name: "var → const",
    input: "(function () { var x = 1; return x + 2; })();",
    kind: "modernize-binding",
    check: "function-local-binding",
    code: "const",
    expect(code, entries) {
      expect(code).toContain("const x = 1");
      expect(
        decisions(entries, { kind: "modernize-binding", verdict: "accept" })
      ).toHaveLength(1);
    },
  },
  {
    name: "var → let",
    input: "(function () { var x = 1; x = x + 1; return x; })();",
    kind: "modernize-binding",
    check: "function-local-binding",
    code: "let",
    expect(code) {
      expect(code).toContain("let x = 1");
    },
  },
  {
    name: "for-head var → let without closure capture",
    input:
      "(function () { for (var i = 0; i < 3; i++) { console.log(i); } })();",
    kind: "modernize-binding",
    check: "function-local-binding",
    code: "let",
    expect(code) {
      expect(code).toContain("for (let i = 0");
    },
  },
  {
    name: "for-in head var → let without closure capture",
    input: "(function () { for (var k in { a: 1 }) { console.log(k); } })();",
    kind: "modernize-binding",
    check: "function-local-binding",
    code: "let",
    expect(code) {
      expect(code).toContain("for (let k in");
    },
  },
  {
    name: "for-of head var → let without closure capture",
    input: "(function () { for (var v of [1, 2]) { console.log(v); } })();",
    kind: "modernize-binding",
    check: "function-local-binding",
    code: "let",
    expect(code) {
      expect(code).toContain("for (let v of");
    },
  },
  {
    name: "function expression → arrow",
    input:
      "(function () { const f = function (a) { return a + 1; }; return f(2); })();",
    kind: "arrow-function",
    check: "lexical-this-safe",
    code: "local-call",
    expect(code) {
      expect(code).toContain("=>");
      expect(code).not.toContain("function (a)");
    },
  },
  {
    name: "string concatenation → template",
    input: 'console.log("a" + "b" + "c");',
    kind: "template-literal",
    check: "all-operands-string",
    code: null,
    expect(code) {
      expect(code).toContain("`abc`");
    },
  },
  {
    name: "proven string binding → template expression",
    input: '(function () { const s = "x"; return "a" + s + "b"; })();',
    kind: "template-literal",
    check: "proven-string-operand",
    code: "string-binding",
    expect(code) {
      expect(code).toContain("`a${s}b`");
    },
  },
  {
    name: "array extraction → array destructuring",
    input:
      "(function () { const arr = [1, 2]; const a = arr[0], b = arr[1]; return a + b; })();",
    kind: "destructure",
    check: "static-data-source",
    code: "array",
    expect(code) {
      const pattern = findNode(code, "ArrayPattern");

      if (!pattern) {
        throw new Error("expected an array pattern");
      }

      expect(
        pattern.elements.map((element) =>
          element && "name" in element ? element.name : null
        )
      ).toEqual(["a", "b"]);
    },
  },
  {
    name: "object extraction → object destructuring",
    input:
      "(function () { const o = { x: 1, y: 2 }; const a = o.x, b = o.y; return a + b; })();",
    kind: "destructure",
    check: "static-data-source",
    code: "object",
    expect(code) {
      const pattern = findNode(code, "ObjectPattern");

      if (!pattern) {
        throw new Error("expected an object pattern");
      }

      expect(
        pattern.properties.map((property) =>
          property.type === "ObjectProperty" &&
          property.key.type === "Identifier"
            ? property.key.name
            : null
        )
      ).toEqual(["x", "y"]);
    },
  },
  {
    name: "property value → shorthand",
    input: "const x = 1; const o = { x: x }; console.log(o.x);",
    kind: "shorthand-property",
    check: "identifier-key-value",
    code: null,
    expect(code) {
      expect(hasShorthandProperty(code)).toBe(true);
    },
  },
  {
    name: "function property → local method",
    input:
      "(function () { const o = { a: function (x) { return x + 1; } }; return o.a(2); })();",
    kind: "shorthand-property",
    check: "local-method-identity",
    code: "method-shorthand",
    expect(code) {
      expect(code).toContain("a(x)");
      expect(code).not.toContain("a: function");
    },
  },
  {
    name: "nested computed method keeps its own receiver in the body",
    input:
      "(function () { const o = { x: 'b', a: function () { return { [this.x]() { return typeof this.a; } }.b(); } }; return o.a(); })();",
    kind: "shorthand-property",
    check: "local-method-identity",
    code: "method-shorthand",
    expect(code) {
      expect(code).not.toContain("a: function");
    },
  },
  {
    name: "method keeps other this properties",
    input:
      "(function () { const o = { x: 1, a: function () { return this.x + 1; } }; return o.a(); })();",
    kind: "shorthand-property",
    check: "local-method-identity",
    code: "method-shorthand",
    expect(code) {
      expect(code).toContain("a()");
      expect(code).toContain("this.x");
    },
  },
  {
    name: "method keeps safe primitive this assignment",
    input:
      "(function () { const o = { x: 0, a: function () { this.x = 1; return this.x; } }; return o.a(); })();",
    kind: "shorthand-property",
    check: "local-method-identity",
    code: "method-shorthand",
    expect(code) {
      expect(code).toContain("a()");
      expect(code).toContain("this.x = 1");
    },
  },
  {
    name: "method keeps safe primitive member assignment",
    input:
      "(function () { const o = { x: 0, a: function () { return this.x + 1; } }; o.x = 2; return o.a(); })();",
    kind: "shorthand-property",
    check: "local-method-identity",
    code: "method-shorthand",
    expect(code) {
      expect(code).toContain("a()");
      expect(code).toContain("o.x = 2");
    },
  },
  {
    name: "method keeps constant primitive alias assignment",
    input:
      "(function () { const o = { x: 0, a: function () { return this.x + 1; } }; const next = 2; o.x = next; return o.a(); })();",
    kind: "shorthand-property",
    check: "local-method-identity",
    code: "method-shorthand",
    expect(code) {
      expect(code).toContain("a()");
      expect(code).toContain("o.x = next");
    },
  },
  {
    name: "method keeps getter with primitive return",
    input:
      "(function () { const o = { m: function () { return 1; }, get y() { return 2; } }; let out = o.m(); try { o.y(); } catch (e) { out += e.name; } return out; })();",
    kind: "shorthand-property",
    check: "local-method-identity",
    code: "method-shorthand",
    expect(code) {
      expect(code).toContain("m()");
      expect(code).toContain("get y()");
    },
  },
  {
    name: "method keeps getter without return value",
    input:
      "(function () { const o = { m: function () { return 1; }, get y() {} }; return o.m(); })();",
    kind: "shorthand-property",
    check: "local-method-identity",
    code: "method-shorthand",
    expect(code) {
      expect(code).toContain("m()");
      expect(code).toContain("get y()");
    },
  },
  {
    name: "guard expression → optional chain",
    input: "(function () { const a = { b: 1 }; return a && a.b; })();",
    kind: "optional-chain",
    check: "static-receiver",
    code: "object",
    expect(code) {
      expect(code).toContain("?.");
    },
  },
  {
    name: "logical-or → nullish coalescing",
    input: "(function () { const a = undefined; return a || 5; })();",
    kind: "nullish-coalescing",
    check: "static-receiver",
    code: "undefined",
    expect(code) {
      expect(code).toContain("??");
    },
  },
  {
    name: "arrow with safe default parameter",
    input:
      "(function () { const f = function (a = 1) { return a + 1; }; return f(2); })();",
    kind: "arrow-function",
    check: "lexical-this-safe",
    code: "local-call",
    expect(code) {
      expect(code).toContain("=>");
      expect(code).toContain("a = 1");
    },
  },
  {
    name: "template binding is a top-level const with unrelated global write",
    input: 'const s = "x"; globalThis.s = "y"; console.log("a" + s);',
    kind: "template-literal",
    check: "proven-string-operand",
    code: "string-binding",
    expect(code) {
      expect(code).toContain("`a${s}`");
    },
  },
  {
    name: "nullish receiver is a top-level const with unrelated global write",
    input: "const a = null; globalThis.a = 0; console.log(a || 5);",
    kind: "nullish-coalescing",
    check: "static-receiver",
    code: "null",
    expect(code) {
      expect(code).toContain("a ?? 5");
    },
  },
  {
    name: "string-keyed function property becomes local method",
    input:
      '(function () { const o = { "a": function (x) { return x + 1; } }; return o.a(2); })();',
    kind: "shorthand-property",
    check: "local-method-identity",
    code: "method-shorthand",
    expect(code) {
      expect(code).not.toContain("a: function");
    },
  },
  {
    name: "method safely reads arguments elements",
    input:
      "(function () { const o = { x: 1, a: function (value) { return arguments[0] + this.x; } }; return o.a(2); })();",
    kind: "shorthand-property",
    check: "local-method-identity",
    code: "method-shorthand",
    expect(code) {
      expect(code).toContain("a(value)");
      expect(code).toContain("arguments[0]");
    },
  },
  {
    name: "array destructuring source is a top-level const with unrelated global write",
    input:
      "const arr = [1, 2]; globalThis.arr = { 0: 9, 1: 8, length: 2 }; function read() { const a = arr[0], b = arr[1]; return a + b; } console.log(read());",
    kind: "destructure",
    check: "static-data-source",
    code: "array",
    expect(code) {
      expect(code).toContain("const [a, b] = arr");
    },
  },
  {
    name: "var write inside the same block becomes let",
    input: "(function () { { var x = 1; x = 2; return x; } })();",
    kind: "modernize-binding",
    check: "function-local-binding",
    code: "let",
    expect(code) {
      expect(code).toContain("let x = 1");
    },
  },
  {
    name: "var conversion ignores block function with a different name",
    input:
      "function outer() { var x = 1; { function y() {} } return x + (typeof y); } console.log(outer());",
    kind: "modernize-binding",
    check: "function-local-binding",
    code: "const",
    expect(code) {
      expect(code).toContain("const x = 1");
      expect(code).toContain("function y()");
    },
  },
  {
    name: "method conversion allows parameter binding to shadow arguments",
    input:
      "(function () { const o = { a: function (arguments) { return arguments + 1; } }; return o.a(1); })();",
    kind: "shorthand-property",
    check: "local-method-identity",
    code: "method-shorthand",
    expect(code) {
      expect(code).toContain("a(arguments)");
      expect(code).not.toContain("a: function");
    },
  },
  {
    name: "var conversion ignores block function in a nested function scope",
    input:
      "function outer() { var x = 1; function inner() { let y = 0; { function x() {} } return typeof x + y; } return x + inner(); } console.log(outer());",
    kind: "modernize-binding",
    check: "function-local-binding",
    code: "const",
    expect(code) {
      expect(code).toContain("const x = 1");
      expect(code).toContain("let y = 0");
    },
  },
  {
    name: "nullish receiver still converts beside a loop binding",
    input:
      "(function () { const a = null; for (const x of [1]) { console.log(x); } return a || 5; })();",
    kind: "nullish-coalescing",
    check: "static-receiver",
    code: "null",
    expect(code) {
      expect(code).toContain("a ?? 5");
    },
  },
  {
    name: "top-level const receiver ignores indirect dynamic code writes",
    input:
      'const a = null; (0, eval)("try { a = 0; } catch (error) {}"); console.log(a || 5);',
    kind: "nullish-coalescing",
    check: "static-receiver",
    code: "null",
    expect(code) {
      expect(code).toContain("a ?? 5");
    },
  },
];

describe("es6Syntax · accept", () => {
  for (const testCase of ACCEPT_CASES) {
    it(`accepts ${testCase.name} and preserves behavior`, () => {
      const { code, entries } = transform(testCase.input);

      expect(
        decisions(entries, {
          kind: testCase.kind,
          verdict: "accept",
          check: testCase.check,
          code: testCase.code,
        })
      ).toHaveLength(1);

      testCase.expect(code, entries);

      // 输出必须仍是可解析的 script，且与输入行为等价。
      expect(parseProgram(code).programPath).not.toBeNull();
      expect(code).not.toContain("String.raw");

      expectSameBehavior(testCase.input, code, testCase.name);
    });
  }

  it("converts multiple independent local methods", () => {
    const input =
      "(function () { const o = { x: 2, a: function (v) { return v + this.x; }, b: function (v) { return v * this.x; } }; return o.a(1) + o.b(3); })();";
    const { code, entries } = transform(input);

    expect(
      decisions(entries, {
        kind: "shorthand-property",
        verdict: "accept",
        check: "local-method-identity",
        code: "method-shorthand",
      })
    ).toHaveLength(2);
    expect(code).toContain("a(v)");
    expect(code).toContain("b(v)");

    expectSameBehavior(input, code, "multiple local methods");
  });

  it("preserves template cooked values for escape-heavy strings", () => {
    const values = [
      "",
      "a",
      "a\\b",
      "`",
      "${x}",
      "a\r\nb",
      "a\nb",
      "tab\ttab",
      "\u0000\u0001",
      "line" +
        String.fromCharCode(0x20_28) +
        "separator" +
        String.fromCharCode(0x20_29) +
        "paragraph",
      'quote"',
      "emoji \u{1F600}",
      "\\`${}",
    ];

    for (const value of values) {
      const input = `console.log(${JSON.stringify(value)} + "");`;
      const { code } = transform(input);

      expectSameBehavior(input, code, JSON.stringify(value));
    }
  });

  it("never changes the set of top-level bindings", () => {
    for (const testCase of ACCEPT_CASES) {
      const { code } = transform(testCase.input);

      expect(topLevelBindingNames(code)).toEqual(
        topLevelBindingNames(testCase.input)
      );
    }

    const rejected = transform("var x = 1; console.log(x);");

    expect(topLevelBindingNames(rejected.code)).toEqual(["x"]);
  });
});

const REFUSE_CASES = [
  {
    name: "top-level var creates a global property",
    input: "var x = 1; console.log(x);",
    kind: "modernize-binding",
    check: "top-level-scope",
    code: "program-scope",
    retain: "var x = 1",
  },
  {
    name: "loop closure observes per-iteration binding",
    input:
      "(function () { const fns = []; for (let i = 0; i < 2; i++) { var x = i; fns.push(function () { return x; }); } return fns[0](); })();",
    kind: "modernize-binding",
    check: "loop-binding",
    code: "loop-closure",
    retain: "var x = i",
  },
  {
    name: "for-head closure observes per-iteration binding",
    input:
      "(function () { const fns = []; for (var i = 0; i < 2; i++) { fns.push(function () { return i; }); } return fns[0](); })();",
    kind: "modernize-binding",
    check: "loop-binding",
    code: "loop-closure",
    retain: "var i = 0",
  },
  {
    name: "for-head binding is read after the loop",
    input: "(function () { for (var i = 0; i < 2; i++) {} return i; })();",
    kind: "modernize-binding",
    check: "block-scope",
    code: "block-reference",
    retain: "var i = 0",
  },
  {
    name: "for-head initializer reads its own binding",
    input: "(function () { for (var i = i + 1; i < 2; i++) {} return 0; })();",
    kind: "modernize-binding",
    check: "tdz",
    code: "use-before-declaration",
    retain: "var i = i + 1",
  },
  {
    name: "for-of right side reads the declared binding",
    input:
      "(function () { var xs = [1]; for (var x of x) { console.log(x); } })();",
    kind: "modernize-binding",
    check: "tdz",
    code: "use-before-declaration",
    retain: "for (var x of x)",
  },
  {
    name: "top-level for-head var creates a global property",
    input: "for (var i = 0; i < 2; i++) { console.log(i); }",
    kind: "modernize-binding",
    check: "top-level-scope",
    code: "program-scope",
    retain: "var i = 0",
  },
  {
    name: "read before var declaration would become TDZ",
    input: "(function () { console.log(x); var x = 1; })();",
    kind: "modernize-binding",
    check: "tdz",
    code: "use-before-declaration",
    retain: "var x = 1",
  },
  {
    name: "arrow would change this binding",
    input:
      "(function () { const o = { x: 1, f: function () { return this.x; } }; return o.f(); })();",
    kind: "arrow-function",
    check: "lexical-this",
    code: "this",
    retain: "this.x",
  },
  {
    name: "arrow is not constructible",
    input:
      "(function () { const F = function () { return 1; }; return new F(); })();",
    kind: "arrow-function",
    check: "constructibility",
    code: "new-call",
    retain: "new F()",
  },
  {
    name: "template operand is not proven string",
    input: '(function (n) { return "a" + n; })(1);',
    kind: "template-literal",
    check: "string-operand",
    code: "non-string-operand",
    retain: '"a" + n',
  },
  {
    name: "template operand binding is not a string",
    input: '(function () { const n = 1; return "a" + n; })();',
    kind: "template-literal",
    check: "string-operand",
    code: "non-string-operand",
    retain: '"a" + n',
  },
  {
    name: "template operand binding is reassigned",
    input: '(function () { let s = "x"; s = "y"; return "a" + s; })();',
    kind: "template-literal",
    check: "string-operand",
    code: "non-string-operand",
    retain: '"a" + s',
  },
  {
    name: "object source has a getter",
    input:
      "(function () { const o = { get x() { return 1; }, y: 2 }; const a = o.x, b = o.y; return a + b; })();",
    kind: "destructure",
    check: "descriptor-difference",
    code: "accessor-source",
    retain: "get x()",
  },
  {
    name: "array iterator was rewritten",
    input:
      "Array.prototype[Symbol.iterator] = function () {}; (function () { const arr = [1, 2]; const a = arr[0], b = arr[1]; return a + b; })();",
    kind: "destructure",
    check: "iterator-protocol",
    code: "iterator-tampered",
    retain: "Symbol.iterator",
  },
  {
    name: "duplicate destructuring key",
    input:
      "(function () { const o = { x: 1 }; const a = o.x, b = o.x; return a + b; })();",
    kind: "destructure",
    check: "unique-target",
    code: "duplicate-key",
    retain: "const a = o.x",
  },
  {
    name: "proto key is not a data property",
    input:
      "(function () { const x = {}; const o = { __proto__: x }; return o; })();",
    kind: "shorthand-property",
    check: "descriptor-difference",
    code: "proto-key",
    retain: "__proto__",
  },
  {
    name: "object method is not a data property",
    input:
      "(function () { const o = { x() { return 1; } }; return o.x(); })();",
    kind: "shorthand-property",
    check: "descriptor-difference",
    code: "method-shorthand",
    retain: "x()",
  },
  {
    name: "method conversion would drop constructibility",
    input:
      "(function () { const o = { a: function () { this.x = 1; } }; new o.a(); })();",
    kind: "shorthand-property",
    check: "constructibility",
    code: "new-call",
    retain: "a: function",
  },
  {
    name: "function identity is read from the object",
    input:
      "(function () { const o = { a: function () { return 1; } }; const f = o.a; return f(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "identity-escape",
    retain: "a: function",
  },
  {
    name: "named function expression keeps its self-binding",
    input:
      "(function () { const o = { a: function named() { return named; } }; return typeof o.a(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "named-function",
    retain: "function named",
  },
  {
    name: "object binding is reassigned",
    input:
      "(function () { let o = { a: function () { return 1; } }; o = {}; return typeof o.a; })();",
    kind: "shorthand-property",
    check: "identity",
    code: "mutable-binding",
    retain: "a: function",
  },
  {
    name: "object escapes the local scope",
    input:
      "(function () { const o = { a: function () { return 1; } }; return o; })();",
    kind: "shorthand-property",
    check: "identity",
    code: "identity-escape",
    retain: "a: function",
  },
  {
    name: "method body reads its own identity through this",
    input:
      "(function () { const o = { a: function () { return this.a; } }; return typeof o.a(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "method-self-reference",
    retain: "a: function",
  },
  {
    name: "computed object method key observes outer function prototype",
    input:
      "(function () { const o = { a: function () { return Object.keys({ [typeof this.a.prototype]() {} })[0]; } }; return o.a(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "method-self-reference",
    retain: "a: function",
  },
  {
    name: "computed class method key observes outer arguments.callee",
    input:
      "(function () { const o = { a: function () { class C { [typeof arguments.callee.prototype]() {} } return 'object' in C.prototype; } }; return o.a(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "arguments-callee",
    retain: "a: function",
  },
  {
    name: "method body leaks this",
    input:
      "(function () { const o = { a: function () { return this; } }; return o.a(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "this-escape",
    retain: "a: function",
  },
  {
    name: "method body uses a dynamic this key",
    input:
      "(function () { const o = { a: function (k) { return this[k]; } }; return o.a('x'); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "dynamic-this-key",
    retain: "a: function",
  },
  {
    name: "falsy non-nullish receiver",
    input: "(function () { const a = 0; return a && a.b; })();",
    kind: "optional-chain",
    check: "static-receiver",
    code: "falsy-non-nullish",
    retain: "a && a.b",
  },
  {
    name: "unproven receiver",
    input: "(function (a) { return a && a.b; })(null);",
    kind: "optional-chain",
    check: "static-receiver",
    code: "unproven-operand",
    retain: "a && a.b",
  },
  {
    name: "optional chain in call position would change this",
    input:
      "(function () { const a = { b: function () { return 1; } }; return (a && a.b)(); })();",
    kind: "optional-chain",
    check: "read-position",
    code: "call-position",
    retain: "(a && a.b)()",
  },
  {
    name: "truthy primitive is not proven nullish",
    input: '(function () { const a = "x"; return a || 5; })();',
    kind: "nullish-coalescing",
    check: "static-receiver",
    code: "non-nullish-primitive",
    retain: "a || 5",
  },
  {
    name: "arrow default parameter reads this",
    input:
      "(function () { const f = function (x = this.v) { return x; }; return f(); })();",
    kind: "arrow-function",
    check: "lexical-this",
    code: "this",
    retain: "x = this.v",
  },
  {
    name: "arrow default parameter reads arguments",
    input:
      "(function () { const f = function (x = arguments[0]) { return x; }; return f(5); })();",
    kind: "arrow-function",
    check: "lexical-this",
    code: "arguments",
    retain: "x = arguments[0]",
  },
  {
    name: "arrow default parameter reads new.target",
    input:
      "(function () { const f = function (x = new.target) { return x; }; return f(); })();",
    kind: "arrow-function",
    check: "lexical-this",
    code: "new-target",
    retain: "x = new.target",
  },
  {
    name: "string-literal proto key is not a data property",
    input:
      '(function () { const o = { "__proto__": function () { return 1; } }; o.__proto__ = { m: function () { return 2; } }; return o.m(); })();',
    kind: "shorthand-property",
    check: "descriptor-difference",
    code: "proto-key",
    retain: '"__proto__": function',
  },
  {
    name: "method body reads arguments.callee through a template key",
    input:
      "(function () { const o = { a: function () { return arguments[`callee`]; } }; const F = o.a(); return new F(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "arguments-callee",
    retain: "a: function",
  },
  {
    name: "method body aliases and escapes arguments",
    input:
      "(function () { const o = { a: function () { const args = arguments; return args.callee; } }; const F = o.a(); return new F(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "arguments-escape",
    retain: "a: function",
  },
  {
    name: "template operand is a top-level var rewritten through global object",
    input:
      'var s = "x"; globalThis.s = { valueOf() { return "V"; }, toString() { return "T"; } }; console.log("a" + s);',
    kind: "template-literal",
    check: "string-operand",
    code: "global-alias",
    retain: '"a" + s',
  },
  {
    name: "nullish receiver is a top-level var rewritten through global object",
    input: "var a = null; globalThis.a = 0; console.log(a || 5);",
    kind: "nullish-coalescing",
    check: "static-receiver",
    code: "global-alias",
    retain: "a || 5",
  },
  {
    name: "optional receiver is a top-level var rewritten through global object",
    input: "var a = { b: 1 }; globalThis.a = 0; console.log(a && a.b);",
    kind: "optional-chain",
    check: "static-receiver",
    code: "global-alias",
    retain: "a && a.b",
  },
  {
    name: "template operand is a top-level let rewritten through indirect eval",
    input:
      'let s = "x"; (0, eval)("s = { valueOf() { return \'V\'; }, toString() { return \'T\'; } }"); console.log("a" + s);',
    kind: "template-literal",
    check: "string-operand",
    code: "global-alias",
    retain: '"a" + s',
  },
  {
    name: "nullish receiver is a top-level var rewritten through indirect eval",
    input: 'var a = null; (0, eval)("a = 0"); console.log(a || 5);',
    kind: "nullish-coalescing",
    check: "static-receiver",
    code: "global-alias",
    retain: "a || 5",
  },
  {
    name: "optional receiver is a top-level let rewritten through Function constructor",
    input: 'let a = { b: 1 }; Function("a = null")(); console.log(a && a.b);',
    kind: "optional-chain",
    check: "static-receiver",
    code: "global-alias",
    retain: "a && a.b",
  },
  {
    name: "array destructuring source is a top-level var rewritten through global object",
    input:
      "var arr = [1, 2]; globalThis.arr = { 0: 9, 1: 8, length: 2 }; function f() { const a = arr[0], b = arr[1]; return a + b; } console.log(f());",
    kind: "destructure",
    check: "static-data-source",
    code: "global-alias",
    retain: "const a = arr[0]",
  },
  {
    name: "object destructuring source is a top-level var rewritten through global object",
    input:
      "var o = { x: 1, y: 2 }; globalThis.o = null; function f() { const a = o.x, b = o.y; return a + b; } console.log(f());",
    kind: "destructure",
    check: "static-data-source",
    code: "global-alias",
    retain: "const a = o.x",
  },
  {
    name: "array destructuring source escapes and mutates the array",
    input:
      "(function () { const arr = [1, 2]; Object.setPrototypeOf(arr, { 1: 5 }); arr.length = 1; const a = arr[0], b = arr[1]; return a + b; })();",
    kind: "destructure",
    check: "iterator-protocol",
    code: "source-escapes",
    retain: "const a = arr[0]",
  },
  {
    name: "array destructuring source gets a custom iterator through a symbol alias",
    input:
      "(function () { const it = Symbol.iterator; const arr = [1, 2]; arr[it] = function* () { yield 9; yield 8; }; const a = arr[0], b = arr[1]; return a + b; })();",
    kind: "destructure",
    check: "iterator-protocol",
    code: "source-escapes",
    retain: "const a = arr[0]",
  },
  {
    name: "array prototype index and iterator are mutated through an alias",
    input:
      "(function () { const p = Array.prototype; p[1] = 5; const arr = [1, 2]; const a = arr[0], b = arr[1]; return a + b; })();",
    kind: "destructure",
    check: "iterator-protocol",
    code: "iterator-tampered",
    retain: "const a = arr[0]",
  },
  {
    name: "array iterator is deleted from Array.prototype",
    input:
      "delete Array.prototype[Symbol.iterator]; (function () { const arr = [1, 2]; const a = arr[0], b = arr[1]; return a + b; })();",
    kind: "destructure",
    check: "iterator-protocol",
    code: "iterator-tampered",
    retain: "const a = arr[0]",
  },
  {
    name: "array iterator prototype return method is rewritten",
    input:
      "(function () { const it = [][Symbol.iterator](); const proto = Object.getPrototypeOf(it); proto.return = function () { return {}; }; const arr = [1, 2]; const a = arr[0], b = arr[1]; return a + b; })();",
    kind: "destructure",
    check: "iterator-protocol",
    code: "iterator-tampered",
    retain: "const a = arr[0]",
  },
  {
    name: "array destructuring source is shorter than the target pattern",
    input:
      "(function () { const arr = [1]; const a = arr[0], b = arr[1]; return b === undefined; })();",
    kind: "destructure",
    check: "array-shape",
    code: "array-short",
    retain: "const a = arr[0]",
  },
  {
    name: "var binding named let cannot become a lexical binding",
    input: "(function () { var let = 1; return let; })();",
    kind: "modernize-binding",
    check: "hoisting",
    code: "restricted-name",
    retain: "var let = 1",
  },
  {
    name: "var write outside its block would leave the block scope",
    input:
      'function f() { { var x = 1; } x = 2; } globalThis.f(); console.log(Object.prototype.hasOwnProperty.call(globalThis, "x"));',
    kind: "modernize-binding",
    check: "block-scope",
    code: "block-reference",
    retain: "var x = 1",
  },
  {
    name: "for-head var is captured by a delayed class instance field",
    input:
      "(function () { const classes = []; for (var i = 0; i < 2; i++) { classes.push(class { x = i; }); } return new classes[0]().x; })();",
    kind: "modernize-binding",
    check: "loop-binding",
    code: "loop-closure",
    retain: "var i = 0",
  },
  {
    name: "optional receiver binding comes from a destructuring pattern",
    input: "const [a] = [null]; console.log(a && a.b);",
    kind: "optional-chain",
    check: "static-receiver",
    code: "unproven-operand",
    retain: "a && a.b",
  },
  {
    name: "nullish receiver binding comes from a destructuring pattern",
    input: "const [a] = [0]; console.log(a || 5);",
    kind: "nullish-coalescing",
    check: "static-receiver",
    code: "unproven-operand",
    retain: "a || 5",
  },
  {
    name: "template operand binding comes from a destructuring pattern",
    input:
      'String.prototype.valueOf = function () { return "V"; }; String.prototype.toString = function () { return "T"; }; const { __proto__: s } = "x"; console.log("a" + s);',
    kind: "template-literal",
    check: "string-operand",
    code: "non-string-operand",
    retain: '"a" + s',
  },
  {
    name: "destructuring source binding comes from a destructuring pattern",
    input:
      "(function () { const [arr] = [{ 0: 9, 1: 8, length: 2 }, 0]; const a = arr[0], b = arr[1]; return a + b; })();",
    kind: "destructure",
    check: "static-data-source",
    code: "non-static-source",
    retain: "const a = arr[0]",
  },
  {
    name: "arrow conversion would produce duplicate parameters",
    input:
      "(function () { const f = function (a, a) { return a; }; return f(1, 2); })();",
    kind: "arrow-function",
    check: "supported-shape",
    code: "duplicate-parameter",
    retain: "function (a, a)",
  },
  {
    name: "arrow parameter would parse yield as a keyword inside a generator",
    input:
      "(function* () { const f = function (x = yield) { return x; }; return f; })();",
    kind: "arrow-function",
    check: "lexical-this",
    code: "yield",
    retain: "function (x = yield)",
  },
  {
    name: "arrow parameter would parse await as a keyword inside an async function",
    input:
      "(async function () { const f = function (x = await) { return x; }; return f; })();",
    kind: "arrow-function",
    check: "lexical-this",
    code: "await",
    retain: "function (x = await)",
  },
  {
    name: "var binding shares an Annex B block function declaration",
    input:
      "function outer() { var x = 1; { function x() {} } return typeof x; } console.log(outer());",
    kind: "modernize-binding",
    check: "hoisting",
    code: "annex-b-function",
    retain: "var x = 1",
  },
  {
    name: "var binding shares an Annex B switch-case function declaration",
    input:
      "function outer() { var x = 1; switch (1) { case 1: function x() {} } return typeof x; } console.log(outer());",
    kind: "modernize-binding",
    check: "hoisting",
    code: "annex-b-function",
    retain: "var x = 1",
  },
  {
    name: "for-head var binding shares an Annex B block function declaration",
    input:
      'function outer() { var out = ""; for (var k in { a: 1 }) { { function k() {} } out += typeof k; } return out; } console.log(outer());',
    kind: "modernize-binding",
    check: "hoisting",
    code: "annex-b-function",
    retain: "for (var k in",
  },
  {
    name: "method shorthand would produce duplicate parameters",
    input:
      "(function () { const o = { a: function (x, x) { return x; } }; return o.a(1, 2); })();",
    kind: "shorthand-property",
    check: "supported-shape",
    code: "duplicate-parameter",
    retain: "a: function (x, x)",
  },
  {
    name: "method body leaks arguments.callee through var arguments declaration",
    input:
      "(function () { const o = { a: function () { var arguments; return arguments.callee; } }; const F = o.a(); return new F(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "arguments-callee",
    retain: "a: function",
  },
  {
    name: "method body aliases arguments through var arguments initializer",
    input:
      "(function () { const o = { a: function () { var arguments = arguments; return arguments.callee; } }; const F = o.a(); return new F(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "arguments-escape",
    retain: "a: function",
  },
  {
    name: "for-of binding is not a static undefined receiver",
    input: "(function () { for (const x of [null]) { return x && x.b; } })();",
    kind: "optional-chain",
    check: "static-receiver",
    code: "unproven-operand",
    retain: "x && x.b",
  },
  {
    name: "for-in binding is not a static undefined receiver",
    input: '(function () { for (var x in { "": 1 }) { return x || 5; } })();',
    kind: "nullish-coalescing",
    check: "static-receiver",
    code: "unproven-operand",
    retain: "x || 5",
  },
  {
    name: "method body reads a sibling method through this",
    input:
      "(function () { const o = { a: function () { return 1; }, b: function () { return new this.a(); } }; return o.b(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "method-sibling-reference",
    retain: "a: function",
  },
  {
    name: "sibling accessor observes a converted method through this",
    input:
      "(function () { const o = { a: function () { return 1; }, get b() { return new this.a(); } }; return o.b(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "method-sibling-reference",
    retain: "a: function",
  },
  {
    name: "method body assigns __proto__ to install an observer",
    input:
      "(function () { const o = { a: function () { this.__proto__ = { b: function () { return new this.a(); } }; return 1; } }; return o.a(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "inherited-this-key",
    retain: "a: function",
  },
  {
    name: "object prototype initially holds an observing method",
    input:
      "(function () { const o = { __proto__: { b: function () { return new this.a(); } }, a: function () { return 1; } }; return o.b(); })();",
    kind: "shorthand-property",
    check: "descriptor-difference",
    code: "proto-key",
    retain: "a: function",
  },
  {
    name: "spread sibling can observe a converted method",
    input:
      "(function () { const o = { ...{ b: function () { return new this.a(); } }, a: function () { return 1; } }; return o.b(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "identity-escape",
    retain: "a: function",
  },
  {
    name: "sibling accessor uses super to observe a converted method",
    input:
      "(function () { Object.prototype.m = function () { return new this.a(); }; const o = { a: function () { return 1; }, get b() { return super.m(); } }; return o.b(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "super-reference",
    retain: "a: function",
  },
  {
    name: "direct member assignment injects a callable function",
    input:
      "(function () { const o = { x: 0, m: function () {} }; o.x = function () { return !!this.m.prototype; }; return o.x(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "identity-escape",
    retain: "m: function",
  },
  {
    name: "method this assignment injects a callable function",
    input:
      "(function () { const o = { x: 0, m: function () {}, set: function () { this.x = function () { return !!this.m.prototype; }; } }; o.set(); return o.x(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "identity-escape",
    retain: "m: function",
  },
  {
    name: "method this assignment injects a callable function into a sibling key",
    input:
      "(function () { const o = { m: function () {}, set: function () { this.m = function () { return !!this.m.prototype; }; } }; o.set(); return 1; })();",
    kind: "shorthand-property",
    check: "identity",
    code: "identity-escape",
    retain: "m: function",
  },
  {
    name: "member assignment injects a callable alias",
    input:
      "(function () { const inject = function () { return !!this.m.prototype; }; const o = { x: 0, m: function () {} }; o.x = inject; return o.x(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "identity-escape",
    retain: "m: function",
  },
  {
    name: "method this assignment injects a callable alias",
    input:
      "(function () { const inject = function () { return !!this.m.prototype; }; const o = { x: 0, m: function () {}, set: function () { this.x = inject; } }; o.set(); return o.x(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "identity-escape",
    retain: "m: function",
  },
  {
    name: "member assignment injects a closure-returned function",
    input:
      "(function () { const o = { x: 0, m: function () {} }; const make = function () { return function () { return !!this.m.prototype; }; }; o.x = make(); return o.x(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "identity-escape",
    retain: "m: function",
  },
  {
    name: "member assignment injects an unknown call result",
    input:
      "(function (inject) { const o = { x: 0, m: function () {} }; o.x = inject(); return o.x(); })(function () { return function () { return !!this.m.prototype; }; });",
    kind: "shorthand-property",
    check: "identity",
    code: "identity-escape",
    retain: "m: function",
  },
  {
    name: "member assignment injects a conditional function",
    input:
      "(function (flag) { const o = { x: 0, m: function () {} }; o.x = flag ? function () { return !!this.m.prototype; } : 1; return o.x(); })(true);",
    kind: "shorthand-property",
    check: "identity",
    code: "identity-escape",
    retain: "m: function",
  },
  {
    name: "method body reads prototype of a converted method",
    input:
      "(function () { const o = { m: function () {} }; return typeof o.m.prototype; })();",
    kind: "shorthand-property",
    check: "identity",
    code: "identity-escape",
    retain: "m: function",
  },
  {
    name: "property descriptor observes a converted method",
    input:
      '(function () { const o = { m: function () {} }; return Object.getOwnPropertyDescriptor(o, "m").value === o.m; })();',
    kind: "shorthand-property",
    check: "identity",
    code: "identity-escape",
    retain: "m: function",
  },
  {
    name: "Annex B block function hoists a callable alias into var",
    input:
      "(function () { const o = { x: 0, m: function () {} }; var next = 1; { function next() { return !!this.m.prototype; } } o.x = next; return o.x(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "identity-escape",
    retain: "m: function",
  },
  {
    name: "Annex B block function hoists a callable alias into this assignment",
    input:
      "(function () { const o = { x: 0, m: function () {}, set: function () { var next = 1; { function next() { return !!this.m.prototype; } } this.x = next; } }; o.set(); return o.x(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "identity-escape",
    retain: "m: function",
  },
  {
    name: "switch case function hoists a callable alias",
    input:
      "(function () { const o = { x: 0, m: function () {} }; var next = 1; switch (1) { case 1: function next() { return !!this.m.prototype; } } o.x = next; return o.x(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "identity-escape",
    retain: "m: function",
  },
  {
    name: "Annex B block function conflicts with a const alias name",
    input:
      "(function () { const o = { x: 0, m: function () {} }; const next = 1; { function next() { return !!this.m.prototype; } } o.x = next; return o.x(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "identity-escape",
    retain: "m: function",
  },
  {
    name: "let alias is not an immutable primitive binding",
    input:
      "(function () { const o = { x: 0, m: function () {} }; let next = 1; o.x = next; return o.x(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "identity-escape",
    retain: "m: function",
  },
  {
    name: "parameter alias is not an immutable primitive binding",
    input:
      "(function (next) { const o = { x: 0, m: function () {} }; o.x = next; return o.x(); })(1);",
    kind: "shorthand-property",
    check: "identity",
    code: "identity-escape",
    retain: "m: function",
  },
  {
    name: "Annex B block function shadows undefined",
    input:
      "(function () { const o = { x: 0, m: function () {} }; { function undefined() { return !!this.m.prototype; } } o.x = undefined; return o.x(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "identity-escape",
    retain: "m: function",
  },
  {
    name: "Annex B block function shadows NaN",
    input:
      "(function () { const o = { x: 0, m: function () {} }; { function NaN() { return !!this.m.prototype; } } o.x = NaN; return o.x(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "identity-escape",
    retain: "m: function",
  },
  {
    name: "Annex B block function shadows Infinity",
    input:
      "(function () { const o = { x: 0, m: function () {} }; { function Infinity() { return !!this.m.prototype; } } o.x = Infinity; return o.x(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "identity-escape",
    retain: "m: function",
  },
  {
    name: "Annex B block function shadows undefined in this assignment",
    input:
      "(function () { const o = { x: 0, m: function () {}, set: function () { { function undefined() { return !!this.m.prototype; } } this.x = undefined; } }; o.set(); return o.x(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "identity-escape",
    retain: "m: function",
  },
  {
    name: "Annex B block function shadows NaN in this assignment",
    input:
      "(function () { const o = { x: 0, m: function () {}, set: function () { { function NaN() { return !!this.m.prototype; } } this.x = NaN; } }; o.set(); return o.x(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "identity-escape",
    retain: "m: function",
  },
  {
    name: "Annex B block function shadows undefined through a const alias",
    input:
      "(function () { const o = { x: 0, m: function () {} }; { function undefined() { return !!this.m.prototype; } } const p = undefined; o.x = p; return o.x(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "identity-escape",
    retain: "m: function",
  },
  {
    name: "Annex B block function shadows NaN through a const alias",
    input:
      "(function () { const o = { x: 0, m: function () {} }; { function NaN() { return !!this.m.prototype; } } const p = NaN; o.x = p; return o.x(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "identity-escape",
    retain: "m: function",
  },
  {
    name: "getter returning a nested function observes a converted method",
    input:
      "(function () { const o = { m: function () {}, get x() { return function () { return !!this.m.prototype; }; } }; return o.x(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "identity-escape",
    retain: "m: function",
  },
  {
    name: "getter returning a nested function constructs a converted method",
    input:
      "(function () { const o = { m: function () {}, get x() { return function () { return new this.m(); }; } }; return typeof o.x(); })();",
    kind: "shorthand-property",
    check: "identity",
    code: "identity-escape",
    retain: "m: function",
  },
];

describe("es6Syntax · refuse", () => {
  for (const testCase of REFUSE_CASES) {
    it(`refuses ${testCase.name} without changing behavior`, () => {
      const { code, entries } = transform(testCase.input);
      const rejects = decisions(entries, {
        kind: testCase.kind,
        verdict: "reject",
        check: testCase.check,
        code: testCase.code,
      });

      expect(rejects.length).toBeGreaterThan(0);
      expect(
        decisions(entries, {
          kind: testCase.kind,
          verdict: "accept",
          check: testCase.check,
        })
      ).toHaveLength(0);

      // 被拒绝的构造必须保持原样。
      expect(code).toContain(testCase.retain);

      expectSameBehavior(testCase.input, code, testCase.name);
    });
  }
});

describe("es6Syntax · decision contract", () => {
  const COMPOSITE = [
    "(function () {",
    "  var total = 1;",
    "  const arr = [1, 2];",
    "  const a = arr[0], b = arr[1];",
    "  const x = a + b;",
    "  const o = { x: x };",
    "  const f = function (value) { return value + 1; };",
    '  const label = "a" + "b";',
    "  return label + (f(total) + x + o.x);",
    "})();",
  ].join("\n");

  it("exposes a Babel plugin that runs the pass on Program.exit", () => {
    const stats = createStats();
    const result = transformSync(
      "(function () { var x = 1; return x + 2; })();",
      {
        configFile: false,
        babelrc: false,
        parserOpts: { sourceType: "script" },
        plugins: [asPluginItem(es6SyntaxPass({ stats }))],
      }
    );

    expect(result?.code).toContain("const x = 1");
    expect(
      decisions(stats.decisions.entries, {
        kind: "modernize-binding",
        verdict: "accept",
        check: "function-local-binding",
        code: "const",
      })
    ).toHaveLength(1);
  });

  it("exposes a standalone template pre-pass that survives buildPlugins", () => {
    const stats = createStats();
    const result = transformSync('console.log("a" + "b");', {
      configFile: false,
      babelrc: false,
      parserOpts: { sourceType: "script" },
      plugins: [
        ...buildPlugins({ maxPasses: 10 }).map((plugin) =>
          asPluginItem(plugin)
        ),
        asPluginItem(templateLiteralPrePass({ stats })),
      ],
    });

    expect(result?.code).toContain("`ab`");
    expect(
      decisions(stats.decisions.entries, {
        kind: "template-literal",
        verdict: "accept",
        check: "all-operands-string",
        code: null,
      })
    ).toHaveLength(1);
  });

  it("keeps a template nested under a non-string plus chain", () => {
    const stats = createStats();
    const result = transformSync("console.log(1 + foo(`cd`));", {
      configFile: false,
      babelrc: false,
      parserOpts: { sourceType: "script" },
      plugins: [
        ...buildPlugins({ maxPasses: 10 }).map((plugin) =>
          asPluginItem(plugin)
        ),
        asPluginItem(templateLiteralPrePass({ stats })),
      ],
    });
    const output = result?.code ?? "";

    expect(output).toContain("`cd`");
    expect(findNode(output, "TemplateLiteral")?.quasis[0]?.value.cooked).toBe(
      "cd"
    );
  });

  it("is deterministic across repeated runs", () => {
    const runs = Array.from({ length: 3 }, () => transform(COMPOSITE));
    const first = nthOf(runs, 0);
    const second = nthOf(runs, 1);
    const third = nthOf(runs, 2);

    expect(second.entries).toEqual(first.entries);
    expect(third.entries).toEqual(first.entries);
    expect(second.code).toBe(first.code);
    expect(third.code).toBe(first.code);
    expect(first.entries.map((entry) => entry.anchorId)).toEqual(
      first.entries.map((entry) => entry.anchorId)
    );
    expect(new Set(first.entries.map((entry) => entry.anchorId)).size).toBe(
      first.entries.length
    );
  });

  it("stores only pure JSON in decisions and evidence", () => {
    const { entries } = transform(COMPOSITE);

    expect(entries.length).toBeGreaterThan(0);

    for (const entry of entries) {
      expect(entry.pass).toBe(PASS);
      expect(JSON.parse(JSON.stringify(entry))).toEqual(entry);
    }
  });

  it("does not touch programs without candidates", () => {
    const input = "console.log(1 + 2);";
    const { code, entries } = transform(input);

    expect(entries).toHaveLength(0);
    expect(code).toBe(render(input));
  });

  it("fails closed on direct eval with a stable Program anchor", () => {
    const input = '(function () { var x = 1; eval("x"); return x; })();';
    const { code, entries } = transform(input);

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      pass: PASS,
      kind: "es6-syntax",
      nodeType: "Program",
      start: null,
      end: null,
      path: "Program",
      verdict: "reject",
      check: "dynamic-scope",
      code: "direct-eval",
    });
    expect(code).toBe(render(input));
  });
});

describe("reconstruction case module · es6 syntax", () => {
  it("validates against the P3-C contract", () => {
    const module = validateCaseModule(es6SyntaxCaseModule);

    expect(module.id).toBe("es6-syntax");
    expect(module.kind).toBe("es6-syntax");
    expect(module.resolver).toBe("runEs6SyntaxPass");
    expect(module.variants).toHaveLength(ES6_SYNTAX_VARIANTS.length);
    expect(module.benchmark).toEqual(ES6_SYNTAX_BENCHMARK);
    expect(module.benchmark.metric).toBe("es6SyntaxCanonicalExactRate");
    expect(module.benchmark.threshold).toBe(1);
  });

  it("generates deterministic cases with unique ids", () => {
    const first = generateEs6SyntaxCase({ seed: 7, index: 0 });
    const second = generateEs6SyntaxCase({ seed: 7, index: 0 });
    const next = generateEs6SyntaxCase({ seed: 7, index: 1 });

    expect(first).toEqual(second);
    expect(first.id).not.toBe(next.id);
    expect(first.provenance.originalHash).toMatch(/^[a-f0-9]{64}$/);
    expect(first.provenance.obfuscatedHash).toMatch(/^[a-f0-9]{64}$/);
    expect(first.provenance.configHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("covers accept and refuse for every syntax category", () => {
    const categories = new Map();

    for (const variant of ES6_SYNTAX_VARIANTS) {
      const entry = categories.get(variant.category) ?? {
        accept: 0,
        refuse: 0,
      };

      entry[variant.verdict] += 1;
      categories.set(variant.category, entry);
    }

    expect([...categories.keys()].sort()).toEqual([
      "arrow-function",
      "destructuring",
      "nullish-coalescing",
      "optional-chain",
      "shorthand-property",
      "template-literal",
      "var-binding",
    ]);

    for (const [category, counts] of categories) {
      expect(counts.accept, `${category} accept`).toBeGreaterThan(0);
      expect(counts.refuse, `${category} refuse`).toBeGreaterThan(0);
    }
  });

  it("matches pass decisions and behavior for every variant", () => {
    for (let index = 0; index < ES6_SYNTAX_VARIANTS.length; index++) {
      const testCase = generateEs6SyntaxCase({ seed: 7, index });
      const expected = testCase.config.expected;
      const { code, entries } = transform(testCase.obfuscated);
      const verdict = testCase.verdict === "accept" ? "accept" : "reject";
      const matches = decisions(entries, {
        verdict,
        check: expected.check,
        code: expected.code,
      });

      expect(
        matches.length,
        `${testCase.variant} should record ${verdict} ${expected.check}/${expected.code}`
      ).toBeGreaterThan(0);

      if (verdict === "accept") {
        expectSameBehavior(testCase.original, code, testCase.variant);
      } else {
        expectSameBehavior(testCase.obfuscated, code, testCase.variant);
      }
    }
  });
});

describe("es6Syntax · production pipeline", () => {
  it("recovers templates before buildPlugins constant folding", () => {
    const input = 'console.log("a" + "b");';
    const result = rebuildBundle(input, {
      adjudication: "full",
      transforms: { es6Syntax: true },
    });
    const pipelineAccepts = decisionEntries(
      adjudicationOf(result.audit)
    ).filter(
      (entry) =>
        entry.pass === "es6Syntax" &&
        entry.kind === "template-literal" &&
        entry.verdict === "accept" &&
        entry.check === "all-operands-string"
    );

    expect(pipelineAccepts.length).toBeGreaterThan(0);
    expect(result.audit.status).toBe("verified");

    const template = findNode(result.code, "TemplateLiteral");

    if (!template) {
      throw new Error("expected a template literal");
    }

    expect(template.quasis[0]?.value.cooked).toBe("ab");

    expectSameBehavior(input, result.code, "production template pipeline");
  });

  it("keeps existing template literals instead of downgrading them to strings", () => {
    const input = "console.log(`cd`);";
    const result = rebuildBundle(input, {
      adjudication: "full",
      transforms: { es6Syntax: true },
    });
    const template = findNode(result.code, "TemplateLiteral");

    if (!template) {
      throw new Error("expected a template literal");
    }

    expect(template.quasis[0]?.value.cooked).toBe("cd");
    expect(result.audit.status).toBe("verified");

    expectSameBehavior(input, result.code, "existing template preservation");
  });
});

describe("es6Syntax · shorthand pre-pass", () => {
  it("runs only the shorthand category", () => {
    const input = [
      "(function () {",
      "  var x = 1;",
      "  var o = { x: x };",
      "  var f = function (a) { return a + 1; };",
      "  const arr = [1, 2];",
      "  const a = arr[0], b = arr[1];",
      '  const q = "a" + "b";',
      "  const n = undefined;",
      "  const z = n || 5;",
      "  return o.x + f(x) + a + b + q + z;",
      "})();",
    ].join("\n");
    const stats = createStats();
    const result = transformSync(input, {
      configFile: false,
      babelrc: false,
      parserOpts: { sourceType: "script" },
      plugins: [asPluginItem(shorthandPrePass({ stats }))],
    });
    const entries = stats.decisions.entries;
    const output = result?.code ?? "";

    expect(
      entries.some(
        (entry) =>
          entry.pass === "es6Syntax" &&
          entry.kind === "shorthand-property" &&
          entry.verdict === "accept" &&
          entry.check === "identifier-key-value" &&
          entry.code === null
      )
    ).toBe(true);

    // 只允许 shorthand 类别产生决策。
    expect(entries.every((entry) => entry.kind === "shorthand-property")).toBe(
      true
    );

    for (const entry of entries) {
      expect(JSON.parse(JSON.stringify(entry))).toEqual(entry);
    }

    // 输出只发生简写恢复，其它 ES6+ 目标保持原样。
    expect(hasShorthandProperty(output)).toBe(true);
    expect(output).toContain("var x = 1");
    expect(output).toContain("function (a)");
    expect(output).toContain('"a" + "b"');
    expect(output).toContain("arr[0]");
    expect(output).toContain("arr[1]");
    expect(output).toContain("n || 5");
    expect(output).not.toContain("=>");
    expect(output).not.toContain("?.");
    expect(output).not.toContain("??");
  });

  it("fails closed on dynamic scope without converting shorthand or methods", () => {
    const fixtures = [
      {
        input:
          '(function () { const o = { a: function () { return eval("arguments.callee"); } }; return o.a(); })();',
        code: "direct-eval",
      },
      {
        input:
          "(function (o) { const v = { a: function () { return 1; } }; with (o) { return v.a(); } })({});",
        code: "with-statement",
      },
    ];

    for (const fixture of fixtures) {
      const stats = createStats();
      const result = transformSync(fixture.input, {
        configFile: false,
        babelrc: false,
        parserOpts: { sourceType: "script" },
        plugins: [asPluginItem(shorthandPrePass({ stats }))],
      });
      const entries = stats.decisions.entries;
      const output = result?.code ?? "";

      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        pass: PASS,
        kind: "es6-syntax",
        nodeType: "Program",
        start: null,
        end: null,
        path: "Program",
        verdict: "reject",
        check: "dynamic-scope",
        code: fixture.code,
      });
      expect(output).toContain("a: function");
      expect(output).not.toContain("a() {");

      expectSameBehavior(
        fixture.input,
        output,
        `shorthand prepass ${fixture.code}`
      );
    }
  });

  it("combines with the async-await production pipeline", async () => {
    const input =
      "var x=1; var o={x:x}; (function(){ return Promise.resolve(1).then(function(v){ return v+1; }); })();";
    const stats = createStats();
    const pre = transformSync(input, {
      configFile: false,
      babelrc: false,
      parserOpts: { sourceType: "script" },
      plugins: [asPluginItem(shorthandPrePass({ stats }))],
    });
    const shorthandAccepts = stats.decisions.entries.filter(
      (entry) =>
        entry.pass === "es6Syntax" &&
        entry.kind === "shorthand-property" &&
        entry.verdict === "accept"
    );

    expect(shorthandAccepts.length).toBeGreaterThan(0);

    const rebuilt = rebuildBundle(pre?.code ?? "", { adjudication: "full" });
    const asyncAccepts = decisionEntries(adjudicationOf(rebuilt.audit)).filter(
      (entry) => entry.pass === "asyncAwait" && entry.verdict === "accept"
    );

    expect(asyncAccepts.length).toBeGreaterThan(0);
    expect(rebuilt.audit.status).toBe("verified");
    expect(rebuilt.code).toContain("async function");
    expect(rebuilt.code).toContain("await ");

    const oracle = await verifyEquivalence(input, rebuilt.code, {
      replays: 2,
    });

    expect(oracle.status).toBe("equivalent");
  });
});

const F01_DIRECT = [
  "function f() {",
  "  const o = {",
  "    x: 0,",
  "    m: function () {},",
  "  };",
  "  o.x = function () {",
  "    return !!this.m.prototype;",
  "  };",
  "  return o.x();",
  "}",
].join("\n");

const F01_THIS = [
  "function f() {",
  "  const o = {",
  "    x: 0,",
  "    m: function () {},",
  "    set: function () {",
  "      this.x = function () {",
  "        return !!this.m.prototype;",
  "      };",
  "    },",
  "  };",
  "  o.set();",
  "  return o.x();",
  "}",
].join("\n");

async function expectF01True(original: string, transformed: string) {
  const runtime = await createClosedRuntime();

  try {
    const left = runtime.evaluate(`${original}\nf();`);
    const right = runtime.evaluate(`${transformed}\nf();`);

    expect(left.ok).toBe(true);
    expect(left.error).toBeNull();
    expect(left.value).toBe(true);
    expect(right.ok).toBe(true);
    expect(right.error).toBeNull();
    expect(right.value).toBe(true);
  } finally {
    await runtime.dispose();
  }
}

describe("es6Syntax · shorthand identity regression", () => {
  const CASES = [
    {
      name: "direct member assignment",
      input: F01_DIRECT,
      retained: ["m: function"],
    },
    {
      name: "this assignment",
      input: F01_THIS,
      retained: ["m: function", "set: function"],
    },
  ] as const;

  for (const testCase of CASES) {
    it(`rejects ${testCase.name} injection in the pass`, async () => {
      const { code, entries } = transform(testCase.input);

      expect(
        decisions(entries, {
          kind: "shorthand-property",
          verdict: "reject",
          check: "identity",
          code: "identity-escape",
        }).length
      ).toBeGreaterThan(0);

      for (const snippet of testCase.retained) {
        expect(code).toContain(snippet);
      }

      expect(code).not.toContain("m()");

      await expectF01True(testCase.input, code);
    });

    it(`rejects ${testCase.name} injection in default restoreProgram`, async () => {
      const restored = await restoreProgram(testCase.input, { replays: 1 });

      expect(restored.audit.status).toBe("verified");

      for (const snippet of testCase.retained) {
        expect(restored.code).toContain(snippet);
      }

      expect(restored.code).not.toContain("m()");

      await expectF01True(testCase.input, restored.code);
    });

    it(`matches ${testCase.name} injection behavior in the closed runtime`, async () => {
      const { code } = transform(testCase.input);
      const report = await verifyEquivalence(
        `${testCase.input}\nf();`,
        `${code}\nf();`,
        { replays: 1 }
      );

      expect(report.status).toBe("equivalent");

      await expectF01True(testCase.input, code);
    });
  }

  it("keeps shorthand recovery and rebuilding idempotent", () => {
    const inputs = [
      "(function () { const o = { x: 0, a: function () { this.x = 1; return this.x; } }; o.x = 2; return o.a(); })();",
      F01_DIRECT,
      F01_THIS,
    ];

    for (const input of inputs) {
      const first = transform(input);
      const second = transform(first.code);

      expect(second.code).toBe(first.code);

      const rebuilt = rebuildBundle(input, {
        adjudication: "full",
        transforms: { es6Syntax: true },
      });

      expect(rebuilt.audit.status).toBe("verified");

      const rebuiltAgain = rebuildBundle(rebuilt.code, {
        adjudication: "full",
        transforms: { es6Syntax: true },
      });

      expect(rebuiltAgain.code).toBe(rebuilt.code);
      expect(rebuiltAgain.audit.idempotent).toBe(true);
    }
  });
});
