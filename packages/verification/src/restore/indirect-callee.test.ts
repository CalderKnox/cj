import { parse } from "@babel/parser";
import traverseModule from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import {
  createIndirectFacts,
  resolveIndirectCallee,
} from "@cj/restore/transformer/inline/indirect-callee.js";
import { describe, expect, it } from "vitest";

import {
  generateIndirectCallCase,
  INDIRECT_CALL_VARIANTS,
} from "../reconstruction/generator.js";

const traverse = traverseModule;

type CalleePath = NodePath<t.CallExpression["callee"]>;
type MatchesCallee = (calleePath: CalleePath) => boolean;
type MemberNode = t.MemberExpression | t.OptionalMemberExpression;
type IndirectFactsOptions = NonNullable<
  Parameters<typeof createIndirectFacts>[1]
>;

interface ProgramPathHolder {
  programPath: NodePath<t.Program> | null;
}

interface CalleeFound {
  calleePath: CalleePath | null;
}

/**
 * 解析脚本并返回 Program NodePath。所有用例都必须是 script：Phase 2 的
 * 语料约束同样适用于解析器单测。
 */
function programPathOf(code: string) {
  const ast = parse(code, { sourceType: "script" });
  const holder: ProgramPathHolder = { programPath: null };

  traverse(ast, {
    Program(path) {
      holder.programPath = path;
    },
  });

  const { programPath } = holder;

  if (programPath === null) {
    throw new Error("parse produced no Program path");
  }

  return programPath;
}

function calleeKeyOf(memberNode: MemberNode) {
  if (!memberNode.computed) {
    return memberNode.property.type === "Identifier"
      ? memberNode.property.name
      : null;
  }

  const { property } = memberNode;

  if (property.type === "StringLiteral" || property.type === "NumericLiteral") {
    return String(property.value);
  }

  return property.type === "Identifier" ? property.name : null;
}

function findCallee(programPath: NodePath<t.Program>, matches: MatchesCallee) {
  let found: CalleePath | null = null;

  programPath.traverse({
    CallExpression(path) {
      if (found) {
        return;
      }

      const calleePath = path.get("callee");

      if (matches(calleePath)) {
        found = calleePath;
      }
    },
  });

  return found;
}

const byName = (name: string) => (calleePath: CalleePath) =>
  calleePath.isIdentifier({ name });

const byKey = (key: string) => (calleePath: CalleePath) =>
  calleePath.isMemberExpression() && calleeKeyOf(calleePath.node) === key;

function resolveCode(
  code: string,
  matches: MatchesCallee,
  options?: IndirectFactsOptions
) {
  const programPath = programPathOf(code);
  const facts = createIndirectFacts(programPath, options);
  const holder: CalleeFound = { calleePath: findCallee(programPath, matches) };
  const { calleePath } = holder;

  expect(calleePath).toBeTruthy();

  if (calleePath === null) {
    throw new Error("expected a matching callee");
  }

  return {
    programPath,
    facts,
    calleePath,
    result: resolveIndirectCallee(calleePath, facts),
  };
}

function expectAccept(
  code: string,
  matches: MatchesCallee,
  options?: IndirectFactsOptions
) {
  const { result } = resolveCode(code, matches, options);

  expect(result.ok).toBe(true);

  if (!result.ok) {
    throw new Error("expected the callee to resolve");
  }

  return result;
}

function expectRefuse(
  code: string,
  matches: MatchesCallee,
  reason: string,
  expectedCode: string
) {
  const { result } = resolveCode(code, matches);

  expect(result.ok).toBe(false);

  if (result.ok) {
    throw new Error("expected the callee to be refused");
  }

  expect(result.targetPath).toBeNull();
  expect(result.reason).toBe(reason);
  expect(result.evidence.code).toBe(expectedCode);

  return result;
}

describe("indirect callee resolution: accepted forms", () => {
  it("resolves a direct function declaration and locates the target path", () => {
    const result = expectAccept(
      "function f(x) { return x + 1; } f(1);",
      byName("f")
    );

    expect(result.ok).toBe(true);
    expect(result.targetPath.isFunctionDeclaration()).toBe(true);
    expect(result.params).toHaveLength(1);
    expect(result.evidence.calleeKind).toBe("identifier");
    expect(result.evidence.checks).toContain("callee-resolved");
    expect(result.evidence.targetStart).toBeTypeOf("number");
  });

  it("follows a direct function alias chain", () => {
    const result = expectAccept(
      "function w(a, b) { return a + b; } const k = w; k(1, 2);",
      byName("k")
    );

    expect(result.ok).toBe(true);
    expect(result.targetPath.isFunctionDeclaration()).toBe(true);
    expect(result.evidence.aliasBindings).toHaveLength(1);
  });

  it("resolves an object pool method with a static key", () => {
    const result = expectAccept(
      "const T = { a: x => x + 1 }; T.a(1);",
      byKey("a")
    );

    expect(result.ok).toBe(true);
    expect(result.targetPath.isArrowFunctionExpression()).toBe(true);
    expect(result.tableKey).toBe("a");
    expect(result.evidence.checks).toContain("read-only-table");
  });

  it("resolves a constant computed member key", () => {
    const result = expectAccept(
      'const T = { a: x => x + 1 }; T["a"](1);',
      byKey("a")
    );

    expect(result.ok).toBe(true);
    expect(result.tableKey).toBe("a");
    expect(result.evidence.keySource).toBe("static");
  });

  it("resolves a fact-proven identifier key", () => {
    const result = expectAccept(
      'const T = { a: x => x + 1 }; const key = "a"; T[key](1);',
      byKey("key")
    );

    expect(result.ok).toBe(true);
    expect(result.tableKey).toBe("a");
    expect(result.evidence.keySource).toBe("constant");
  });

  it("resolves an array function table", () => {
    const result = expectAccept("const T = [x => x + 1]; T[0](1);", byKey("0"));

    expect(result.ok).toBe(true);
    expect(result.targetPath.isArrowFunctionExpression()).toBe(true);
    expect(result.tableKey).toBe("0");
  });

  it("resolves a factory-produced function table", () => {
    const result = expectAccept(
      "function make() { return { a: x => x + 1 }; } const T = make(); T.a(1);",
      byKey("a")
    );

    expect(result.ok).toBe(true);
    expect(result.tableKey).toBe("a");
  });

  it("resolves an alias function table", () => {
    const result = expectAccept(
      "const T = { a: x => x + 1 }; const U = T; U.a(1);",
      byKey("a")
    );

    expect(result.ok).toBe(true);
    expect(result.tableKey).toBe("a");
    expect(result.evidence.aliasBindings).toHaveLength(1);
  });

  it("accepts a pure offset call-through alias", () => {
    const result = expectAccept(
      "function w(a, b) { return a + b; } const k = w; k('x', 336);",
      byName("k")
    );

    expect(result.ok).toBe(true);
    expect(result.targetPath.isFunctionDeclaration()).toBe(true);
  });
});

describe("indirect callee resolution: C1 shape", () => {
  it("accepts a plain call", () => {
    const result = expectAccept(
      "function f(x) { return x + 1; } f(1);",
      byName("f")
    );

    expect(result.ok).toBe(true);
  });

  it("refuses a sequence callee", () => {
    expectRefuse(
      "function f(x) { return x + 1; } (0, f)(1);",
      (calleePath) => calleePath.isSequenceExpression(),
      "unsupported-shape",
      "unsupported-callee"
    );
  });
});

describe("indirect callee resolution: C2 multiple reaching definitions", () => {
  it("accepts a unique static key", () => {
    const result = expectAccept(
      "const T = { a: x => x + 1 }; T.a(1);",
      byKey("a")
    );

    expect(result.ok).toBe(true);
  });

  it("refuses a non-static key", () => {
    expectRefuse(
      "const T = { a: x => x + 1, b: x => x + 2 }; T[getKey()](1);",
      (calleePath) =>
        calleePath.isMemberExpression() &&
        calleePath.node.property.type === "CallExpression",
      "multiple-reaching-definitions",
      "non-static-key"
    );
  });

  it("refuses a conditionally reassigned key", () => {
    expectRefuse(
      'const T = { a: x => x + 1, b: x => x + 2 }; let key = "a"; if (c) key = "b"; T[key](1);',
      byKey("key"),
      "multiple-reaching-definitions",
      "non-static-key"
    );
  });
});

describe("indirect callee resolution: C3 mutable binding", () => {
  it("accepts a constant function binding", () => {
    const result = expectAccept("const f = x => x + 1; f(1);", byName("f"));

    expect(result.ok).toBe(true);
  });

  it("refuses a reassigned function binding", () => {
    expectRefuse(
      "let f = x => x + 1; f = other; f(1);",
      byName("f"),
      "mutable-binding",
      "binding-reassigned"
    );
  });

  it("refuses a reassigned table binding", () => {
    expectRefuse(
      "let T = { a: x => x + 1 }; T = other; T.a(1);",
      byKey("a"),
      "mutable-binding",
      "table-reassigned"
    );
  });
});

describe("indirect callee resolution: C4 getter or proxy", () => {
  it("accepts a plain data property", () => {
    const result = expectAccept(
      "const T = { a: x => x + 1 }; T.a(1);",
      byKey("a")
    );

    expect(result.ok).toBe(true);
  });

  it("refuses an accessor property", () => {
    expectRefuse(
      "const T = { get a() { return x => x + 1; } }; T.a(1);",
      byKey("a"),
      "getter-or-proxy",
      "accessor"
    );
  });

  it("refuses a Proxy-backed table", () => {
    expectRefuse(
      "const T = new Proxy({ a: x => x + 1 }, {}); T.a(1);",
      byKey("a"),
      "getter-or-proxy",
      "proxy"
    );
  });

  it("refuses a Proxy-backed direct function", () => {
    expectRefuse(
      "const f = new Proxy(function (x) { return x + 1; }, {}); f(1);",
      byName("f"),
      "getter-or-proxy",
      "proxy"
    );
  });
});

describe("indirect callee resolution: C5 call apply bind", () => {
  it("accepts a direct call", () => {
    const result = expectAccept(
      "function f(x) { return x + 1; } f(1);",
      byName("f")
    );

    expect(result.ok).toBe(true);
  });

  it("refuses .call on a direct function", () => {
    expectRefuse(
      "function f(x) { return x + 1; } f.call(null, 1);",
      byKey("call"),
      "call-apply-bind",
      "call"
    );
  });

  it("refuses .bind on a table method", () => {
    expectRefuse(
      "const T = { a: x => x + 1 }; T.a.bind(T);",
      byKey("bind"),
      "call-apply-bind",
      "bind"
    );
  });
});

describe("indirect callee resolution: C6 this sensitive", () => {
  it("accepts a this-free method", () => {
    const result = expectAccept(
      "const T = { a: x => x + 1 }; T.a(1);",
      byKey("a")
    );

    expect(result.ok).toBe(true);
  });

  it("refuses a this-sensitive method", () => {
    expectRefuse(
      "const T = { a: function (x) { return this.y + x; } }; T.a(1);",
      byKey("a"),
      "this-sensitive",
      "this"
    );
  });
});

describe("indirect callee resolution: C7 identity escape", () => {
  it("accepts call-only references", () => {
    const result = expectAccept(
      "const T = { a: x => x + 1 }; T.a(1); T.a(2);",
      byKey("a")
    );

    expect(result.ok).toBe(true);
  });

  it("refuses a method passed as a value", () => {
    expectRefuse(
      "const T = { a: x => x + 1 }; consume(T.a); T.a(1);",
      byKey("a"),
      "identity-escape",
      "argument-as-value"
    );
  });

  it("refuses observation of the method name", () => {
    expectRefuse(
      "const T = { a: x => x + 1 }; T.a.name; T.a(1);",
      byKey("a"),
      "identity-escape",
      "name"
    );
  });

  it("refuses escaping a direct function by comparison", () => {
    expectRefuse(
      "function f(x) { return x + 1; } f === g; f(1);",
      byName("f"),
      "identity-escape",
      "identity-comparison"
    );
  });
});

describe("indirect callee resolution: C8 budget", () => {
  it("accepts a small body", () => {
    const result = expectAccept(
      "function f(x) { return x + 1; } f(1);",
      byName("f")
    );

    expect(result.ok).toBe(true);
  });

  it("refuses an oversized body", () => {
    const values = Array.from({ length: 200 }, (_, index) => index).join(", ");

    expectRefuse(
      `function f(x) { return [${values}].length + x; } f(1);`,
      byName("f"),
      "budget",
      "budget-exhausted"
    );
  });

  it("refuses recursion", () => {
    expectRefuse(
      "function f(x) { return f(x); } f(1);",
      byName("f"),
      "budget",
      "recursive"
    );
  });
});

describe("indirect callee resolution: C9 dynamic scope", () => {
  it("accepts static code", () => {
    const result = expectAccept(
      "const T = { a: x => x + 1 }; T.a(1);",
      byKey("a")
    );

    expect(result.ok).toBe(true);
  });

  it("refuses with statements", () => {
    expectRefuse(
      "const T = { a: x => x + 1 }; with ({}) { T.a(1); }",
      byKey("a"),
      "dynamic-scope",
      "with-statement"
    );
  });

  it("refuses direct eval", () => {
    expectRefuse(
      'const T = { a: x => x + 1 }; T.a(1); eval("1");',
      byKey("a"),
      "dynamic-scope",
      "direct-eval"
    );
  });
});

describe("indirect callee resolution: C10 arguments", () => {
  it("accepts a parameterized body", () => {
    const result = expectAccept(
      "function f(x) { return x + 1; } f(1);",
      byName("f")
    );

    expect(result.ok).toBe(true);
  });

  it("refuses arguments references", () => {
    expectRefuse(
      "const T = { a: function () { return arguments[0]; } }; T.a(1);",
      byKey("a"),
      "unsupported-shape",
      "arguments"
    );
  });
});

describe("indirect callee resolution: C11 parameters and arity", () => {
  it("accepts matching arity without spread", () => {
    const result = expectAccept(
      "function f(a, b) { return a + b; } f(1, 2);",
      byName("f")
    );

    expect(result.ok).toBe(true);
  });

  it("refuses arity mismatch", () => {
    expectRefuse(
      "function f(a) { return a + 1; } f(1, 2);",
      byName("f"),
      "unsupported-shape",
      "arity-mismatch"
    );
  });

  it("refuses spread arguments", () => {
    expectRefuse(
      "function f(a) { return a + 1; } const xs = [1]; f(...xs);",
      byName("f"),
      "unsupported-shape",
      "spread"
    );
  });

  it("refuses a default parameter", () => {
    expectRefuse(
      "function f(a = 1) { return a + 1; } f(1);",
      byName("f"),
      "unsupported-shape",
      "default-parameter"
    );
  });

  it("refuses a rest parameter", () => {
    expectRefuse(
      "function f(...a) { return a[0]; } f(1);",
      byName("f"),
      "unsupported-shape",
      "rest-parameter"
    );
  });
});

describe("indirect callee resolution: C12 initialization order", () => {
  it("accepts a declaration before the call", () => {
    const result = expectAccept(
      "const T = { a: x => x + 1 }; T.a(1);",
      byKey("a")
    );

    expect(result.ok).toBe(true);
  });

  it("refuses a call in the TDZ of its argument", () => {
    expectRefuse(
      "const T = { a: x => x + 1 }; T.a(x); let x = 1;",
      byKey("a"),
      "uninitialized",
      "tdz"
    );
  });
});

describe("indirect callee resolution: C13 argument purity", () => {
  it("accepts constant arguments", () => {
    const result = expectAccept(
      "function f(x) { return x + 1; } f(1);",
      byName("f")
    );

    expect(result.ok).toBe(true);
  });

  it("refuses a call argument", () => {
    expectRefuse(
      "function f(x) { return x + 1; } f(g());",
      byName("f"),
      "impure-argument",
      "call-argument"
    );
  });
});

describe("indirect callee resolution: C14 body purity", () => {
  it("accepts a single pure return", () => {
    const result = expectAccept(
      "function f(x) { return x + 1; } f(1);",
      byName("f")
    );

    expect(result.ok).toBe(true);
  });

  it("refuses a multi-statement body", () => {
    expectRefuse(
      "const T = { a: function (x) { const y = 1; return x + y; } }; T.a(1);",
      byKey("a"),
      "unsupported-shape",
      "multi-statement-body"
    );
  });

  it("refuses an impure return expression", () => {
    expectRefuse(
      "const T = { a: function (x) { return x + g(); } }; T.a(1);",
      byKey("a"),
      "unsupported-shape",
      "impure-return-expression"
    );
  });
});

describe("indirect callee resolution: C15 directive position", () => {
  it("accepts a directive-position call whose result is not a string", () => {
    const result = expectAccept(
      '"use strict"; f(); function f() { return 1; }',
      byName("f")
    );

    expect(result.ok).toBe(true);
  });

  it("refuses a string result in directive position", () => {
    expectRefuse(
      '"use strict"; f(); function f() { return "x"; }',
      byName("f"),
      "unsupported-shape",
      "directive-position"
    );
  });
});

describe("indirect callee resolution: determinism and evidence purity", () => {
  it("returns identical target, reason and evidence for the same input", () => {
    const code = "const T = { a: x => x + 1 }; T.a(1);";
    const programPath = programPathOf(code);
    const facts = createIndirectFacts(programPath);
    const holder: CalleeFound = {
      calleePath: findCallee(programPath, byKey("a")),
    };
    const { calleePath } = holder;

    if (calleePath === null) {
      throw new Error("expected a matching callee");
    }

    const first = resolveIndirectCallee(calleePath, facts);
    const second = resolveIndirectCallee(calleePath, facts);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);

    if (!first.ok || !second.ok) {
      throw new Error("expected both resolutions to succeed");
    }

    expect(second.targetPath.node.start).toBe(first.targetPath.node.start);
    expect(second.evidence).toEqual(first.evidence);
  });

  it("returns identical rejection evidence for the same input", () => {
    const code = "const T = { a: x => x + 1 }; consume(T.a); T.a(1);";
    const programPath = programPathOf(code);
    const facts = createIndirectFacts(programPath);
    const holder: CalleeFound = {
      calleePath: findCallee(programPath, byKey("a")),
    };
    const { calleePath } = holder;

    if (calleePath === null) {
      throw new Error("expected a matching callee");
    }

    const first = resolveIndirectCallee(calleePath, facts);
    const second = resolveIndirectCallee(calleePath, facts);

    expect(first.ok).toBe(false);

    if (first.ok || second.ok) {
      throw new Error("expected both resolutions to be refused");
    }

    expect(second.reason).toBe(first.reason);
    expect(second.evidence).toEqual(first.evidence);
  });

  it("emits pure JSON evidence without AST or NodePath values", () => {
    const result = expectAccept(
      "const T = { a: x => x + 1 }; T.a(1);",
      byKey("a")
    );
    const serialized = JSON.stringify(result.evidence);

    expect(serialized).not.toContain("[object Object]");
    expect(JSON.parse(serialized)).toEqual(result.evidence);
  });
});

describe("indirect callee resolution: P2-C corpus regressions", () => {
  function variantIndex(name: string) {
    const index = INDIRECT_CALL_VARIANTS.findIndex(
      (variant) => variant.name === name
    );

    expect(index, name).toBeGreaterThanOrEqual(0);

    return index;
  }

  function hasLocalRootBinding(calleePath: CalleePath) {
    let rootPath: NodePath = calleePath;

    while (
      rootPath.isMemberExpression() ||
      rootPath.isOptionalMemberExpression()
    ) {
      rootPath = rootPath.get("object");
    }

    return Boolean(
      rootPath.isIdentifier() && rootPath.scope.getBinding(rootPath.node.name)
    );
  }

  /** 与 P2-E `isIndirectCandidate` 相同的候选判定。 */
  function isIndirectCandidate(calleePath: CalleePath) {
    if (!calleePath.node) {
      return false;
    }

    if (calleePath.isMemberExpression()) {
      return hasLocalRootBinding(calleePath);
    }

    if (calleePath.isIdentifier()) {
      const binding = calleePath.scope.getBinding(calleePath.node.name);

      if (!binding || !binding.path.isVariableDeclarator()) {
        return false;
      }

      return Boolean(binding.path.get("init").isIdentifier());
    }

    return false;
  }

  function resolveVariant(name: string, { seed = 7 }: { seed?: number } = {}) {
    const testCase = generateIndirectCallCase({
      seed,
      index: variantIndex(name),
    });
    const programPath = programPathOf(testCase.obfuscated);
    const facts = createIndirectFacts(programPath);
    const holder: CalleeFound = {
      calleePath: findCallee(programPath, isIndirectCandidate),
    };
    const { calleePath } = holder;

    expect(calleePath, name).toBeTruthy();

    if (calleePath === null) {
      throw new Error(`expected an indirect candidate for ${name}`);
    }

    return {
      testCase,
      result: resolveIndirectCallee(calleePath, facts),
    };
  }

  it("accepts alias-table with a fact-proven computed key", () => {
    const { result } = resolveVariant("alias-table");

    expect(result.ok).toBe(true);
    expect(result.evidence.tableKind).toBe("alias-table");
    expect(result.evidence.keySource).toBe("constant");
    expect(result.evidence.keyType).toBe("string");
    expect(result.evidence.tableKey).toBe("a");
  });

  it("classifies object-pool static and numeric keys for accept codes", () => {
    const staticKey = resolveVariant("object-pool-static-key").result;
    const numericKey = resolveVariant("object-pool-numeric-key").result;

    expect(staticKey.ok).toBe(true);
    expect(staticKey.evidence.tableKind).toBe("object-pool");
    expect(staticKey.evidence.keySource).toBe("constant");
    expect(staticKey.evidence.keyType).toBe("string");

    expect(numericKey.ok).toBe(true);
    expect(numericKey.evidence.tableKind).toBe("object-pool");
    expect(numericKey.evidence.keySource).toBe("constant");
    expect(numericKey.evidence.keyType).toBe("number");
  });

  it("classifies array and factory tables for accept codes", () => {
    const array = resolveVariant("array-table-index").result;
    const factory = resolveVariant("factory-table").result;

    expect(array.ok).toBe(true);
    expect(array.evidence.tableKind).toBe("array-table");

    expect(factory.ok).toBe(true);
    expect(factory.evidence.tableKind).toBe("factory-table");
  });

  it("reports table-reassigned for a mutable table binding", () => {
    const { result } = resolveVariant("refuse-mutable-table");

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("mutable-binding");
    expect(result.evidence.code).toBe("table-reassigned");
  });

  it("reports argument-as-value when a table method is stored", () => {
    const { result } = resolveVariant("refuse-identity-escape");

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("identity-escape");
    expect(result.evidence.code).toBe("argument-as-value");
  });
});
