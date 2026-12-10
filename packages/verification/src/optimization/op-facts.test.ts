import { parse } from "@babel/parser";
import type { ParserOptions } from "@babel/parser";
import traverse from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import type { IRSegment, IRValue } from "@cj/analysis/ir-core.js";
import {
  createOpFacts,
  OP_FACT_RESULTS,
} from "@cj/restore/transformer/analysis/op-facts.js";
import { describe, expect, it } from "vitest";

type OpFacts = ReturnType<typeof createOpFacts>;
type FactPath = Parameters<OpFacts["queryConstant"]>[0];

const required: <T>(value: T | undefined, label: string) => T = (
  value,
  label
) => {
  if (value === undefined) {
    throw new Error(`missing ${label}`);
  }

  return value;
};

const segmentValue: (segment: IRSegment | undefined) => IRValue = (segment) => {
  if (segment === null || segment === undefined || !("def" in segment)) {
    throw new TypeError("expected an IR value segment");
  }

  return segment;
};

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- CJIR `origin` is intentionally untyped
const factPath: (origin: unknown) => FactPath = (origin) => {
  // SAFETY: CJIR ops store their originating AST node in `origin`; buildFact()
  // accepts a Node or NodePath at runtime even though the facade is typed as NodePath.
  return origin as FactPath;
};

/**
 * 建立 Program NodePath 与读取点集合。
 */
function prepare(code: string, parserOptions: ParserOptions = {}) {
  const ast = parse(code, { sourceType: "unambiguous", ...parserOptions });
  const found: NodePath<t.Program>[] = [];
  const reads: NodePath<t.Identifier | t.JSXIdentifier>[] = [];

  traverse(ast, {
    Program(path) {
      found.push(path);
      path.stop();
    },
  });

  const programPath = required(found[0], "program path");

  programPath.traverse({
    ReferencedIdentifier(path) {
      if (path.node.type === "Identifier") {
        reads.push(path);
      }
    },
  });

  return { programPath, reads };
}

describe("CJIR v2 op facts", () => {
  it("proves a read after a write in the same statement", () => {
    const { programPath } = prepare("let x = 1; (x = 2, x + 1);");
    const facts = createOpFacts(programPath, { sourceHash: "source-a" });
    const binary = required(
      facts.module.ops.find((op) => op.name === "jsir.binary_expression"),
      "binary op"
    );
    const node = segmentValue(binary.segments.left).def.origin;
    const fact = facts.queryConstant(factPath(node));

    expect(fact.result).toBe(OP_FACT_RESULTS.PROVEN);
    expect(fact.value).toBe(2);
  });

  it("refuses a conflicting join", () => {
    const { programPath } = prepare("let x = 1; (p ? (x = 9) : (x = 8)) + x;");
    const facts = createOpFacts(programPath, { sourceHash: "source-a" });
    const binary = required(
      facts.module.ops.find((op) => op.name === "jsir.binary_expression"),
      "binary op"
    );
    const node = segmentValue(binary.segments.right).def.origin;
    const fact = facts.queryConstant(factPath(node));

    expect(fact.result).toBe(OP_FACT_RESULTS.UNKNOWN);
    expect(fact.reasonCode).toBe("not-proven");
  });

  it("refuses dynamic scope", () => {
    const { programPath } = prepare("with (o) { x; }");
    const facts = createOpFacts(programPath, { sourceHash: "source-a" });
    const read = required(
      facts.module.ops.find(
        (op) => op.name === "jsir.identifier" && op.attributes.name === "x"
      ),
      "identifier op"
    );
    const fact = facts.queryConstant(factPath(read.origin));

    expect(fact.result).toBe(OP_FACT_RESULTS.UNKNOWN);
    expect(fact.reasonCode).toBe("dynamic-scope");
  });

  it("invalidates facts after advance", () => {
    const { programPath } = prepare("let x = 1; x;");
    const facts = createOpFacts(programPath, { sourceHash: "source-a" });
    const read = required(
      facts.module.ops.find(
        (op) => op.name === "jsir.identifier" && op.attributes.name === "x"
      ),
      "identifier op"
    );
    const before = facts.snapshotId();

    facts.advance();

    expect(facts.snapshotId()).not.toBe(before);
    expect(facts.queryConstant(factPath(read.origin)).reasonCode).toBe(
      "stale-snapshot"
    );
  });

  it("reports query statistics", () => {
    const { programPath } = prepare("let x = 1; x;");
    const facts = createOpFacts(programPath, { sourceHash: "source-a" });
    const read = required(
      facts.module.ops.find(
        (op) => op.name === "jsir.identifier" && op.attributes.name === "x"
      ),
      "identifier op"
    );

    facts.queryConstant(factPath(read.origin));

    expect(facts.stats()).toMatchObject({ queried: 1, proven: 1 });
  });
});
