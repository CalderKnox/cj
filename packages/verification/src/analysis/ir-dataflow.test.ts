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

  it("prunes infeasible short-circuit right paths for known left operands", () => {
    const cases = [
      ["let x = 1; false && (x = 2); x;", 1],
      ["let x = 1; true || (x = 2); x;", 1],
      ["let x = 1; 0 ?? (x = 2); x;", 1],
      ['let x = 1; "" ?? (x = 2); x;', 1],
      ["let x = 1; false ?? (x = 2); x;", 1],
      ["let x = 1; true && (x = 2); x;", 2],
      ["let x = 1; false || (x = 2); x;", 2],
      ["let x = 1; null ?? (x = 2); x;", 2],
      ["let x = 1; void 0 ?? (x = 2); x;", 2],
    ] as const;

    for (const [code, value] of cases) {
      const { module, flow } = analyze(code);

      expect(constantAt(flow, lastRead(module, "x"))).toEqual({
        ok: true,
        value,
      });
    }
  });

  it("propagates the left value when a short-circuit bypass is forced", () => {
    const { module, flow } = analyze(
      "let x = 1; let y = false && (x = 2); x; y;"
    );

    expect(constantAt(flow, lastRead(module, "x"))).toEqual({
      ok: true,
      value: 1,
    });
    expect(constantAt(flow, lastRead(module, "y"))).toEqual({
      ok: true,
      value: false,
    });
  });

  it("keeps unknown short-circuit left operands over-approximating", () => {
    const cases = [
      "let p = f(); let x = 1; p && (x = 2); x;",
      "let p = f(); let x = 1; p || (x = 2); x;",
      "let p = f(); let x = 1; p ?? (x = 2); x;",
    ];

    for (const code of cases) {
      const { module, flow } = analyze(code);
      const logical = module.ops.find(
        (op) => op.name === "jsir.logical_expression"
      );

      expect(logical).toBeTruthy();
      expect(constantAt(flow, lastRead(module, "x")).ok).toBe(false);

      const outgoing = flow.cfg.succ.get(pointOf(logical ?? { id: -1 })) ?? [];

      expect(outgoing.length).toBeGreaterThanOrEqual(2);
    }
  });

  it("skips catch on normal completion and enters catch on throw", () => {
    const normal = analyze("let x = 1; try { x = 2; } catch (e) { x = 3; } x;");
    const thrown = analyze(
      "let x = 1; try { x = 2; throw 0; } catch (e) { x = 3; } x;"
    );

    expect(constantAt(normal.flow, lastRead(normal.module, "x"))).toEqual({
      ok: true,
      value: 2,
    });
    expect(constantAt(thrown.flow, lastRead(thrown.module, "x"))).toEqual({
      ok: true,
      value: 3,
    });
  });

  it("joins normal, thrown, and call-exception paths through catch", () => {
    const conditional = analyze(
      "let x = 1; try { x = 2; if (p) { throw 0; } } catch (e) { x = 3; } x;"
    );
    const call = analyze("let x = 1; try { f(); } catch (e) { x = 2; } x;");

    expect(
      constantAt(conditional.flow, lastRead(conditional.module, "x")).ok
    ).toBe(false);
    expect(constantAt(call.flow, lastRead(call.module, "x")).ok).toBe(false);
  });

  it("runs finally on normal, throw, return, break, and continue paths", () => {
    const normal = analyze("let x = 1; try { x = 2; } finally { x = 3; } x;");
    const thrown = analyze("let x = 0; try { throw 1; } finally { x = 2; x; }");
    const returned = analyze(
      "let x = 0; try { x = 1; return 1; } finally { x = 2; x; }",
      { allowReturnOutsideFunction: true }
    );
    const returnedValue = analyze(
      "let x = 0; let y = 0; try { x = 1; return 1; } finally { y = x; y; }",
      { allowReturnOutsideFunction: true }
    );
    const broke = analyze(
      "let x = 0; while (true) { try { x = 1; break; } finally { x = 2; } } x;"
    );
    const continued = analyze(
      "let x = 0; do { try { x = 1; continue; } finally { x = 2; } } while (false); x;"
    );

    expect(constantAt(normal.flow, lastRead(normal.module, "x"))).toEqual({
      ok: true,
      value: 3,
    });
    expect(constantAt(thrown.flow, lastRead(thrown.module, "x"))).toEqual({
      ok: true,
      value: 2,
    });
    expect(constantAt(returned.flow, lastRead(returned.module, "x"))).toEqual({
      ok: true,
      value: 2,
    });
    expect(
      constantAt(returnedValue.flow, lastRead(returnedValue.module, "y"))
    ).toEqual({ ok: true, value: 1 });
    expect(constantAt(broke.flow, lastRead(broke.module, "x"))).toEqual({
      ok: true,
      value: 2,
    });
    expect(constantAt(continued.flow, lastRead(continued.module, "x"))).toEqual(
      {
        ok: true,
        value: 2,
      }
    );
  });

  it("refuses to continue past an abrupt finally exit", () => {
    const thrown = analyze("let x = 0; try { throw 1; } finally { x = 2; } x;");
    const returned = analyze(
      "let x = 0; try { return 1; } finally { x = 2; } x;",
      { allowReturnOutsideFunction: true }
    );

    expect(constantAt(thrown.flow, lastRead(thrown.module, "x")).ok).toBe(
      false
    );
    expect(constantAt(returned.flow, lastRead(returned.module, "x")).ok).toBe(
      false
    );
  });

  it("keeps conditional break-through-finally paths unknown", () => {
    const { module, flow } = analyze(
      "let x = 0; while (p) { try { x = 1; break; } finally { x = 2; } } x;"
    );

    expect(constantAt(flow, lastRead(module, "x")).ok).toBe(false);
  });

  it("reaches every switch case, including cases and defaults after break", () => {
    const cases = [
      "let x = 1; switch (m) { case 1: x = 1; break; case 2: x = 2; break; } x;",
      "let x = 1; switch (m) { case 1: x = 1; break; default: x = 2; } x;",
    ];

    for (const code of cases) {
      const { module, flow } = analyze(code);

      expect(constantAt(flow, lastRead(module, "x")).ok).toBe(false);
    }

    const fallthrough = analyze(
      "let x = 0; switch (m) { case 1: x = 1; case 2: x = 2; break; } x;"
    );

    expect(
      constantAt(fallthrough.flow, lastRead(fallthrough.module, "x")).ok
    ).toBe(false);
  });

  it("routes conservative implicit throws through catch and finalizers", () => {
    const sources = [
      "let x = 0; try { x = 1; o.p; } catch (e) { x = 2; } x;",
      "let x = 0; try { x = 1; o.p = 3; } catch (e) { x = 2; } x;",
      "let x = 0; try { x = 1; let [y] = o; } catch (e) { x = 2; } x;",
      "let x = 0; try { x = 1; +obj; } catch (e) { x = 2; } x;",
      "let x = 0; try { try { x = 1; o.p; } finally { x = 3; } } catch (e) { x = 2; } x;",
    ];

    for (const code of sources) {
      const { module, flow } = analyze(code);

      expect(constantAt(flow, lastRead(module, "x")).ok).toBe(false);
    }

    const observed = analyze("let y = 0; try { y = 1; o.p; } catch (e) { y; }");

    expect(constantAt(observed.flow, lastRead(observed.module, "y"))).toEqual({
      ok: true,
      value: 1,
    });
  });

  it("joins missing bindings as unknown across branch merges", () => {
    for (const code of [
      "if (p) { var x = 1; } x;",
      "if (p) { } else { var x = 1; } x;",
    ]) {
      const { module, flow } = analyze(code);

      expect(constantAt(flow, lastRead(module, "x")).ok, code).toBe(false);
    }
  });

  it("treats for-in/of loop bindings as unknown instead of undefined", () => {
    const ofLoop = analyze("for (const k of xs) { k; }");
    const inLoop = analyze("for (let k in o) { k; }");
    const assigned = analyze("let k = 0; for (k of xs) { k; } k;");

    expect(constantAt(ofLoop.flow, lastRead(ofLoop.module, "k")).ok).toBe(
      false
    );
    expect(constantAt(inLoop.flow, lastRead(inLoop.module, "k")).ok).toBe(
      false
    );
    expect(constantAt(assigned.flow, lastRead(assigned.module, "k")).ok).toBe(
      false
    );
  });

  it("invalidates closure-written bindings at for-in/of iteration boundaries", () => {
    const { module, flow } = analyze(
      `let x = 1;
      const it = {
        [Symbol.iterator]() {
          x = 2;
          return { next() { return { done: true }; } };
        },
      };
      for (const v of it) {}
      x;`
    );

    expect(constantAt(flow, lastRead(module, "x")).ok).toBe(false);
  });
});

describe("CJIR v2 may-invoke-user-code boundaries", () => {
  it("invalidates closure-written bindings across user-code boundaries", () => {
    const cases = [
      "let x=1; const o={get p(){x=2;return 0}}; o.p; x;",
      "let x=1; const o={get p(){x=2;return 0}}; o?.p; x;",
      "let x=1; const it={[Symbol.iterator](){x=2;return {next(){return {done:true}}}}}; [...it]; x;",
      "let x=1; const o={valueOf(){x=2;return 0}}; o<2; x;",
      "let x=1; const o={valueOf(){x=2;return 0}}; +o; x;",
      "let x=1; const o={toString(){x=2;return 'a'}}; const s = `${o}`; s; x;",
      "let x=1; const k={toString(){x=2;return 'k'}}; const o={[k]:1}; o; x;",
      "let x=1; const k={toString(){x=2;return 'k'}}; class C { [k]() {} } x;",
      "let x=1; const o={set p(v){x=2}}; o.p=1; x;",
      "let x=1; const o={valueOf(){x=2;return 0}}; let y=0; y+=o; x;",
      "let x=1; const o={valueOf(){x=2;return 0}}; o++; x;",
      "let x=1; const base={get prototype(){x=2;return null}}; class C extends base {} x;",
      "let x=1; try { throw { get p(){x=2;return 0} }; } catch ({p}) {} x;",
    ] as const;

    for (const code of cases) {
      const { module, flow } = analyze(code);

      expect(flow.converged, code).toBe(true);
      expect(constantAt(flow, lastRead(module, "x")).ok, code).toBe(false);
    }
  });

  it("invalidates closure-written bindings when await may resume a thenable", () => {
    const { module, flow } = analyze(
      `let x = 1;
      const thenable = { then(resolve) { x = 2; resolve(); } };
      await thenable;
      x;`,
      { sourceType: "module" }
    );

    expect(constantAt(flow, lastRead(module, "x")).ok).toBe(false);
  });

  it("does not invalidate on provably primitive coercions and empty extends", () => {
    const cases = [
      ["let x=1; function g(){x=2}; const a=2; a<5; x;", "x", 1],
      ["let x=1; function g(){x=2}; const a=2; +a; x;", "x", 1],
      ["let x=1; function g(){x=2}; const a=2; `${a}`; x;", "x", 1],
      ['let x=1; function g(){x=2}; const o={["k"]:1}; o; x;', "x", 1],
      ['let x=1; function g(){x=2}; class C { ["m"]() {} } x;', "x", 1],
      ["let x=1; function g(){x=2}; class C extends null {} x;", "x", 1],
      ["let x=1; function g(){x=2}; let y=2; x++; y;", "y", 2],
      [
        "let x=1; function g(){x=2}; let y=1; const o={get p(){return 0}}; o.p; y;",
        "y",
        1,
      ],
    ] as const;

    for (const [code, name, value] of cases) {
      const { module, flow } = analyze(code);

      expect(constantAt(flow, lastRead(module, name)), code).toEqual({
        ok: true,
        value,
      });
    }
  });

  it("updates a compound assignment from the pre-RHS binding value", () => {
    for (let value = 2; value <= 5; value++) {
      for (const [operator, expected] of [
        ["+=", 1 + value],
        ["-=", 1 - value],
        ["*=", 1 * value],
      ] as const) {
        const { module, flow } = analyze(
          `let x = 1; x ${operator} (x = ${value}); x;`
        );

        expect(constantAt(flow, lastRead(module, "x")), operator).toEqual({
          ok: true,
          value: expected,
        });
      }
    }
  });

  it("invalidates destructuring assignment and loop left targets", () => {
    const cases = [
      ["let a=1; ({a} = obj); a;", ["a"]],
      ["let a=1; let b=1; ({a, b: b} = obj); a; b;", ["a", "b"]],
      ["let a=1; let b=1; [a, b = 1] = arr; a; b;", ["a", "b"]],
      ["let a=1; ({x: {y: a}} = obj); a;", ["a"]],
      ["let a=1; let rest=1; ({a, ...rest} = obj); a; rest;", ["a", "rest"]],
      ["let a=1; for ({a} of xs) {} a;", ["a"]],
      ["let a=1; let b=1; for ([a, b] of xs) {} a; b;", ["a", "b"]],
      ["var a=1; for (var {a} of xs) {} a;", ["a"]],
      ["let a=1; for ({x: {y: a}} in obj) {} a;", ["a"]],
    ] as const;

    for (const [code, names] of cases) {
      const { module, flow } = analyze(code);

      for (const name of names) {
        expect(
          constantAt(flow, lastRead(module, name)).ok,
          `${code} ${name}`
        ).toBe(false);
      }
    }
  });

  it("treats for-await with a destructuring target as an iteration boundary", () => {
    const { module, flow } = analyze(
      `let x = 1;
      let a = 1;
      const it = {
        async [Symbol.asyncIterator]() {
          x = 2;
          return { async next() { return { done: true, value: { a: 3 } }; } };
        },
      };
      for await ({ a } of it) {}
      x; a;`,
      { sourceType: "module" }
    );

    expect(flow.converged).toBe(true);
    expect(constantAt(flow, lastRead(module, "x")).ok).toBe(false);
    expect(constantAt(flow, lastRead(module, "a")).ok).toBe(false);
  });

  it("keeps independent locals across destructuring and member reads", () => {
    const destructuring = analyze("let y=1; let a=1; ({a} = obj); y;");
    const member = analyze(
      "let y=1; function g(){y=2}; const o={get p(){return 0}}; o.p; y;"
    );

    expect(
      constantAt(destructuring.flow, lastRead(destructuring.module, "y"))
    ).toEqual({
      ok: true,
      value: 1,
    });
    expect(constantAt(member.flow, lastRead(member.module, "y")).ok).toBe(
      false
    );
  });
});

/** 找出所有指定名字的标识符读取。 */
function readsOf(module: ReturnType<typeof buildModuleIR>, name: string) {
  return module.ops.filter(
    (op) => op.name === "jsir.identifier" && op.attributes.name === name
  );
}

describe("CJIR v2 coercion boundary ordering", () => {
  it("invalidates computed-key and template coercion before sibling reads", () => {
    const cases = [
      `let x=1; const k={toString(){x=2;return "k"}}; const o={[k]: x}; x;`,
      'let x=1; const k={toString(){x=2;return "k"}}; const s=`${k}${x}`; x;',
      `let x=1; const k={toString(){x=2;return "k"}}; const { [k]: v = x } = {}; v;`,
    ];

    for (const code of cases) {
      const { module, flow } = analyze(code);

      expect(flow.converged, code).toBe(true);
      expect(
        module.ops.some((op) => op.name === "jsir.coercion_boundary"),
        code
      ).toBe(true);

      for (const read of readsOf(module, "x")) {
        expect(constantAt(flow, read).ok, code).toBe(false);
      }
    }
  });

  it("keeps captured bindings across provably primitive keys and interpolations", () => {
    const cases = [
      `let x=1; function g(){x=9}; const k=2; const o={[k]: x}; x;`,
      "let x=1; function g(){x=9}; const a=2; const s=`${a}${x}`; x;",
      `let x=1; function g(){x=9}; const k="m"; const o={[k]: x}; x;`,
    ];

    for (const code of cases) {
      const { module, flow } = analyze(code);
      const reads = readsOf(module, "x");

      expect(reads, code).toHaveLength(2);

      for (const read of reads) {
        expect(constantAt(flow, read), code).toEqual({ ok: true, value: 1 });
      }
    }
  });
});

describe("CJIR v2 destructuring evaluation order", () => {
  it("evaluates the initializer or right side before destructuring patterns", () => {
    const cases = [
      ["let k=0; const { [(k=1)]: v } = (k=2, {}); k;", "k", 1],
      [
        "let x=1, y=0; const { a = (y = x) } = (x=2, { a: undefined }); y;",
        "y",
        2,
      ],
      ["let k=0, v; ({ [(k=1)]: v } = (k=2, {})); k;", "k", 1],
      ["let k=0; const { [(k=1)]: v = (k=2) } = {}; k;", "k", 2],
      ["let k=0; const { a: v } = (k=5, {}); k;", "k", 5],
      [
        "let x=1, y=0; const { a: { b = (y = x) } = (x=2) } = { a: undefined }; y;",
        "y",
        2,
      ],
    ] as const;

    for (const [code, name, value] of cases) {
      const { module, flow } = analyze(code);

      expect(constantAt(flow, lastRead(module, name)), code).toEqual({
        ok: true,
        value,
      });
    }
  });

  it("keeps member assignment target evaluation before the right side", () => {
    const { module, flow } = analyze("let k=0, o={}; o[(k=1)] = (k=2); k;");

    expect(constantAt(flow, lastRead(module, "k"))).toEqual({
      ok: true,
      value: 2,
    });
  });

  it("keeps unrelated locals across simple destructuring declarations", () => {
    const { module, flow } = analyze("let y=1; const { a } = { a: 2 }; y;");

    expect(constantAt(flow, lastRead(module, "y"))).toEqual({
      ok: true,
      value: 1,
    });
  });
});

describe("CJIR v2 IteratorClose abrupt completion boundaries", () => {
  const iterable = `const it={[Symbol.iterator](){return {next(){return {done:false,value:1}}, return(){x=2; return {}}}}};`;

  it("invalidates captured bindings on abrupt exits from for-of", () => {
    const cases = [
      `let x=0; ${iterable} for (const v of it){ x=1; break; } x;`,
      `let x=0; let n=0; const it={[Symbol.iterator](){return {next(){return {done:(n++>2),value:1}}, return(){x=2; return {}}}}}; for (const v of it){ x=1; continue; } x;`,
      `let x=0; ${iterable} try { for (const v of it){ x=1; throw 0; } } catch(e) {} x;`,
      `let x=0; ${iterable} try { for (const v of it){ x=1; return; } } finally { x; } x;`,
    ];

    for (const code of cases) {
      const { module, flow } = analyze(code, {
        allowReturnOutsideFunction: true,
      });

      expect(flow.converged, code).toBe(true);
      expect(constantAt(flow, lastRead(module, "x")).ok, code).toBe(false);
    }
  });

  it("keeps captured bindings across primitive loops and before IteratorClose", () => {
    const primitive = analyze(
      `let x=1; function g(){x=9}; for (const c of "ab"){ x=1; break; } x;`
    );
    const innerFinally = analyze(
      `let x=0; ${iterable} for (const v of it){ try { x=1; break; } finally { x; } } x;`
    );
    const reads = readsOf(innerFinally.module, "x");

    expect(constantAt(primitive.flow, lastRead(primitive.module, "x"))).toEqual(
      { ok: true, value: 1 }
    );
    expect(reads).toHaveLength(2);
    expect(constantAt(innerFinally.flow, reads[0])).toEqual({
      ok: true,
      value: 1,
    });
    expect(constantAt(innerFinally.flow, reads[1]).ok).toBe(false);
  });
});

describe("CJIR v2 for-in/of target evaluation order", () => {
  it("evaluates the right collection before each left target", () => {
    const ofLoop = analyze(
      "let k=0; const o={}; for (o[(k=1)] of ((k=2), [1])) { k; break; }"
    );
    const inLoop = analyze(
      "let k=0; const o={}; for (o[(k=1)] in ((k=2), {a:1})) { k; break; }"
    );

    for (const [result, label] of [
      [ofLoop, "for-of"],
      [inLoop, "for-in"],
    ] as const) {
      const value = constantAt(result.flow, lastRead(result.module, "k"));

      expect(value, label).toEqual({ ok: true, value: 1 });
      expect(value, label).not.toEqual({ ok: true, value: 2 });
    }
  });

  it("invalidates captures on member iteration targets with primitive iterables", () => {
    const ofMember = analyze(
      `let x=0; const o={set p(v){x=2}}; for (o.p of "a") {} x;`
    );
    const inMember = analyze(
      `let x=0; const o={set p(v){x=2}}; for (o.p in "a") {} x;`
    );
    const primitive = analyze(
      `let x=1; function g(){x=9}; for (const c of "ab"){ x=1; break; } x;`
    );

    expect(constantAt(ofMember.flow, lastRead(ofMember.module, "x")).ok).toBe(
      false
    );
    expect(constantAt(inMember.flow, lastRead(inMember.module, "x")).ok).toBe(
      false
    );
    expect(constantAt(primitive.flow, lastRead(primitive.module, "x"))).toEqual(
      { ok: true, value: 1 }
    );
  });
});

describe("CJIR v2 assignment-pattern evaluation order", () => {
  it("evaluates target references before default initializers", () => {
    const objectPattern = analyze(
      "let k=0; const p={}; ({a: p[(k=1)] = (k=2)} = {a: undefined}); k;"
    );
    const arrayPattern = analyze(
      "let k=0; const p={}; [p[(k=1)] = (k=2)] = [undefined]; k;"
    );

    for (const [result, label] of [
      [objectPattern, "object pattern"],
      [arrayPattern, "array pattern"],
    ] as const) {
      const value = constantAt(result.flow, lastRead(result.module, "k"));

      expect(value, label).toEqual({ ok: true, value: 2 });
      expect(value, label).not.toEqual({ ok: true, value: 1 });
    }
  });
});

describe("CJIR v2 export declaration evaluation", () => {
  it("evaluates exported declarations and default expressions", () => {
    const named = analyze("let x=0; export const y = (x=1); y; x;", {
      sourceType: "module",
    });
    const fallback = analyze("let x=0; export default (x=1); x;", {
      sourceType: "module",
    });

    expect(constantAt(named.flow, lastRead(named.module, "y"))).toEqual({
      ok: true,
      value: 1,
    });
    expect(constantAt(named.flow, lastRead(named.module, "x"))).toEqual({
      ok: true,
      value: 1,
    });
    expect(constantAt(fallback.flow, lastRead(fallback.module, "x"))).toEqual({
      ok: true,
      value: 1,
    });
    expect(
      constantAt(fallback.flow, lastRead(fallback.module, "x"))
    ).not.toEqual({ ok: true, value: 0 });
  });
});

describe("CJIR v2 compound member assignment semantics", () => {
  it("does not treat a compound member assignment result as the right operand", () => {
    const compound = analyze(
      "let r=0; const o={p:-1}; if ((o.p += 1)) { r=1; } else { r=2; } r;"
    );

    expect(
      constantAt(compound.flow, lastRead(compound.module, "r")).ok,
      "compound result must stay unknown"
    ).toBe(false);

    for (const [code, expected] of [
      ["let r=0; const o={p:0}; if ((o.p = 1)) { r=1; } else { r=2; } r;", 1],
      ["let r=0; const o={p:0}; if ((o.p = 0)) { r=1; } else { r=2; } r;", 2],
    ] as const) {
      const { module, flow } = analyze(code);

      expect(constantAt(flow, lastRead(module, "r")), code).toEqual({
        ok: true,
        value: expected,
      });
    }
  });

  it("reads a compound member target getter before the right side", () => {
    const prefix =
      "let x=1; let y=0; const o={get p(){x=2; return 0}, set p(v){}}; ";
    const compound = analyze(`${prefix} o.p += (y = x); y;`);

    expect(
      constantAt(compound.flow, lastRead(compound.module, "y")).ok,
      "getter may mutate x before the right side reads it"
    ).toBe(false);

    const simple = analyze(`${prefix} o.p = (y = x); y;`);

    expect(constantAt(simple.flow, lastRead(simple.module, "y"))).toEqual({
      ok: true,
      value: 1,
    });
  });

  it("routes compound identifier coercion throws into catch", () => {
    const code =
      'let y=0; let x=1; try { x += { "valueOf"() { throw 1; } }; } catch (e) { y=1; } y;';
    const { module, flow } = analyze(code);
    const catchWrite = module.ops.find(
      (op) =>
        op.name === "jsir.assignment_expression" &&
        op.attributes.operator === "="
    );

    if (!catchWrite) {
      throw new Error("fixture has no catch assignment");
    }

    expect(flow.states.has(pointOf(catchWrite))).toBe(true);
    expect(constantAt(flow, lastRead(module, "y")).ok).toBe(false);

    const finallyPath = analyze(
      "let x=1; try { x += 1; } finally { x = 2; } x;"
    );

    expect(
      constantAt(finallyPath.flow, lastRead(finallyPath.module, "x"))
    ).toEqual({ ok: true, value: 2 });
  });
});

describe("CJIR v2 logical assignment short-circuiting", () => {
  it("skips and takes logical assignment right sides by operator", () => {
    const cases = [
      ["let x=0; x ||= 2; x;", "x", 2],
      ["let x=1; x ||= 2; x;", "x", 1],
      ["let x=1; x &&= 2; x;", "x", 2],
      ["let x=0; x &&= 2; x;", "x", 0],
      ["let x=null; x ??= 2; x;", "x", 2],
      ["let x=0; x ??= 2; x;", "x", 0],
    ] as const;

    for (const [code, name, expected] of cases) {
      const { module, flow } = analyze(code);

      expect(constantAt(flow, lastRead(module, name)), code).toEqual({
        ok: true,
        value: expected,
      });
    }
  });

  it("does not run skipped right-side effects", () => {
    const cases = [
      ["let x=1; let y=0; x ||= (y=1); x; y;", "x", 1, "y", 0],
      ["let x=0; let y=0; x &&= (y=1); x; y;", "x", 0, "y", 0],
      ["let x=0; let y=0; x ??= (y=1); x; y;", "x", 0, "y", 0],
    ] as const;

    for (const [
      code,
      firstName,
      firstValue,
      secondName,
      secondValue,
    ] of cases) {
      const { module, flow } = analyze(code);

      expect(constantAt(flow, lastRead(module, firstName)), code).toEqual({
        ok: true,
        value: firstValue,
      });
      expect(constantAt(flow, lastRead(module, secondName)), code).toEqual({
        ok: true,
        value: secondValue,
      });
    }
  });

  it("joins unknown logical assignment paths and member getters", () => {
    const unknown = analyze("let x=flag; let y=0; x ??= (y=1); y;");

    expect(constantAt(unknown.flow, lastRead(unknown.module, "y")).ok).toBe(
      false
    );

    const member = analyze(
      "let x=0; let y=0; const o={get p(){x=2; return 1}, set p(v){}}; o.p ||= (y=1); y;"
    );

    expect(constantAt(member.flow, lastRead(member.module, "y")).ok).toBe(
      false
    );
  });
});
