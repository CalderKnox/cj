import { parse } from "@babel/parser";
import traverseModule from "@babel/traverse";
import { describe, expect, it } from "vitest";

import { buildProgramCFG } from "../../src/insights/cfg.js";
import { buildOpCFG, pointOf } from "../../src/insights/ir-cfg.js";
import { runDataflow } from "../../src/insights/ir-dataflow.js";
import { buildModuleIR } from "../../src/insights/ir.js";
import { constantOf } from "../../src/insights/lattice.js";
import { createBindingTable } from "../../src/insights/references.js";

const traverse = traverseModule.default ?? traverseModule;

/**
 * 解析并运行数据流。
 *
 * @param {string} code
 * @param {object} [parserOptions]
 * @returns {{ module: object, flow: object }}
 */
function analyze(code, parserOptions = {}) {
  const ast = parse(code, { sourceType: "unambiguous", ...parserOptions });
  let programPath;

  traverse(ast, {
    Program(path) {
      programPath = path;
      path.stop();
    },
  });

  const module = buildModuleIR(programPath, { table: createBindingTable() });

  return { module, flow: runDataflow(module) };
}

/**
 * 找出最后一个指定名字的标识符读取。
 *
 * @param {object} module
 * @param {string} name
 * @returns {object}
 */
function lastRead(module, name) {
  return module.ops
    .filter(
      (op) => op.name === "jsir.identifier" && op.attributes.name === name
    )
    .at(-1);
}

/**
 * 读取一个 op 的常量值。
 *
 * @param {object} flow
 * @param {object} op
 * @returns {{ ok: boolean, value?: unknown }}
 */
function constantAt(flow, op) {
  return constantOf(flow.values.get(op.id));
}

describe("CJIR v2 conditional dataflow", () => {
  it("prunes a branch whose condition is a constant", () => {
    const { module, flow } = analyze("let x = 1; if (true) { x = 2; } x;");

    expect(constantAt(flow, lastRead(module, "x"))).toEqual({
      ok: true,
      value: 2,
    });
    expect(flow.converged).toBe(true);
  });

  it("joins equal constants and degrades conflicting constants", () => {
    const equal = analyze("let x = 1; if (p) { x = 1 } else { x = 1 } x;");
    const conflict = analyze("let x = 1; if (p) { x = 1 } else { x = 2 } x;");

    expect(constantAt(equal.flow, lastRead(equal.module, "x"))).toEqual({
      ok: true,
      value: 1,
    });
    expect(constantAt(conflict.flow, lastRead(conflict.module, "x")).ok).toBe(
      false
    );
  });

  it("keeps a same-statement write/read unknown", () => {
    const { module, flow } = analyze("let x = 1; (p ? (x = 9) : (x = 8)) + x;");
    const binary = module.ops.find(
      (op) => op.name === "jsir.binary_expression"
    );

    expect(constantAt(flow, binary).ok).toBe(false);
  });

  it("reaches a loop fixpoint with unknown values", () => {
    const { module, flow } = analyze("let x = 1; while (p) { x = x + 1; } x;");

    expect(flow.converged).toBe(true);
    expect(constantAt(flow, lastRead(module, "x")).ok).toBe(false);
  });

  it("keeps shadowed bindings apart", () => {
    const { module, flow } = analyze(
      "let x = 1; { let x = 2; use(x); } use(x);"
    );
    const reads = module.ops.filter(
      (op) => op.name === "jsir.identifier" && op.attributes.name === "x"
    );
    const bindings = new Set(reads.map((op) => op.attributes.binding));

    expect(bindings.size).toBe(2);
    expect(constantAt(flow, reads.at(-2))).toEqual({ ok: true, value: 2 });
    expect(constantAt(flow, reads.at(-1))).toEqual({ ok: true, value: 1 });
  });

  it("treats dynamic scope as unknown", () => {
    const { module, flow } = analyze("with (o) { x; }");

    expect(module.dynamicScope).toBe(true);
    expect(constantAt(flow, lastRead(module, "x")).ok).toBe(false);
  });

  it("stops at the visit budget without claiming convergence", () => {
    const { module } = analyze("let x = 1; while (p) { x = x + 1; } x;");
    const flow = runDataflow(module, { maxVisits: 2 });

    expect(flow.converged).toBe(false);
  });

  it("builds typed control-flow edges", () => {
    const { module } = analyze(
      "if (p) { a(); } else { b(); } while (q) { c(); }"
    );
    const cfg = buildOpCFG(module);

    expect(cfg.entry).not.toBe("exit");
    expect(cfg.edges.some((edge) => edge.kind === "true")).toBe(true);
    expect(cfg.edges.some((edge) => edge.kind === "false")).toBe(true);
    expect(cfg.edges.some((edge) => edge.kind === "back")).toBe(true);
  });

  it("agrees with cfg.js statement reachability", () => {
    for (const code of [
      "let x = 1; if (p) { a(); } else { b(); } c();",
      "if (false) { dead(); } live();",
    ]) {
      const ast = parse(code, { sourceType: "script" });
      let programPath;

      traverse(ast, {
        Program(path) {
          programPath = path;
          path.stop();
        },
      });

      const cfg = buildProgramCFG(programPath);
      const module = buildModuleIR(programPath, {
        table: createBindingTable(),
      });
      const flow = runDataflow(module);
      const reachable = new Set(cfg.program.reachable);

      for (const node of cfg.program.nodes) {
        const op = node.node
          ? module.ops.find((entry) => entry.origin === node.node)
          : null;

        if (!op) {
          continue;
        }

        // 条件分析只会在 cfg.js 的保守可达集内进一步剪枝，不会新增可达语句。
        if (flow.states.has(pointOf(op))) {
          expect(reachable.has(node.id)).toBe(true);
        }
      }
    }

    const pruned = analyze("if (false) { dead(); } live();");
    const deadCall = pruned.module.ops.find(
      (op) =>
        op.name === "jsir.call_expression" &&
        op.segments.callee?.def?.attributes?.name === "dead"
    );

    expect(pruned.flow.states.has(pointOf(deadCall))).toBe(false);
  });
});
