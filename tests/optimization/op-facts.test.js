import { parse } from "@babel/parser";
import traverseModule from "@babel/traverse";
import { describe, expect, it } from "vitest";

import {
  createOpFacts,
  OP_FACT_RESULTS,
} from "../../src/restore/transformer/analysis/op-facts.js";

const traverse = traverseModule.default ?? traverseModule;

/**
 * 建立 Program NodePath 与读取点集合。
 *
 * @param {string} code
 * @param {object} [parserOptions]
 * @returns {{ programPath: object, reads: object[] }}
 */
function prepare(code, parserOptions = {}) {
  const ast = parse(code, { sourceType: "unambiguous", ...parserOptions });
  let programPath;
  const reads = [];

  traverse(ast, {
    Program(path) {
      programPath = path;
      path.stop();
    },
  });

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
    const binary = facts.module.ops.find(
      (op) => op.name === "jsir.binary_expression"
    );
    const node = binary.segments.left.def.origin;
    const fact = facts.queryConstant(node);

    expect(fact.result).toBe(OP_FACT_RESULTS.PROVEN);
    expect(fact.value).toBe(2);
  });

  it("refuses a conflicting join", () => {
    const { programPath } = prepare("let x = 1; (p ? (x = 9) : (x = 8)) + x;");
    const facts = createOpFacts(programPath, { sourceHash: "source-a" });
    const binary = facts.module.ops.find(
      (op) => op.name === "jsir.binary_expression"
    );
    const node = binary.segments.right.def.origin;
    const fact = facts.queryConstant(node);

    expect(fact.result).toBe(OP_FACT_RESULTS.UNKNOWN);
    expect(fact.reasonCode).toBe("not-proven");
  });

  it("refuses dynamic scope", () => {
    const { programPath } = prepare("with (o) { x; }");
    const facts = createOpFacts(programPath, { sourceHash: "source-a" });
    const read = facts.module.ops.find(
      (op) => op.name === "jsir.identifier" && op.attributes.name === "x"
    );
    const fact = facts.queryConstant(read.origin);

    expect(fact.result).toBe(OP_FACT_RESULTS.UNKNOWN);
    expect(fact.reasonCode).toBe("dynamic-scope");
  });

  it("invalidates facts after advance", () => {
    const { programPath } = prepare("let x = 1; x;");
    const facts = createOpFacts(programPath, { sourceHash: "source-a" });
    const read = facts.module.ops.find(
      (op) => op.name === "jsir.identifier" && op.attributes.name === "x"
    );
    const before = facts.snapshotId();

    facts.advance();

    expect(facts.snapshotId()).not.toBe(before);
    expect(facts.queryConstant(read.origin).reasonCode).toBe("stale-snapshot");
  });

  it("reports query statistics", () => {
    const { programPath } = prepare("let x = 1; x;");
    const facts = createOpFacts(programPath, { sourceHash: "source-a" });
    const read = facts.module.ops.find(
      (op) => op.name === "jsir.identifier" && op.attributes.name === "x"
    );

    facts.queryConstant(read.origin);

    expect(facts.stats()).toMatchObject({ queried: 1, proven: 1 });
  });
});
