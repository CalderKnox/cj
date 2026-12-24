import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parse, parseExpression } from "@babel/parser";
import type { NodePath } from "@babel/traverse";
import _traverse from "@babel/traverse";
import * as t from "@babel/types";
import {
  isArithmeticBody,
  isWritePosition,
} from "@cj/core/shared/ast-predicates.js";
import { boundaryValues } from "@cj/core/shared/boundary-values.js";
import { evaluateConstant } from "@cj/core/shared/constant-eval.js";
import { solveImmediateDominators } from "@cj/core/shared/dominators.js";
import {
  dependencyCycles,
  reachableFrom,
} from "@cj/core/shared/graph-traversal.js";
import { transformSync } from "@cj/core/utils/babel.js";
import {
  assertNoPathCollision,
  readTextFile,
  writeTextFile,
} from "@cj/core/utils/fs.js";
import { isAlive } from "@cj/core/utils/path.js";
import {
  findDeclarator,
  functionPathOfBinding,
  isNonWritableGlobalBinding,
} from "@cj/core/utils/scope.js";
import {
  PURE_STRING_METHOD_NAMES,
  PURE_STRING_METHOD_NAME_SET,
} from "@cj/core/utils/string-method-names.js";
import { afterEach, describe, expect, it, vi } from "vitest";

const traverse = _traverse;
const temporaryDirectories: string[] = [];

function tempDirectory() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cj-wave6-core-"));

  temporaryDirectories.push(directory);

  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { force: true, recursive: true });
  }

  vi.restoreAllMocks();
});

function programPathOf(
  code: string,
  sourceType: "script" | "module" = "script",
  createParenthesizedExpressions = false
) {
  const ast = parse(code, { sourceType, createParenthesizedExpressions });
  let programPath: NodePath<t.Program> | null = null;

  traverse(ast, {
    Program(path: NodePath<t.Program>) {
      programPath = path;
      path.stop();
    },
  });

  // SAFETY: the Program visitor runs before traverse returns.
  const result = programPath as NodePath<t.Program> | null;

  if (result === null) {
    throw new Error("fixture has no Program");
  }

  return result;
}

function bindingOf(programPath: NodePath<t.Program>, name: string) {
  const binding = programPath.scope.getBinding(name);

  if (!binding) {
    throw new Error(`missing binding ${name}`);
  }

  return binding;
}

function expressionPathOf(source: string) {
  const ast = parse(`(${source});`, { sourceType: "script" });
  let expressionPath: NodePath<t.Expression> | null = null;

  traverse(ast, {
    ExpressionStatement(path: NodePath<t.ExpressionStatement>) {
      // SAFETY: a parenthesized expression statement always has one Expression child.
      expressionPath = path.get("expression") as NodePath<t.Expression>;
      path.stop();
    },
  });

  // SAFETY: the ExpressionStatement visitor runs before traverse returns.
  const result = expressionPath as NodePath<t.Expression> | null;

  if (result === null) {
    throw new Error("fixture has no expression");
  }

  return result;
}

describe("constant evaluation nullish equality", () => {
  it("short-circuits loose equality against null and undefined", () => {
    const cases: readonly (readonly [string, boolean])[] = [
      ["({toString: 5}) == null", false],
      ["({toString: 5}) != null", true],
      ["({toString: 5}) == void 0", false],
      ["({toString: 5}) != void 0", true],
      ["void 0 == null", true],
      ["null == void 0", true],
      ["null != void 0", false],
    ];

    for (const [source, expected] of cases) {
      expect(
        evaluateConstant(parseExpression(source), {
          assumeCleanPrototypes: true,
        }),
        source
      ).toEqual({ ok: true, value: expected });
    }

    expect(
      evaluateConstant(parseExpression("({toString: 5}) == null"))
    ).toEqual({ ok: true, value: false });
    expect(
      evaluateConstant(parseExpression("({toString: 5}) == 0"), {
        assumeCleanPrototypes: true,
      }).ok
    ).toBe(false);
  });
});

describe("boundary values", () => {
  it("keeps finite safe-integer boundaries and still mutates non-finite numbers", () => {
    expect(boundaryValues(5)).toEqual([0, 1, -1, 4, 6]);
    expect(boundaryValues(5.5)).toEqual([0, 1, -1, 4.5, 6.5]);
    expect(boundaryValues(Number.NaN)).toEqual([0, 1, -1]);
    expect(boundaryValues(Number.POSITIVE_INFINITY)).toEqual([0, 1, -1]);
    expect(boundaryValues(Number.NEGATIVE_INFINITY)).toEqual([0, 1, -1]);

    const maxSafe = boundaryValues(Number.MAX_SAFE_INTEGER);

    expect(maxSafe).toEqual([0, 1, -1, Number.MAX_SAFE_INTEGER - 1]);
    expect(maxSafe.every((candidate) => Number.isSafeInteger(candidate))).toBe(
      true
    );

    const minSafe = boundaryValues(Number.MIN_SAFE_INTEGER);

    expect(minSafe).toEqual([0, 1, -1, Number.MIN_SAFE_INTEGER + 1]);
    expect(minSafe.every((candidate) => Number.isSafeInteger(candidate))).toBe(
      true
    );
  });

  it("distinguishes signed zero and covers bigint receivers", () => {
    const negativeZero = boundaryValues(-0);

    expect(negativeZero).toEqual([0, 1, -1]);
    expect(negativeZero.some((candidate) => Object.is(candidate, 0))).toBe(
      true
    );
    expect(negativeZero.some((candidate) => Object.is(candidate, -0))).toBe(
      false
    );
    expect(boundaryValues(1n)).toEqual([0n, -1n, 2n]);
    expect(boundaryValues(0n)).toEqual([1n, -1n]);
    expect(boundaryValues(0)).toEqual([-0, 1, -1]);
  });

  it("preserves existing primitive boundaries", () => {
    expect(boundaryValues("")).toEqual(["a"]);
    expect(boundaryValues("a")).toEqual(["", "aa"]);
    expect(boundaryValues(true)).toEqual([false]);
    expect(boundaryValues(null)).toEqual([0, ""]);
    expect(boundaryValues(undefined)).toEqual([null]);
    expect(boundaryValues(Symbol("x"))).toEqual([]);
    expect(boundaryValues({ a: 1 })).toEqual([]);
  });
});

describe("scope binding resolution", () => {
  it("refuses destructured bindings in declarator and function resolution", () => {
    const program = programPathOf(`
      const { a } = [1, 2];
      const { b } = function () {};
      const c = function () {};
      let d = () => 1;
      const array = [1, 2];
    `);

    expect(findDeclarator(bindingOf(program, "a"))).toBeNull();
    expect(functionPathOfBinding(bindingOf(program, "b"))).toBeNull();

    const cDeclarator = findDeclarator(bindingOf(program, "c"));

    expect(cDeclarator?.node.id).toMatchObject({ name: "c" });
    expect(functionPathOfBinding(bindingOf(program, "c"))?.node.type).toBe(
      "FunctionExpression"
    );
    expect(functionPathOfBinding(bindingOf(program, "d"))?.node.type).toBe(
      "ArrowFunctionExpression"
    );
    expect(findDeclarator(bindingOf(program, "array"))).toBeTruthy();
    expect(findDeclarator(null)).toBeNull();
    expect(functionPathOfBinding(undefined)).toBeNull();
  });

  it("does not classify module bindings as non-writable globals", () => {
    const script = programPathOf('var undefined = "x"; var NaN = 1;');
    const moduleProgram = programPathOf(
      'var undefined = "x"; var NaN = 1;',
      "module"
    );

    expect(isNonWritableGlobalBinding(bindingOf(script, "undefined"))).toBe(
      true
    );
    expect(isNonWritableGlobalBinding(bindingOf(script, "NaN"))).toBe(true);
    expect(
      isNonWritableGlobalBinding(bindingOf(moduleProgram, "undefined"))
    ).toBe(false);
    expect(isNonWritableGlobalBinding(bindingOf(moduleProgram, "NaN"))).toBe(
      false
    );
  });
});

describe("AST predicates", () => {
  it("rejects object-dependent binary operators in arithmetic bodies", () => {
    const params = [t.identifier("a"), t.identifier("b")];

    expect(isArithmeticBody(expressionPathOf("a + b * 2"), params)).toBe(true);
    expect(isArithmeticBody(expressionPathOf("a && b"), params)).toBe(true);
    expect(isArithmeticBody(expressionPathOf("a ? b : 1"), params)).toBe(true);
    expect(isArithmeticBody(expressionPathOf("a in b"), params)).toBe(false);
    expect(isArithmeticBody(expressionPathOf("a instanceof b"), params)).toBe(
      false
    );
    expect(isArithmeticBody(expressionPathOf("delete a"), params)).toBe(false);
    expect(isArithmeticBody(expressionPathOf("a.c"), params)).toBe(false);
    expect(isArithmeticBody(expressionPathOf("a + c"), params)).toBe(false);
  });

  it("recognises parenthesized write targets", () => {
    const program = programPathOf(
      `
        for ((loopTarget) of xs) {}
        ({ a: (patternTarget) } = xs);
        (directTarget) = 1;
        readOnly = (value);
      `,
      "script",
      true
    );
    const identifiers = new Map<string, NodePath<t.Identifier>>();

    program.traverse({
      Identifier(path: NodePath<t.Identifier>) {
        identifiers.set(path.node.name, path);
      },
    });

    const identifier = (name: string) => {
      const found = identifiers.get(name);

      if (!found) {
        throw new Error(`missing identifier ${name}`);
      }

      return found;
    };

    expect(isWritePosition(identifier("loopTarget"))).toBe(true);
    expect(isWritePosition(identifier("patternTarget"))).toBe(true);
    expect(isWritePosition(identifier("directTarget"))).toBe(true);
    expect(isWritePosition(identifier("a"))).toBe(false);
    expect(isWritePosition(identifier("value"))).toBe(false);
  });
});

describe("path liveness", () => {
  it("treats descendants of a removed ancestor as dead", () => {
    const program = programPathOf("var first = 1; var second = 2;");
    const first = program.get("body.0");
    // SAFETY: the first statement is a var declaration with one declarator.
    const declarator = first.get(
      "declarations.0"
    ) as NodePath<t.VariableDeclarator>;
    const identifier = declarator.get("id");

    expect(isAlive(first)).toBe(true);
    expect(isAlive(declarator)).toBe(true);
    expect(isAlive(identifier)).toBe(true);

    first.remove();

    expect(isAlive(first)).toBe(false);
    expect(isAlive(declarator)).toBe(false);
    expect(isAlive(identifier)).toBe(false);
    expect(isAlive(program.get("body.0"))).toBe(true);
    expect(isAlive(null)).toBe(false);
  });
});

describe("Babel wrapper configuration isolation", () => {
  it("keeps project config files disabled even when options request them", () => {
    const directory = tempDirectory();

    fs.writeFileSync(
      path.join(directory, "babel.config.json"),
      "{ invalid",
      "utf8"
    );

    const result = transformSync("var a = 1;", {
      cwd: directory,
      filename: path.join(directory, "input.js"),
      configFile: true,
      babelrc: true,
      sourceType: "script",
    });

    expect(result?.code).toContain("var a = 1;");
  });
});

describe("immediate dominators with malformed order", () => {
  it("treats the root as dominating even when listed after a reachable node", () => {
    const solved = solveImmediateDominators(
      "root",
      ["child", "root"],
      (id) => (id === "child" ? ["root", "child"] : []),
      10
    );

    expect(solved.converged).toBe(true);
    expect(solved.idom.get("child")).toBe("root");
  });
});

describe("graph traversal malformed adjacency", () => {
  it("ignores undefined neighbor entries", () => {
    // A trailing array hole yields `undefined` during iteration at runtime.
    const malformedNeighbors: string[] = ["b"];

    malformedNeighbors.length = 2;

    expect([
      ...reachableFrom<string>("a", (id) =>
        id === "a" ? malformedNeighbors : []
      ),
    ]).toEqual(["a", "b"]);

    const adjacency = new Map<string, readonly string[]>([
      ["a", malformedNeighbors],
      ["b", ["a"]],
    ]);

    expect([...dependencyCycles(adjacency)]).toEqual([
      { target: "a", path: ["a", "b", "a"] },
    ]);
  });
});

describe("string method name classification", () => {
  it("includes pure trim aliases and excludes impure methods", () => {
    expect(PURE_STRING_METHOD_NAMES).toEqual(
      expect.arrayContaining(["trimLeft", "trimRight"])
    );
    expect(PURE_STRING_METHOD_NAME_SET.size).toBe(
      PURE_STRING_METHOD_NAMES.length
    );

    for (const name of PURE_STRING_METHOD_NAMES) {
      expect(PURE_STRING_METHOD_NAME_SET.has(name), name).toBe(true);
      expect(Reflect.get(String.prototype, name)).toBeTypeOf("function");
    }

    for (const name of [
      "split",
      "match",
      "replace",
      "replaceAll",
      "normalize",
      "localeCompare",
      "toLocaleUpperCase",
      "toLocaleLowerCase",
    ]) {
      expect(PURE_STRING_METHOD_NAME_SET.has(name), name).toBe(false);
    }
  });
});

describe("filesystem primitives", () => {
  it.skipIf(process.platform === "win32")(
    "preserves existing file permissions under a restrictive umask",
    () => {
      const directory = tempDirectory();
      const target = path.join(directory, "mode.js");

      fs.writeFileSync(target, "old", "utf8");
      fs.chmodSync(target, 0o640);
      const previousUmask = process.umask(0o077);

      try {
        writeTextFile(target, "new");
      } finally {
        process.umask(previousUmask);
      }

      expect(readTextFile(target)).toBe("new");
      expect(fs.statSync(target).mode & 0o777).toBe(0o640);
    }
  );

  it("writes files whose basename is close to the path component limit", () => {
    const directory = tempDirectory();
    const name = "a".repeat(240);
    const target = path.join(directory, name);

    writeTextFile(target, "long");

    expect(readTextFile(target)).toBe("long");
    expect(fs.readdirSync(directory)).toEqual([name]);
  });

  it("resolves symlink dot-dot segments like the operating system", () => {
    const directory = tempDirectory();
    const real = path.join(directory, "real");
    const deep = path.join(real, "deep");
    const link = path.join(directory, "link");

    fs.mkdirSync(deep, { recursive: true });
    fs.symlinkSync(deep, link, "dir");
    const input = path.join(real, "input.js");

    fs.writeFileSync(input, "input", "utf8");

    const inputViaLink = `${link}/../input.js`;

    expect(() => assertNoPathCollision(input, [inputViaLink])).toThrow(
      /input file/
    );

    const outputViaLink = `${link}/../out.js`;

    assertNoPathCollision(input, [outputViaLink]);
    writeTextFile(outputViaLink, "new");

    expect(readTextFile(path.join(real, "out.js"))).toBe("new");
    expect(fs.existsSync(path.join(directory, "out.js"))).toBe(false);
  });

  it("keeps a conflicting pre-existing temp file when exclusive creation fails", () => {
    const directory = tempDirectory();
    const target = path.join(directory, "out.js");
    const originalOpen = fs.openSync;
    let intercept = true;

    vi.spyOn(fs, "openSync").mockImplementation((filePath, flags, mode) => {
      if (
        intercept &&
        typeof filePath === "string" &&
        filePath.endsWith(".tmp")
      ) {
        intercept = false;

        try {
          fs.writeFileSync(filePath, "sentinel", "utf8");
        } finally {
          intercept = true;
        }

        throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
      }

      return originalOpen(filePath, flags, mode);
    });

    expect(() => writeTextFile(target, "new")).toThrow(/EEXIST/);
    expect(fs.existsSync(target)).toBe(false);

    const temps = fs
      .readdirSync(directory)
      .filter((name) => name.endsWith(".tmp"));

    expect(temps).toHaveLength(1);

    const [temp] = temps;

    if (temp) {
      expect(fs.readFileSync(path.join(directory, temp), "utf8")).toBe(
        "sentinel"
      );
    }
  });
});
