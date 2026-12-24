import { parse, parseExpression } from "@babel/parser";
import type { ParserOptions } from "@babel/parser";
import traverseModule from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { buildCPG } from "@cj/analysis/cpg.js";
import { highest, rankOf } from "@cj/analysis/eff.js";
import {
  addOp,
  createBlock,
  createModule,
  createRegion,
  structuralDigest,
} from "@cj/analysis/ir-core.js";
import type {
  IRAttributeValue,
  IRAttributes,
  IRSegment,
  IRValue,
  ModuleIR,
} from "@cj/analysis/ir-core.js";
import { liftModule } from "@cj/analysis/ir-lift.js";
import { UNLOWERED } from "@cj/analysis/ir-ops.js";
import { renderModule } from "@cj/analysis/ir-print.js";
import { buildModuleIR, buildProgramIR } from "@cj/analysis/ir.js";
import { solveMonotone } from "@cj/analysis/lattice.js";
import { mayBeObject } from "@cj/analysis/op-ast.js";
import { childPaths } from "@cj/analysis/reference-path.js";
import { createBindingTable } from "@cj/analysis/references.js";
import type { ReferenceBindingTable } from "@cj/analysis/references.js";
import { describe, expect, it } from "vitest";

import { buildFixture } from "./analysis/helpers.js";

const traverse = traverseModule;

function requireValue<T>(value: T | null | undefined, label = "value") {
  if (value == null) {
    throw new Error(`missing ${label}`);
  }

  return value;
}

function prepareModule(code: string, parserOptions: ParserOptions = {}) {
  const ast = parse(code, {
    sourceType: "unambiguous",
    ...parserOptions,
  });
  let programPath: NodePath<t.Program> | null = null;

  traverse(ast, {
    Program(path: NodePath<t.Program>) {
      programPath = path;
      path.stop();
    },
  });

  const resolved = requireValue(programPath, "Program path");

  return {
    ast,
    programPath: resolved,
    table: createBindingTable(),
    module: buildModuleIR(resolved, { table: createBindingTable() }),
  };
}

function lower(code: string, parserOptions: ParserOptions = {}) {
  const ast = parse(code, {
    sourceType: "unambiguous",
    ...parserOptions,
  });
  let programPath: NodePath<t.Program> | null = null;

  traverse(ast, {
    Program(path: NodePath<t.Program>) {
      programPath = path;
      path.stop();
    },
  });

  const resolved = requireValue(programPath, "Program path");

  return buildModuleIR(resolved, { table: createBindingTable() });
}

function findOp(module: ModuleIR, name: string) {
  return requireValue(
    module.ops.find((op) => op.name === name),
    `op ${name}`
  );
}

function singleValue(segment: IRSegment | undefined, label = "segment") {
  if (segment === null || segment === undefined || Array.isArray(segment)) {
    throw new Error(`missing ${label}`);
  }

  if (typeof segment !== "object") {
    throw new Error(`missing ${label}`);
  }

  // SAFETY: a non-null, non-array IRSegment is a single IRValue projection.
  return segment as IRValue;
}

function render(module: ModuleIR) {
  // SAFETY: ModuleIR produced by buildModuleIR satisfies renderModule's input contract.
  return renderModule(module as Parameters<typeof renderModule>[0]);
}

describe("wave7 lattice hardening", () => {
  it("derives missing predecessor neighbors from successors instead of seeding entryState", () => {
    const result = solveMonotone({
      nodeIds: [0, 1],
      successors: new Map([
        [0, [{ to: 1 }]],
        [1, []],
      ]),
      predecessors: new Map([[0, []]]),
      entryState: 1,
      transfer(nodeId, state) {
        return nodeId === 0 ? state + 1 : state;
      },
      join(left, right) {
        return left + right;
      },
      equal: Object.is,
    });

    expect(result.outStates.get(0)).toBe(2);
    expect(result.outStates.get(1)).toBe(2);
    expect(result.converged).toBe(true);
  });

  it("skips unreachable nodes or keeps them at bottom with explicit entries", () => {
    const skipped = solveMonotone({
      nodeIds: [0, 1, 2],
      successors: new Map([
        [0, [{ to: 1 }]],
        [1, []],
        [2, []],
      ]),
      predecessors: new Map([
        [0, []],
        [1, [{ from: 0 }]],
        [2, []],
      ]),
      entryIds: [0],
      entryState: 1,
      transfer(_nodeId, state) {
        return state + 1;
      },
      join(left, right) {
        return left + right;
      },
      equal: Object.is,
    });

    expect(skipped.outStates.has(2)).toBe(false);
    expect(skipped.outStates.get(1)).toBe(3);

    const bounded = solveMonotone({
      nodeIds: [0, 1, 2],
      successors: new Map([
        [0, [{ to: 1 }]],
        [1, []],
        [2, []],
      ]),
      predecessors: new Map([
        [0, []],
        [1, [{ from: 0 }]],
        [2, []],
      ]),
      entryIds: [0],
      entryState: 1,
      bottom: 0,
      transfer(_nodeId, state) {
        return state + 1;
      },
      join(left, right) {
        return left + right;
      },
      equal: Object.is,
    });

    expect(bounded.outStates.get(2)).toBe(0);
    expect(bounded.outStates.get(1)).toBe(3);
  });

  it("rejects out-of-graph edges, duplicate nodes and malformed inputs", () => {
    expect(() =>
      solveMonotone({
        nodeIds: [0],
        successors: new Map([[0, [{ to: 99 }]]]),
        predecessors: new Map([[0, []]]),
        entryState: 0,
        transfer(_nodeId, state) {
          return state;
        },
        join(left: number, right: number) {
          return left + right;
        },
      })
    ).toThrow(/unknown node/);

    expect(() =>
      solveMonotone({
        nodeIds: [0, 0],
        successors: new Map(),
        predecessors: new Map(),
        entryState: 0,
        transfer(_nodeId, state) {
          return state;
        },
        join(left: number, right: number) {
          return left + right;
        },
      })
    ).toThrow(/duplicate node/);
  });
});

describe("wave7 effect rank hardening", () => {
  it("rejects unknown and non-iterable categories in highest()", () => {
    const bogus = "bogus";
    // SAFETY: deliberately invalid category exercises the closed lattice refusal.
    const invalid = bogus as never;

    expect(() => highest([invalid])).toThrow(/unknown effect category/);
    expect(() => highest(["read", invalid])).toThrow(/unknown effect category/);

    // SAFETY: invalid runtime inputs exercise highest() validation.
    const nullInput = null as never;
    // SAFETY: invalid string input exercises highest() validation.
    const stringInput = "read" as never;

    expect(() => highest(nullInput)).toThrow(TypeError);
    expect(() => highest(stringInput)).toThrow(TypeError);
    expect(rankOf("bogus")).toBe(-1);
  });
});

describe("wave7 op-ast mayBeObject hardening", () => {
  it("is conservative for unknown identifiers, calls and members", () => {
    for (const code of ["a", "f()", "a.b", "a?.[b]", "new C()", "a[i]"]) {
      expect(mayBeObject(parseExpression(code)), code).toBe(true);
    }

    for (const code of [
      "1",
      "'x'",
      "true",
      "null",
      "1n",
      "typeof x",
      "1 + 2",
    ]) {
      expect(mayBeObject(parseExpression(code)), code).toBe(false);
    }
  });

  it("fails closed on missing fields, cycles and excessive depth", () => {
    // SAFETY: malformed nodes are intentionally incomplete to exercise guards.
    const missing = { type: "SequenceExpression" } as t.Node;

    expect(mayBeObject(missing)).toBe(true);

    // SAFETY: malformed parenthesized node exercises missing-expression guard.
    const missingParen = { type: "ParenthesizedExpression" } as t.Node;

    expect(mayBeObject(missingParen)).toBe(true);

    const parsed = parseExpression("(1)", {
      createParenthesizedExpressions: true,
    });

    if (!t.isParenthesizedExpression(parsed)) {
      throw new Error("expected a parenthesized expression");
    }

    parsed.expression = parsed;

    expect(mayBeObject(parsed)).toBe(true);

    const deep = parseExpression(`${"(".repeat(300)}1${")".repeat(300)}`, {
      createParenthesizedExpressions: true,
    });

    expect(mayBeObject(deep)).toBe(true);
  });
});

describe("wave7 IR lifting hardening", () => {
  it("rejects prototype and structural trivia keys", () => {
    const { module } = prepareModule("let x = 1; x + 2;");
    const identifier = findOp(module, "jsir.identifier");
    const trivia = identifier.trivia;

    Object.defineProperty(trivia, "__proto__", {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });

    expect(() => liftModule(module)).toThrow(/disallowed trivia key __proto__/);
  });

  it("rejects type mutation and malformed trivia values", () => {
    const first = prepareModule("x;").module;
    const identifier = findOp(first, "jsir.identifier");
    Reflect.set(identifier.trivia, "type", "NumericLiteral");

    expect(() => liftModule(first)).toThrow(/disallowed trivia key type/);

    const second = prepareModule("x;").module;
    const located = findOp(second, "jsir.identifier");
    Reflect.set(located.trivia, "loc", "not-a-location");

    expect(() => liftModule(second)).toThrow(/trivia\.loc/);
  });

  it("rejects null origins, cycles, malformed children and missing attributes", () => {
    const jsx = lower("const node = <div />;", { plugins: ["jsx"] });
    const unlowered = findOp(jsx, UNLOWERED);
    Reflect.set(unlowered, "origin", null);

    expect(() => liftModule(jsx)).toThrow(/origin/);

    const cyclicModule = lower("x = 1;");
    const statement = findOp(cyclicModule, "jsir.expression_statement");
    const value = singleValue(statement.segments.expression);
    statement.segments.expression = { ...value, def: statement };

    expect(() => liftModule(cyclicModule)).toThrow(/cyclic/);

    const malformedChild = lower("[1, 2];");
    const array = findOp(malformedChild, "jsir.array_expression");
    array.segments.elements = [null];

    expect(() => liftModule(malformedChild)).toThrow(/malformed IR value/);

    const missingAttr = lower("x;");
    const identifier = findOp(missingAttr, "jsir.identifier");
    Reflect.deleteProperty(identifier.attributes, "name");

    expect(() => liftModule(missingAttr)).toThrow(/missing attribute name/);
  });

  it("rejects malformed meta_property attributes instead of coercing", () => {
    const module = lower("function f() { return new.target; }");
    const meta = findOp(module, "jsir.meta_property");
    Reflect.set(meta.attributes, "meta", null);

    expect(() => liftModule(module)).toThrow(/meta_property\.meta/);
  });
});

describe("wave7 structural digest hardening", () => {
  function digestWithAttributes(attributes: IRAttributes) {
    const module = createModule();

    addOp(module, {
      name: "jsir.numeric_literal",
      attributes,
      result: false,
    });

    return structuralDigest(module);
  }

  it("fails closed on cyclic and over-deep attributes", () => {
    const cyclic: Record<string, IRAttributeValue> = {};
    cyclic.self = cyclic;

    expect(() => digestWithAttributes({ value: cyclic })).toThrow(
      /cyclic attribute/
    );

    let deep: IRAttributeValue = 1;

    for (let index = 0; index < 300; index++) {
      deep = { next: deep };
    }

    expect(() => digestWithAttributes({ value: deep })).toThrow(/depth/);
  });

  it("encodes types canonically without delimiter collisions", () => {
    const numberDigest = digestWithAttributes({ value: 1 });
    const stringDigest = digestWithAttributes({ value: "1" });
    const bigintDigest = digestWithAttributes({ value: 1n });
    const collisionA = digestWithAttributes({ a: "b,c=d" });
    const collisionB = digestWithAttributes({ a: "b", c: "d" });

    expect(new Set([numberDigest, stringDigest, bigintDigest]).size).toBe(3);
    expect(collisionA).not.toBe(collisionB);
  });

  it("includes block and region membership", () => {
    const first = createModule();
    const firstRoot = addOp(first, {
      name: "jsir.program",
      attributes: { sourceType: "script" },
      result: false,
    });
    createRegion(first, firstRoot, "body", "stmts");
    addOp(first, { name: "jsir.empty_statement", result: false });

    const second = createModule();
    const secondRoot = addOp(second, {
      name: "jsir.program",
      attributes: { sourceType: "script" },
      result: false,
    });
    const region = createRegion(second, secondRoot, "body", "stmts");
    addOp(second, {
      name: "jsir.empty_statement",
      block: region.block,
      result: false,
    });

    expect(structuralDigest(first)).not.toBe(structuralDigest(second));

    const unused = createBlock(createModule(), null);

    expect(unused.ops).toEqual([]);
  });
});

describe("wave7 IR print hardening", () => {
  it("rejects unknown layouts and malformed operands", () => {
    const { module } = prepareModule("let x = 1;");
    const body = requireValue(
      requireValue(module.root, "root").regions.body?.block,
      "body block"
    );

    addOp(module, {
      name: "jsir.unknown_layout",
      block: body,
      attributes: {},
      result: false,
    });

    expect(() => render(module)).toThrow(/unknown op/);

    const malformed = prepareModule("x + 1;").module;
    const binary = findOp(malformed, "jsir.binary_expression");
    binary.operands.push({ id: Number.NaN, def: binary });

    expect(() => render(malformed)).toThrow(/malformed operands value id/);
  });

  it("renders extra results, extra regions and type-preserving values", () => {
    const { module } = prepareModule("let x = 1;");
    const root = requireValue(module.root, "root");
    const numeric = findOp(module, "jsir.numeric_literal");

    numeric.results.push({ id: 99, def: numeric });
    createRegion(module, root, "extraRegion", "stmts");
    Object.assign(numeric.attributes, {
      nothing: undefined,
      nan: Number.NaN,
      negZero: -0,
      posInf: Infinity,
      negInf: -Infinity,
      big: 1n,
      nil: null,
      text: "1",
    });

    const text = render(module);

    expect(text).toContain("%99");
    expect(text).toContain("{ // extraRegion: stmts");
    expect(text).toContain("nothing = undefined");
    expect(text).toContain("nan = NaN");
    expect(text).toContain("negZero = -0");
    expect(text).toContain("posInf = Infinity");
    expect(text).toContain("negInf = -Infinity");
    expect(text).toContain("big = 1n");
    expect(text).toContain("nil = none");
    expect(text).toContain('text = "1"');
  });

  it("rejects cyclic op graphs and malformed regions", () => {
    const { module } = prepareModule("let x = 1;");
    const root = requireValue(module.root, "root");
    const body = requireValue(root.regions.body?.block, "body block");
    body.ops.push(root);

    expect(() => render(module)).toThrow(/cyclic/);

    const malformed = prepareModule("let x = 1;").module;
    const rootRegion = requireValue(
      requireValue(malformed.root, "root").regions.body
    );

    Reflect.set(rootRegion, "kind", 42);

    expect(() => render(malformed)).toThrow(/region body needs a kind/);
  });
});

describe("wave7 program IR reference binding validation", () => {
  it("accepts matching external references and rejects mismatched tables", () => {
    const fixture = buildFixture("function f() { return 1; } f();");
    const ir = buildProgramIR(fixture);
    const matched = buildProgramIR(fixture, {
      table: ir.table,
      referencesById: ir.referencesById,
    });

    expect(matched.ops).toHaveLength(ir.ops.length);
    expect(() =>
      buildProgramIR(fixture, {
        table: createBindingTable(),
        referencesById: ir.referencesById,
      })
    ).toThrow(/table mismatch/);

    expect(() =>
      buildProgramIR(fixture, { table: ir.table, referencesById: new Map() })
    ).toThrow(/missing references/);

    const extra = new Map(ir.referencesById);
    extra.set(999, requireValue([...ir.referencesById.values()][0]));

    expect(() =>
      buildProgramIR(fixture, { table: ir.table, referencesById: extra })
    ).toThrow(/unexpected cfg/);

    const invalidTable: ReferenceBindingTable = Object.create(null);

    expect(() => buildProgramIR(fixture, { table: invalidTable })).toThrow(
      /keyOf/
    );
  });
});

describe("wave7 DUG intra-node flow hardening", () => {
  it("only links uses to definitions with matching binding and access path", () => {
    const cpg = buildCPG(
      buildFixture("function f(x) { x = x + 1; return x; }")
    );
    const nodesById = new Map(cpg.nodes.map((node) => [node.id, node]));
    const flows = cpg.edges.filter((edge) => edge.kind === "FLOWS_TO");

    expect(flows.length).toBeGreaterThan(0);

    for (const edge of flows) {
      const from = requireValue(nodesById.get(edge.from), "from node");
      const to = requireValue(nodesById.get(edge.to), "to node");

      expect(from.bindingKey).toBe(to.bindingKey);
      expect(from.accessPath).toBe(to.accessPath);
    }
  });

  it("does not link unrelated same-node bindings", () => {
    const cpg = buildCPG(
      buildFixture("function f(a) { const b = a; return b; }")
    );

    expect(cpg.edges.filter((edge) => edge.kind === "FLOWS_TO")).toEqual([]);
  });
});

describe("wave7 reference child path filtering", () => {
  it("filters nullish entries and sparse holes", () => {
    const ast = parse("[a,,b];", { sourceType: "script" });
    let arrayPath: NodePath<t.ArrayExpression> | null = null;

    traverse(ast, {
      ArrayExpression(path: NodePath<t.ArrayExpression>) {
        arrayPath = path;
        path.stop();
      },
    });

    const resolved = requireValue(arrayPath, "ArrayExpression path");
    const paths = childPaths(resolved, "elements");

    expect(paths).toHaveLength(2);
    expect(paths.map((path) => path.node?.type ?? null)).toEqual([
      "Identifier",
      "Identifier",
    ]);
  });
});
