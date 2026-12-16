import { parse } from "@babel/parser";
import traverseModule from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import { buildProgramCFG } from "@cj/analysis/cfg.js";
import { buildOpCFG, pointOf } from "@cj/analysis/ir-cfg.js";
import type { IROp } from "@cj/analysis/ir-core.js";
import { runDataflow } from "@cj/analysis/ir-dataflow.js";
import { buildModuleIR } from "@cj/analysis/ir.js";
import { constantOf } from "@cj/analysis/lattice.js";
import { createBindingTable } from "@cj/analysis/references.js";
import { describe, expect, it } from "vitest";

const traverse = traverseModule;

/** 解析并运行数据流。 */
function analyze(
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

  const module = buildModuleIR(programPath, { table: createBindingTable() });

  return { module, flow: runDataflow(module) };
}

/** 找出最后一个指定名字的标识符读取。 */
function lastRead(module: ReturnType<typeof buildModuleIR>, name: string) {
  return module.ops
    .filter(
      (op) => op.name === "jsir.identifier" && op.attributes.name === name
    )
    .at(-1);
}

/** 读取一个 op 的常量值。 */
function constantAt(
  flow: ReturnType<typeof runDataflow>,
  op: Pick<IROp, "id"> | undefined
) {
  if (!op) {
    throw new Error("expected an op");
  }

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
    const deadCall = pruned.module.ops.find((op) => {
      if (op.name !== "jsir.call_expression") {
        return false;
      }

      const callee = op.segments.callee;

      return (
        callee !== null &&
        callee !== undefined &&
        "def" in callee &&
        callee.def.attributes.name === "dead"
      );
    });

    if (!deadCall) {
      throw new Error("fixture has no dead() call");
    }

    expect(pruned.flow.states.has(pointOf(deadCall))).toBe(false);
  });

  it("invalidates a closure-written binding after a call", () => {
    const { module, flow } = analyze(
      "let x = 1; function g() { x = 9 } g(); x;"
    );

    expect(flow.converged).toBe(true);
    expect(constantAt(flow, lastRead(module, "x")).ok).toBe(false);
  });

  it("keeps a non-captured local constant across a call", () => {
    const { module, flow } = analyze("const x = 1; g(); x;");

    expect(constantAt(flow, lastRead(module, "x"))).toEqual({
      ok: true,
      value: 1,
    });
  });

  it("keeps a captured binding that a nested function only reads", () => {
    const { module, flow } = analyze(
      "let x = 1; function g() { return x; } g(); x;"
    );

    expect(constantAt(flow, lastRead(module, "x"))).toEqual({
      ok: true,
      value: 1,
    });
  });

  it("keeps a value when a closure write is never called", () => {
    const { module, flow } = analyze("let x = 1; function g() { x = 9 } x;");

    expect(constantAt(flow, lastRead(module, "x"))).toEqual({
      ok: true,
      value: 1,
    });
  });

  it("invalidates after call, new, optional call, and tagged template", () => {
    const cases = [
      ["jsir.call_expression", "let x = 1; function g() { x = 9 } g(); x;"],
      ["jsir.new_expression", "let x = 1; function C() { x = 9 } new C(); x;"],
      [
        "jsir.optional_call_expression",
        "let x = 1; function g() { x = 9 } g?.(); x;",
      ],
      [
        "jsir.tagged_template_expression",
        "let x = 1; function tag() { x = 9 } tag`a`; x;",
      ],
    ] as const;

    for (const [opName, code] of cases) {
      const { module, flow } = analyze(code);

      expect(module.ops.some((op) => op.name === opName)).toBe(true);
      expect(constantAt(flow, lastRead(module, "x")).ok).toBe(false);
    }
  });
});
