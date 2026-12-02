import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { init, killThreads } from "z3-solver";

import { rebuildBundle } from "../../src/restore/rebuild.js";
import { expectSameBehavior } from "./helpers.js";

/**
 * 重建规则的形式化证明。
 *
 * 这里证明的不是“整个 JS 程序等价”（不可判定），而是每条结构变换所依赖的
 * 抽象不变量：如果守卫谓词成立，那么效果轨迹 / 求值次数 / 读集合保持不变。
 * 具体实现与 JS 语义仍由对抗 + 差分测试覆盖，二者互补。
 */

let api;
let context;

beforeAll(async () => {
  api = await init();
  context = new api.Context("cj-rebuild-formal");
});

afterAll(async () => {
  if (api) {
    await killThreads(api.em).catch(() => {});
  }
});

async function prove(id, buildSolver) {
  const solver = buildSolver();
  const result = await solver.check();

  return { id, result, status: result === "unsat" ? "pass" : "fail" };
}

const N = 6;

function sums(context, terms) {
  return terms.reduce((acc, term) => acc.add(term), context.Int.val(0));
}

describe("formal: pure elimination preserves the effect trace", () => {
  it("keeps the relative order of all surviving effectful units", async () => {
    const effects = Array.from({ length: N }, (_, i) =>
      context.Bool.const(`e${i}`)
    );

    const removed = Array.from({ length: N }, (_, i) =>
      context.Bool.const(`r${i}`)
    );

    const { Int, If, Not, Implies } = context;
    const guard = removed.map((r, i) => Implies(r, Not(effects[i])));

    // 过滤后的索引：已保留单元在输出序列中的位置。
    const keptBefore = (index) =>
      sums(
        context,
        removed.slice(0, index).map((r) => If(r, Int.val(0), Int.val(1)))
      );

    const laws = [];

    for (let i = 0; i < N; i++) {
      for (let j = i + 1; j < N; j++) {
        laws.push(
          prove(`order/kept/${i}<${j}`, () => {
            const solver = new context.Solver();
            solver.add(...guard);
            solver.add(
              effects[i],
              effects[j],
              Not(removed[i]),
              Not(removed[j])
            );
            // 目标：idx(i) < idx(j)。取反应 UNSAT。
            solver.add(Not(keptBefore(i).lt(keptBefore(j))));

            return solver;
          })
        );
      }
    }

    const results = await Promise.all(laws);
    expect(results.filter((law) => law.status !== "pass")).toEqual([]);
  });

  it("preserves the number of executed effects", async () => {
    const effects = Array.from({ length: N }, (_, i) =>
      context.Bool.const(`ce${i}`)
    );

    const removed = Array.from({ length: N }, (_, i) =>
      context.Bool.const(`cr${i}`)
    );

    const { Int, If, Not, Implies, And } = context;

    const guard = removed.map((r, i) => Implies(r, Not(effects[i])));

    const before = sums(
      context,
      effects.map((effect) => If(effect, Int.val(1), Int.val(0)))
    );

    const after = sums(
      context,
      effects.map((effect, i) =>
        If(And(effect, Not(removed[i])), Int.val(1), Int.val(0))
      )
    );

    const law = await prove("count/effects", () => {
      const solver = new context.Solver();
      solver.add(...guard);
      solver.add(Not(before.eq(after)));

      return solver;
    });

    expect(law.status).toBe("pass");
  });
});

describe("formal: dead-branch folding selects exactly one branch", () => {
  it("constant true evaluates only the consequent", async () => {
    const { Int, Bool, If, Not } = context;
    const test = Bool.const("t");
    const traceIf = Int.const("traceIf");
    const traceA = Int.const("traceA");
    const traceB = Int.const("traceB");

    const law = await prove("branch/true", () => {
      const solver = new context.Solver();
      // 定义：if 的轨迹是先求 test，再求被选中的分支。
      solver.add(traceIf.eq(If(test, traceA, traceB)), test);
      solver.add(Not(traceIf.eq(traceA)));

      return solver;
    });

    expect(law.status).toBe("pass");
  });

  it("constant false evaluates only the alternate", async () => {
    const { Int, Bool, If, Not } = context;
    const test = Bool.const("t2");
    const traceIf = Int.const("traceIf2");
    const traceA = Int.const("traceA2");
    const traceB = Int.const("traceB2");

    const law = await prove("branch/false", () => {
      const solver = new context.Solver();
      solver.add(traceIf.eq(If(test, traceA, traceB)), Not(test));
      solver.add(Not(traceIf.eq(traceB)));

      return solver;
    });

    expect(law.status).toBe("pass");
  });
});

describe("formal: unread bindings cannot affect the read environment", () => {
  it("storing an unread name leaves every other read unchanged", async () => {
    const { Int, Array: Z3Array, Select, Store, Not } = context;
    const env = Z3Array.const("env", Int.sort(), Int.sort());
    const declared = Int.const("declared");
    const value = Int.const("value");
    const read = Int.const("read");
    const next = Store(env, declared, value);

    for (let index = 0; index < 5; index++) {
      const law = await prove(`binding/unread/${index}`, () => {
        const solver = new context.Solver();
        solver.add(read.eq(Int.val(index + 1)));
        solver.add(Not(read.eq(declared)));
        // 目标：Select(next, read) = Select(env, read)。取反应 UNSAT。
        solver.add(Not(Select(next, read).eq(Select(env, read))));

        return solver;
      });

      expect(law.status).toBe("pass");
    }
  });
});

describe("formal: spot checks align proofs with implementation", () => {
  it("pure elimination spot check", () => {
    const input = "(function () { var dead = 1; 0; return 2; })();";
    const output = rebuildBundle(input).code;
    expectSameBehavior(input, output, "spot/pure");
    expect(output).not.toContain("dead");
  });

  it("dead branch spot check", () => {
    const input =
      '(function () { if (false) { log.push("x"); } return 3; })();';

    const output = rebuildBundle(input).code;
    expectSameBehavior(input, output, "spot/branch");
    expect(output).not.toContain("log.push");
  });

  it("unread binding spot check", () => {
    const input = "(function () { var a = 1; var dead = 2; return a; })();";
    const output = rebuildBundle(input).code;
    expectSameBehavior(input, output, "spot/binding");
    expect(output).not.toMatch(/\bdead\b/);
  });
});
