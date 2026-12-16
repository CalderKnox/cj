import { parse } from "@babel/parser";
import traverseModule from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import type { CallOp } from "@cj/analysis/call-op.js";
import { addOp } from "@cj/analysis/ir-core.js";
import type { ModuleIR } from "@cj/analysis/ir-core.js";
import {
  VERIFIER_CODES,
  verifyModule,
  verifyOp,
  verifyOps,
} from "@cj/analysis/ir-verify.js";
import type { VerifyOpOptions } from "@cj/analysis/ir-verify.js";
import { buildModuleIR } from "@cj/analysis/ir.js";
import { createBindingTable } from "@cj/analysis/references.js";
import { describe, expect, it } from "vitest";

const traverse = traverseModule;

/** 构造只带 `type` / `arguments` 的替身节点。 */
function callNode(type: t.Node["type"], argumentCount: number) {
  // SAFETY: verifyOp reads `node.type` directly and `node.arguments` through
  // Reflect.get; the fixture never needs a fully-formed Babel node.
  return { type, arguments: Array.from({ length: argumentCount }) } as t.Node;
}

function validOp(overrides: Partial<CallOp> = {}) {
  const op = {
    opName: "js.call",
    id: 0,
    cfgId: 0,
    nodeId: 0,
    sourceOrder: 0,
    span: {
      start: { line: 1, column: 0 },
      end: { line: 1, column: 1 },
    },
    attributes: { name: "f" },
    effects: ["call"],
    resolution: "direct",
    targets: ["fn0"],
    reason: null,
    form: "call",
    calleeKind: "identifier",
    receiverPath: null,
    argumentPaths: [],
    argumentKinds: [],
    node: callNode("CallExpression", 0),
    ...overrides,
  };

  // SAFETY: verifyOp only dereferences the fields above; the remaining CallOp
  // fields (`site`, `inputs`, `dialect`, ...) are never read by the verifier.
  return op as CallOp;
}

function codes(op: CallOp, options: VerifyOpOptions = {}) {
  return verifyOp(op, options).map((diagnostic) => diagnostic.code);
}

describe(verifyOp, () => {
  it("accepts a well-formed op", () => {
    expect(codes(validOp(), { requireResolution: true })).toEqual([]);
  });

  it("reports op name, form and callee kind", () => {
    expect(codes(validOp({ opName: "js.callx" }))).toContain("ir/op-name");
    expect(
      codes(
        validOp({
          form: "call",
          node: callNode("NewExpression", 0),
        })
      )
    ).toContain("ir/form");
    expect(codes(validOp({ calleeKind: "bogus" }))).toContain("ir/callee-kind");
  });

  it("rejects a receiver on a non-member call", () => {
    expect(codes(validOp({ receiverPath: "x#b0" }))).toContain("ir/receiver");
  });

  it("requires argument paths and kinds to match the node", () => {
    expect(codes(validOp({ node: callNode("CallExpression", 1) }))).toContain(
      "ir/arg-paths"
    );
    expect(
      codes(
        validOp({
          argumentKinds: ["value"],
          node: callNode("CallExpression", 0),
        })
      )
    ).toContain("ir/arg-paths");
  });

  it("rejects empty, unordered, duplicate or none effects", () => {
    expect(codes(validOp({ effects: [] }))).toContain("ir/effects");
    expect(codes(validOp({ effects: ["call", "read"] }))).toContain(
      "ir/effects"
    );
    expect(codes(validOp({ effects: ["call", "call"] }))).toContain(
      "ir/effects"
    );
    expect(codes(validOp({ effects: ["none"] }))).toContain("ir/effects");
    expect(codes(validOp({ effects: ["read"] }))).toContain("ir/effects");
  });

  it("rejects unknown or missing resolution", () => {
    expect(codes(validOp({ resolution: "bogus", targets: [] }))).toContain(
      "ir/resolution"
    );
    expect(
      codes(validOp({ resolution: "none", targets: [] }), {
        requireResolution: true,
      })
    ).toContain("ir/resolution");
  });

  it("keeps targets consistent with resolution", () => {
    expect(codes(validOp({ targets: [] }))).toContain("ir/targets");
    expect(
      codes(
        validOp({
          resolution: "dynamic",
          reason: "optional-chaining",
          targets: ["fn0"],
        })
      )
    ).toContain("ir/targets");
    expect(codes(validOp({ targets: ["fnx"] }))).toContain("ir/targets");
  });

  it("keeps reasons consistent with resolution", () => {
    expect(
      codes(validOp({ resolution: "dynamic", targets: [], reason: "bogus" }))
    ).toContain("ir/reason");
    expect(
      codes(validOp({ resolution: "unresolved", targets: [], reason: null }))
    ).toContain("ir/reason");
    expect(codes(validOp({ reason: "direct-reason" }))).toContain("ir/reason");
  });

  it("rejects a missing span or a bad source order", () => {
    expect(codes(validOp({ span: null }))).toContain("ir/missing-span");
    expect(codes(validOp({ sourceOrder: -1 }))).toContain("ir/source-order");
    expect(codes(validOp({ sourceOrder: 1.5 }))).toContain("ir/source-order");
  });

  it("rejects AST nodes in attributes", () => {
    expect(
      codes(
        validOp({
          attributes: { node: { type: "Identifier", loc: { start: {} } } },
        })
      )
    ).toContain("ir/attribute-node");
  });
});

describe(verifyOps, () => {
  it("sorts diagnostics by op id and code", () => {
    const diagnostics = verifyOps([
      validOp({ id: 1, opName: "bad", cfgId: 1, sourceOrder: 0 }),
      validOp({ id: 0, calleeKind: "bad" }),
    ]);

    expect(diagnostics.map((entry) => entry.opId)).toEqual([0, 1]);
    expect(diagnostics.map((entry) => entry.code)).toEqual([
      "ir/callee-kind",
      "ir/op-name",
    ]);
  });

  it("checks per-CFG sourceOrder contiguity", () => {
    const diagnostics = verifyOps([
      validOp({ id: 0, sourceOrder: 1 }),
      validOp({ id: 1, cfgId: 1, sourceOrder: 0 }),
    ]);

    expect(diagnostics.map((entry) => entry.code)).toContain("ir/source-order");
  });

  it("skips contiguity when the op set is partial", () => {
    const diagnostics = verifyOps([validOp({ id: 0, sourceOrder: 2 })], {
      partial: true,
    });

    expect(diagnostics).toEqual([]);
  });

  it("keeps a closed unique code set", () => {
    expect(new Set(VERIFIER_CODES).size).toBe(VERIFIER_CODES.length);
    expect(VERIFIER_CODES.every((code) => code.startsWith("ir/"))).toBe(true);
  });
});

/** 解析并构建用于 verifyModule 的模块 IR。 */
function lowerModule(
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

  if (!programPath) {
    throw new Error("fixture has no Program");
  }

  return buildModuleIR(programPath, { table: createBindingTable() });
}

function identifierNamed(module: ModuleIR, name: string) {
  const op = module.ops.find(
    (entry) =>
      entry.name === "jsir.identifier" && entry.attributes.name === name
  );

  if (!op) {
    throw new Error(`fixture has no identifier ${name}`);
  }

  return op;
}

describe(verifyModule, () => {
  it("accepts non-reference identifiers in dynamic scope", () => {
    const labeled = lowerModule("with (o) { lbl: { break lbl; } }");
    const property = lowerModule("with (o) { ({ x: 1 }); }");

    expect(verifyModule(labeled)).toEqual([]);
    expect(verifyModule(property)).toEqual([]);
  });

  it("marks computed keys as dynamic references", () => {
    const module = lowerModule("with (o) { obj[k]; }");
    const key = identifierNamed(module, "k");

    expect(key.attributes.scope).toBe("dynamic");
    expect(String(key.attributes.binding)).toMatch(/^(b\d+|global:.+)$/);
    expect(verifyModule(module)).toEqual([]);
  });

  it("rejects a dynamic variable reference without the dynamic marker", () => {
    const module = lowerModule("with (o) { x; }");
    const read = identifierNamed(module, "x");

    read.attributes.scope = "none";

    expect(verifyModule(module).map((entry) => entry.code)).toEqual([
      "ir/dynamic-scope-binding",
    ]);
  });

  it("rejects an expression terminator in a statement region", () => {
    const module = lowerModule("if (x) { y; }");
    const statement = module.ops.find(
      (entry) => entry.name === "jsir.if_statement"
    );
    const block = statement?.regions.consequent?.block;

    expect(block).toBeTruthy();

    if (!block) {
      throw new Error("fixture has no consequent block");
    }

    addOp(module, {
      name: "jsir.exprs_region_end",
      block,
      operands: [],
      segments: { values: [] },
      span: { start: 0, end: 0, line: 1, column: 0 },
      result: false,
    });

    expect(verifyModule(module).map((entry) => entry.code)).toContain(
      "ir/region-kind"
    );
  });

  it("accepts a clean statement region", () => {
    expect(verifyModule(lowerModule("if (x) { y; }"))).toEqual([]);
  });
});
