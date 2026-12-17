import { parse } from "@babel/parser";
import type { NodePath } from "@babel/traverse";
import _traverse from "@babel/traverse";
import * as t from "@babel/types";
import { collectGlobalTaint } from "@cj/core/utils/globals.js";
import { createStats } from "@cj/restore/model/stats.js";
import { applyInline } from "@cj/restore/transformer/inline/apply-inline.js";
import { validateFreeReferences } from "@cj/restore/transformer/inline/free-references.js";
import { runIndirectCallPass } from "@cj/restore/transformer/inline/indirect-call-pass.js";
import {
  createIndirectFacts,
  resolveIndirectCallee,
} from "@cj/restore/transformer/inline/indirect-callee.js";
import {
  resolveInlineFunction,
  resolvePoolMethod,
} from "@cj/restore/transformer/inline/resolve-function.js";
import { getReturnExpressionPath } from "@cj/restore/transformer/inline/return-expression.js";
import { resolveLiteralTables } from "@cj/restore/transformer/reference/index.js";
import { runEs6SyntaxPass } from "@cj/restore/transformer/syntax/es6.js";
import {
  HELPER_SOURCES,
  runTypeScriptHelpersPass,
} from "@cj/restore/transformer/typescript/helpers.js";
import { deobfuscate } from "cj";
import { describe, expect, it } from "vitest";

import { execute, normalize } from "./fixture-execution.js";

const traverse = _traverse;

type CallPath = NodePath<t.CallExpression>;
type MatchCallee = (callee: NodePath<t.CallExpression["callee"]>) => boolean;

interface ProgramPathHolder {
  path: NodePath<t.Program> | null;
}

interface CallPathHolder {
  path: CallPath | null;
}

interface FunctionPathHolder {
  path: NodePath<t.FunctionDeclaration> | null;
}

function programPathOf(code: string) {
  const ast = parse(code, { sourceType: "script" });
  const holder: ProgramPathHolder = { path: null };

  traverse(ast, {
    Program(path: NodePath<t.Program>) {
      holder.path = path;
      path.stop();
    },
  });

  if (holder.path === null) {
    throw new Error("fixture has no Program");
  }

  return holder.path;
}

function findCallPath(programPath: NodePath<t.Program>, matches: MatchCallee) {
  const holder: CallPathHolder = { path: null };

  programPath.traverse({
    CallExpression(path: CallPath) {
      if (holder.path) {
        return;
      }

      if (matches(path.get("callee"))) {
        holder.path = path;
      }
    },
  });

  if (holder.path === null) {
    throw new Error("fixture has no matching call");
  }

  return holder.path;
}

function findIdentifierCall(programPath: NodePath<t.Program>, name: string) {
  return findCallPath(programPath, (callee) => callee.isIdentifier({ name }));
}

function findMemberCall(
  programPath: NodePath<t.Program>,
  objectName: string,
  propertyName: string
) {
  return findCallPath(programPath, (callee) => {
    if (!callee.isMemberExpression()) {
      return false;
    }

    const node = callee.node;

    if (callee.node.computed) {
      return false;
    }

    return (
      t.isIdentifier(node.object, { name: objectName }) &&
      t.isIdentifier(node.property, { name: propertyName })
    );
  });
}

function evalStatement(source: string) {
  return t.expressionStatement(
    t.callExpression(t.identifier("eval"), [t.stringLiteral(source)])
  );
}

function directTargetOf(callPath: CallPath) {
  const calleePath = callPath.get("callee");

  if (!calleePath.isIdentifier()) {
    throw new Error("expected identifier callee");
  }

  const binding = calleePath.scope.getBinding(calleePath.node.name);

  if (!binding?.path.isFunctionDeclaration()) {
    throw new Error("expected function declaration binding");
  }

  const targetPath = binding.path;

  return {
    targetPath,
    targetNode: targetPath.node,
    // SAFETY: fixtures only use simple identifier parameters; applyInline
    // rejects any other shape before reading them.
    params: targetPath.node.params as t.Identifier[],
    binding,
    containerBinding: null,
  };
}

function appendDirectEvalToFunction(
  programPath: NodePath<t.Program>,
  functionName: string,
  source: string
) {
  const holder: FunctionPathHolder = { path: null };

  programPath.traverse({
    FunctionDeclaration(path: NodePath<t.FunctionDeclaration>) {
      if (!holder.path && path.node.id?.name === functionName) {
        holder.path = path;
      }
    },
  });

  if (holder.path === null) {
    throw new Error(`missing function declaration ${functionName}`);
  }

  holder.path.node.body.body.unshift(evalStatement(source));
  programPath.scope.crawl();
}

describe("wave7 inline hardening: acceptance", () => {
  it("keeps inlining pure local functions and pool methods", () => {
    expect(
      normalize(
        deobfuscate("function add(a, b) { return a + b; } var x = add(1, 2);")
      )
    ).toContain("var x = 3;");

    expect(
      normalize(deobfuscate("const P = { m: x => x + 1 }; var out = P.m(1);"))
    ).toContain("var out = 2;");
  });
});

describe("wave7 inline hardening: direct eval boundary", () => {
  it("preserves runtime behavior when direct eval creates a caller binding", () => {
    const code = `(function (y) {
      function f() { return y; }
      function g() { eval("var y=2"); return f(); }
      return g();
    })(1)`;
    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("f()");
  });

  it("rejects applyInline when the program contains direct eval", () => {
    const code = `(function (y) {
      function f() { return y; }
      function g() { eval("var y=2"); return f(); }
      return g();
    })(1)`;
    const programPath = programPathOf(code);
    const callPath = findIdentifierCall(programPath, "f");
    const applied = applyInline(callPath, directTargetOf(callPath));

    expect(applied.ok).toBe(false);

    if (!applied.ok) {
      expect(applied.check).toBe("dynamic-scope-clean");
      expect(applied.code).toBe("direct-eval");
    }
  });

  it("rejects applyInline when only an enclosing with statement exists", () => {
    const code = "with (o) { function f(x) { return x; } f(1); }";
    const programPath = programPathOf(code);
    const callPath = findIdentifierCall(programPath, "f");
    const applied = applyInline(callPath, directTargetOf(callPath));

    expect(applied.ok).toBe(false);

    if (!applied.ok) {
      expect(applied.check).toBe("dynamic-scope-clean");
      expect(applied.code).toBe("with-statement");
    }
  });

  it("refuses inlining after direct eval is added to a warm AST", () => {
    const code = `(function (y) {
      function f() { return y; }
      function g() { return f(); }
      return g();
    })(1)`;
    const programPath = programPathOf(code);
    const firstCall = findIdentifierCall(programPath, "f");
    const firstCallee = firstCall.get("callee");

    expect(firstCallee.isIdentifier()).toBe(true);

    if (!firstCallee.isIdentifier()) {
      throw new Error("expected identifier callee");
    }

    expect(resolveInlineFunction(firstCallee)).not.toBeNull();

    // Warm the process-wide dynamic-scope memo before mutating the AST.
    collectGlobalTaint(programPath);
    appendDirectEvalToFunction(programPath, "g", "var y=2");

    const mutatedCall = findIdentifierCall(programPath, "f");
    const mutatedCallee = mutatedCall.get("callee");

    if (!mutatedCallee.isIdentifier()) {
      throw new Error("expected identifier callee");
    }

    expect(resolveInlineFunction(mutatedCallee)).toBeNull();
    expect(applyInline(mutatedCall, directTargetOf(mutatedCall)).ok).toBe(
      false
    );

    const mutatedTarget = directTargetOf(mutatedCall);
    const mutatedReturn = getReturnExpressionPath(
      mutatedTarget.targetPath,
      mutatedTarget.targetNode
    );

    if (!mutatedReturn) {
      throw new Error("fixture has no return expression");
    }

    expect(
      validateFreeReferences(
        mutatedReturn,
        new Set(),
        mutatedTarget.binding,
        mutatedCall
      )
    ).toBe(false);
  });
});

describe("wave7 inline hardening: fresh per-pass facts", () => {
  it("does not reuse member writes cached before AST mutation", () => {
    const code = "var y = 1; function f() { return y; } var out = f();";
    const programPath = programPathOf(code);
    const firstCall = findIdentifierCall(programPath, "f");
    const firstTarget = directTargetOf(firstCall);
    const firstReturn = getReturnExpressionPath(
      firstTarget.targetPath,
      firstTarget.targetNode
    );

    if (!firstReturn) {
      throw new Error("fixture has no return expression");
    }

    expect(
      validateFreeReferences(
        firstReturn,
        new Set(),
        firstTarget.binding,
        firstCall
      )
    ).toBe(true);

    programPath.node.body.push(
      t.expressionStatement(
        t.assignmentExpression(
          "=",
          t.memberExpression(t.identifier("globalThis"), t.identifier("y")),
          t.numericLiteral(2)
        )
      )
    );
    programPath.scope.crawl();

    const mutatedCall = findIdentifierCall(programPath, "f");
    const mutatedTarget = directTargetOf(mutatedCall);
    const mutatedReturn = getReturnExpressionPath(
      mutatedTarget.targetPath,
      mutatedTarget.targetNode
    );

    if (!mutatedReturn) {
      throw new Error("fixture has no return expression");
    }

    expect(
      validateFreeReferences(
        mutatedReturn,
        new Set(),
        mutatedTarget.binding,
        mutatedCall
      )
    ).toBe(false);
    expect(applyInline(mutatedCall, mutatedTarget).ok).toBe(false);
  });

  it("does not reuse pool member writes cached before AST mutation", () => {
    const code = "var P = { m: function () { return 2; } }; var out = P.m();";
    const programPath = programPathOf(code);
    const firstCall = findMemberCall(programPath, "P", "m");

    expect(resolvePoolMethod(firstCall.get("callee"))).not.toBeNull();

    programPath.node.body.push(
      t.expressionStatement(
        t.assignmentExpression(
          "=",
          t.memberExpression(t.identifier("globalThis"), t.identifier("P")),
          t.objectExpression([
            t.objectProperty(
              t.identifier("m"),
              t.functionExpression(
                null,
                [],
                t.blockStatement([t.returnStatement(t.numericLiteral(999))])
              )
            ),
          ])
        )
      )
    );
    programPath.scope.crawl();

    const mutatedCall = findMemberCall(programPath, "P", "m");

    expect(resolvePoolMethod(mutatedCall.get("callee"))).toBeNull();
  });

  it("does not reuse dynamic scope cached before AST mutation for pools", () => {
    const code = "const P = { m: function () { return 2; } }; var out = P.m();";
    const programPath = programPathOf(code);
    const firstCall = findMemberCall(programPath, "P", "m");

    expect(resolvePoolMethod(firstCall.get("callee"))).not.toBeNull();

    collectGlobalTaint(programPath);
    programPath.node.body.unshift(evalStatement("1"));
    programPath.scope.crawl();

    const mutatedCall = findMemberCall(programPath, "P", "m");

    expect(resolvePoolMethod(mutatedCall.get("callee"))).toBeNull();
  });

  it("refuses indirect resolution after direct eval is added to a warm AST", () => {
    const code = "var T = { a: x => x + 1 }; var out = T.a(1);";
    const programPath = programPathOf(code);
    const firstCall = findMemberCall(programPath, "T", "a");
    const firstFacts = createIndirectFacts(programPath);

    expect(resolveIndirectCallee(firstCall.get("callee"), firstFacts).ok).toBe(
      true
    );

    collectGlobalTaint(programPath);
    programPath.node.body.unshift(evalStatement("T.a = x => 999"));
    programPath.scope.crawl();

    const mutatedCall = findMemberCall(programPath, "T", "a");
    const mutatedFacts = createIndirectFacts(programPath);
    const result = resolveIndirectCallee(
      mutatedCall.get("callee"),
      mutatedFacts
    );

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.reason).toBe("dynamic-scope");
      expect(result.evidence.code).toBe("direct-eval");
    }
  });

  it("refuses indirect call pass candidates under mutated direct eval", () => {
    const code = "var T = { a: x => x + 1 }; var out = T.a(1);";
    const programPath = programPathOf(code);

    collectGlobalTaint(programPath);
    programPath.node.body.unshift(evalStatement("T.a = x => 999"));
    programPath.scope.crawl();

    const stats = createStats();
    runIndirectCallPass(programPath, stats);

    expect(
      stats.decisions.entries.some(
        (entry) =>
          entry.pass === "indirectCall" &&
          entry.verdict === "reject" &&
          entry.code === "direct-eval"
      )
    ).toBe(true);
    expect(findMemberCall(programPath, "T", "a")).toBeTruthy();
  });
});

describe("wave7 hardening: owned passes use fresh dynamic scope", () => {
  it("ES6 pass refuses after direct eval is added to a warm AST", () => {
    const code = "function f() { var x = 1; return x; } f();";
    const programPath = programPathOf(code);

    collectGlobalTaint(programPath);
    programPath.node.body.unshift(evalStatement("1"));
    programPath.scope.crawl();

    const stats = createStats();
    runEs6SyntaxPass(programPath, stats);

    expect(
      stats.decisions.entries.some(
        (entry) =>
          entry.pass === "es6Syntax" &&
          entry.verdict === "reject" &&
          entry.check === "dynamic-scope" &&
          entry.code === "direct-eval"
      )
    ).toBe(true);

    let hasVar = false;

    programPath.traverse({
      VariableDeclaration(path) {
        if (path.node.kind === "var") {
          hasVar = true;
        }
      },
    });

    expect(hasVar).toBe(true);
  });

  it("reference pass refuses after direct eval is added to a warm AST", () => {
    const code = 'var T = ["a"]; var out = T[0];';
    const programPath = programPathOf(code);

    collectGlobalTaint(programPath);
    programPath.node.body.unshift(evalStatement("T[0] = 'b'"));
    programPath.scope.crawl();

    resolveLiteralTables().visitor.Program.exit(programPath);

    let tableMemberFound = false;

    programPath.traverse({
      MemberExpression(path) {
        if (
          t.isIdentifier(path.node.object, { name: "T" }) &&
          t.isNumericLiteral(path.node.property, { value: 0 })
        ) {
          tableMemberFound = true;
        }
      },
    });

    expect(tableMemberFound).toBe(true);
  });

  it("TypeScript helper pass refuses after direct eval is added to a warm AST", () => {
    const helperSource = HELPER_SOURCES.__assign;

    if (helperSource === undefined) {
      throw new Error("missing __assign helper source");
    }

    const code = `(function () {
      var __assign = ${helperSource};
      console.log(1);
      return 1;
    })();`;
    const programPath = programPathOf(code);

    collectGlobalTaint(programPath);
    programPath.node.body.unshift(evalStatement("1"));
    programPath.scope.crawl();

    const stats = createStats();
    const result = runTypeScriptHelpersPass(programPath, stats);

    expect(result?.candidates ?? 0).toBeGreaterThan(0);
    expect(
      stats.decisions.entries.some(
        (entry) =>
          entry.verdict === "reject" &&
          entry.check === "dynamic-scope-clean" &&
          entry.code === "dynamic-scope"
      )
    ).toBe(true);
  });
});
