import { parse } from "@babel/parser";
import traverseModule from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import { buildOpCFG, pointOf } from "@cj/analysis/ir-cfg.js";
import type { IROp, ModuleIR } from "@cj/analysis/ir-core.js";
import { runDataflow } from "@cj/analysis/ir-dataflow.js";
import { buildModuleIR } from "@cj/analysis/ir.js";
import { constantOf } from "@cj/analysis/lattice.js";
import { createBindingTable } from "@cj/analysis/references.js";
import { describe, expect, it } from "vitest";

const traverse = traverseModule;

/** 解析并运行数据流与 op 级 CFG。 */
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
  const flow = runDataflow(module);

  return { module, flow, cfg: buildOpCFG(module) };
}

/** 最后一个指定名字的标识符读取。 */
function lastRead(module: ModuleIR, name: string) {
  const op = module.ops
    .filter(
      (entry) =>
        entry.name === "jsir.identifier" && entry.attributes.name === name
    )
    .at(-1);

  if (!op) {
    throw new Error(`fixture has no read of ${name}`);
  }

  return op;
}

function constantAt(
  flow: ReturnType<typeof runDataflow>,
  op: Pick<IROp, "id">
) {
  return constantOf(flow.values.get(op.id));
}

describe("CJIR v2 completion routing", () => {
  it("routes labeled-block and do-while normal completion through finally", () => {
    const cases = [
      "let x = 0; try { lbl: { break lbl; } x = 1; } finally { x = 2; } x;",
      "let x = 0; try { do { x = 1; break; } while (false); } finally { x = 2; } x;",
      "let x = 0; try { do { x = 1; continue; } while (false); } finally { x = 2; } x;",
    ];

    for (const code of cases) {
      const { module, flow } = analyze(code);
      const read = lastRead(module, "x");

      expect(flow.converged).toBe(true);
      expect(flow.states.has(pointOf(read))).toBe(true);
      expect(constantAt(flow, read)).toEqual({ ok: true, value: 2 });
    }
  });

  it("refuses to continue an abruptly completed try past finally", () => {
    const thrown = analyze(
      "let x = 0; try { lbl: { throw 1; } } finally { x = 2; } x;"
    );
    const returned = analyze(
      "let x = 0; try { return 1; } finally { x = 2; } x;",
      { allowReturnOutsideFunction: true }
    );

    expect(thrown.flow.states.has(pointOf(lastRead(thrown.module, "x")))).toBe(
      false
    );
    expect(
      returned.flow.states.has(pointOf(lastRead(returned.module, "x")))
    ).toBe(false);
  });

  it("unwraps nested labels for continue targets", () => {
    const loop = analyze(
      "let x = 0; outer: inner: while (x < 2) { x = 1; continue outer; } x;"
    );
    const finalizer = analyze(
      "let x = 0; outer: inner: while (p) { try { continue outer; } finally { x = 1; } } x;"
    );

    const loopRead = lastRead(loop.module, "x");
    const finalizerRead = lastRead(finalizer.module, "x");

    expect(loop.flow.converged).toBe(true);
    expect(loop.flow.states.has(pointOf(loopRead))).toBe(true);
    expect(constantAt(loop.flow, loopRead).ok).toBe(false);
    expect(finalizer.flow.converged).toBe(true);
    expect(finalizer.flow.states.has(pointOf(finalizerRead))).toBe(true);
    expect(constantAt(finalizer.flow, finalizerRead).ok).toBe(false);
  });

  it("treats optional member access as a potential throw", () => {
    const guarded = analyze(
      "let x = 0; try { x = 1; this?.p; } catch (e) { x = 2; } x;"
    );
    const plain = analyze("let x = 0; try { x = 1; } catch (e) { x = 2; } x;");

    expect(constantAt(guarded.flow, lastRead(guarded.module, "x")).ok).toBe(
      false
    );
    expect(constantAt(plain.flow, lastRead(plain.module, "x"))).toEqual({
      ok: true,
      value: 1,
    });
  });
});

describe("CJIR v2 class evaluation", () => {
  it("executes computed keys and static initializers during class definition", () => {
    const cases = [
      ["let x = 0; class A { static { x = 1; } } x;", 1],
      ["let x = 0; class A { static y = (x = 1); } x;", 1],
      ["let x = 0; class A { [x = 1]() {} } x;", 1],
      ["let x = 0; const A = class { static { x = 1; } }; x;", 1],
      ["let x = 0; class A { static { x = 1; } [x = 2]() {} } x;", 1],
      ["let x = 0; class A { static { x = 1; } static { x = 2; } } x;", 2],
      ["let x = 0; class A { static a = (x = 1); static b = (x = 2); } x;", 2],
    ] as const;

    for (const [code, value] of cases) {
      const { module, flow } = analyze(code);

      expect(flow.converged).toBe(true);
      expect(constantAt(flow, lastRead(module, "x"))).toEqual({
        ok: true,
        value,
      });
    }
  });

  it("propagates static-block throws through class definition to catch", () => {
    const { module, flow } = analyze(
      "let x = 0; try { class A { static { x = 1; throw 2; } } } catch (e) {} x;"
    );

    expect(flow.converged).toBe(true);
    expect(constantAt(flow, lastRead(module, "x"))).toEqual({
      ok: true,
      value: 1,
    });
  });

  it("does not continue past a class whose static block always throws", () => {
    const { module, flow } = analyze(
      "let x = 0; try { class A { static { throw 1; } } } finally { x = 2; } x;"
    );

    expect(flow.states.has(pointOf(lastRead(module, "x")))).toBe(false);
  });

  it("does not run method bodies or instance field initializers", () => {
    const method = analyze("let x = 0; class A { m() { x = 9; } } x;");
    const instance = analyze("let x = 0; class A { y = (x = 9); } x;");
    const keyed = analyze("let x = 0; class A { x() {} } x;");
    const key = keyed.module.ops.find(
      (op) =>
        op.name === "jsir.identifier" &&
        op.attributes.name === "x" &&
        op.attributes.scope === "none"
    );

    expect(constantAt(method.flow, lastRead(method.module, "x"))).toEqual({
      ok: true,
      value: 0,
    });
    expect(constantAt(instance.flow, lastRead(instance.module, "x"))).toEqual({
      ok: true,
      value: 0,
    });
    expect(key).toBeTruthy();

    if (!key) {
      throw new Error("fixture has no static key identifier");
    }

    expect(keyed.flow.states.has(pointOf(key))).toBe(false);
  });
});
