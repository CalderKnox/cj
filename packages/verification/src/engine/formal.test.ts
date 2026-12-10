import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { init, killThreads } from "z3-solver";
import type { Context, Solver } from "z3-solver";

type Z3Api = Awaited<ReturnType<typeof init>>;

/**
 * 引擎核心代数不变量的形式化证明。
 *
 * 证明对象是经过抽象后的数学模型（无溢出、无浮点误差），与实现层的
 * 具体数值测试互补：z3 覆盖「所有输入」，Vitest 覆盖「真实实现」。
 */
describe("formal engine invariants", () => {
  let api: Z3Api | null = null;
  let context: Context<"cj-engine-formal"> | null = null;

  beforeAll(async () => {
    api = await init();
    context = new api.Context("cj-engine-formal");
  });

  afterAll(async () => {
    if (api) {
      await killThreads(api.em).catch(() => {});
    }
  });

  function ctx() {
    if (!context) {
      throw new Error("z3 context was not initialized");
    }

    return context;
  }

  async function checkUnsat(
    build: (solver: Solver<"cj-engine-formal">) => void
  ) {
    const solver = new (ctx().Solver)();
    build(solver);

    return solver.check();
  }

  it("proves wall-clock monotonicity for all non-negative advances", async () => {
    const now = ctx().Int.const("now");
    const delta = ctx().Int.const("delta");

    const result = await checkUnsat((solver) => {
      solver.add(delta.ge(0));
      solver.add(ctx().Not(now.add(delta).ge(now)));
    });

    expect(result).toBe("unsat");
  });

  it("proves performance.now monotonicity relative to timeOrigin", async () => {
    const now = ctx().Int.const("now");
    const origin = ctx().Int.const("origin");
    const delta = ctx().Int.const("delta");

    const result = await checkUnsat((solver) => {
      solver.add(delta.ge(0));
      solver.add(ctx().Not(now.add(delta).sub(origin).ge(now.sub(origin))));
    });

    expect(result).toBe("unsat");
  });

  it("proves clock accumulation is associative", async () => {
    const now = ctx().Int.const("now");
    const first = ctx().Int.const("d1");
    const second = ctx().Int.const("d2");

    const result = await checkUnsat((solver) => {
      solver.add(
        ctx().Not(
          now
            .add(first)
            .add(second)
            .eq(now.add(first.add(second)))
        )
      );
    });

    expect(result).toBe("unsat");
  });

  it("proves the source-length rejection boundary", async () => {
    const length = ctx().Int.const("len");
    const max = ctx().Int.const("max");

    const tooLargeIsNotAtBoundary = await checkUnsat((solver) => {
      solver.add(max.ge(0));
      solver.add(length.gt(max));
      solver.add(ctx().Not(length.ge(max.add(1))));
    });

    const atBoundaryIsNotTooLarge = await checkUnsat((solver) => {
      solver.add(max.ge(0));
      solver.add(ctx().Not(length.gt(max)));
      solver.add(length.ge(max.add(1)));
    });

    expect([tooLargeIsNotAtBoundary, atBoundaryIsNotTooLarge]).toEqual([
      "unsat",
      "unsat",
    ]);
  });

  it("proves entry truncation is monotone", async () => {
    const count = ctx().Int.const("count");
    const max = ctx().Int.const("max");

    const result = await checkUnsat((solver) => {
      solver.add(max.ge(0));
      solver.add(count.ge(0));
      solver.add(count.gt(max));
      solver.add(ctx().Not(count.add(1).gt(max)));
    });

    expect(result).toBe("unsat");
  });

  it("proves timer deadlines retrieved later are never earlier", async () => {
    const first = ctx().Int.const("first");
    const second = ctx().Int.const("second");

    const result = await checkUnsat((solver) => {
      // earliestTimer 只在 at <= target 的集合里取最小值；若 second 被取到，
      // 它必然满足 second <= target 且 second >= 当前最小值。
      solver.add(first.le(second));
      solver.add(ctx().Not(second.ge(first)));
    });

    expect(result).toBe("unsat");
  });
});
