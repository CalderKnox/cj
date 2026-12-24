import {
  createClosedRuntime,
  restoreProgram,
  verifyEquivalence,
} from "@cj/restore";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { init, killThreads } from "z3-solver";
import type { Bool, Context } from "z3-solver";

type Z3Api = Awaited<ReturnType<typeof init>>;
type Z3Context = Context<"cj-restore-formal">;
type Z3Solver = InstanceType<Z3Context["Solver"]>;
type Z3Bool = Bool<"cj-restore-formal">;

let api: Z3Api | null = null;
let context: Z3Context | null = null;

function requireContext() {
  if (context === null) {
    throw new Error("z3 context has not been initialized");
  }

  return context;
}

/**
 * 封闭运行时等价判定的形式化证明。
 *
 * 这里证明的不是“整个 JS 程序等价”（不可判定），而是 `verifyEquivalence()`
 * / `replayProgram()` / `restoreProgram()` 所依赖的抽象决策代数：判定表、
 * 重放指纹、fail-closed 选择、参数对称性与虚拟时钟单调性。具体实现与真实
 * JS 语义由封闭运行时差分测试与 spot check 覆盖，二者互补。
 *
 * 证明方式统一为：把目标律取反后交给 z3，结果为 UNSAT 即对**所有输入**成立。
 */

describe("formal: restore closed-runtime decision laws", () => {
  beforeAll(async () => {
    api = await init();
    context = new api.Context("cj-restore-formal");
  });

  afterAll(async () => {
    if (api !== null) {
      await killThreads(api.em).catch(() => {});
    }
  });

  function checkUnsat(build: (solver: Z3Solver) => void) {
    const solver = new (requireContext().Solver)();
    build(solver);

    return solver.check();
  }

  // `verifyEquivalence()` 的三值判定，编码为互斥的 Int 常量。
  const UNSTABLE = 0;
  const EQUIVALENT = 1;
  const DIFFERENT = 2;

  function verdict(
    stableLeft: Z3Bool,
    stableRight: Z3Bool,
    equalFingerprints: Z3Bool
  ) {
    const { If, Or, Not, Int } = requireContext();

    return If(
      Or(Not(stableLeft), Not(stableRight)),
      Int.val(UNSTABLE),
      If(equalFingerprints, Int.val(EQUIVALENT), Int.val(DIFFERENT))
    );
  }

  it("proves stable sides + equal fingerprints yield 'equivalent'", async () => {
    const context = requireContext();
    const stableLeft = context.Bool.const("stableLeft");
    const stableRight = context.Bool.const("stableRight");
    const equal = context.Bool.const("equalFingerprints");
    const decision = verdict(stableLeft, stableRight, equal);

    const result = await checkUnsat((solver) => {
      solver.add(stableLeft, stableRight, equal);
      solver.add(context.Not(decision.eq(context.Int.val(EQUIVALENT))));
    });

    expect(result).toBe("unsat");
  });

  it("proves 'equivalent' implies both sides stable and fingerprints equal", async () => {
    const context = requireContext();
    const stableLeft = context.Bool.const("stableLeft2");
    const stableRight = context.Bool.const("stableRight2");
    const equal = context.Bool.const("equalFingerprints2");
    const decision = verdict(stableLeft, stableRight, equal);

    const result = await checkUnsat((solver) => {
      solver.add(decision.eq(context.Int.val(EQUIVALENT)));
      solver.add(context.Not(context.And(stableLeft, stableRight, equal)));
    });

    expect(result).toBe("unsat");
  });

  it("proves stable but unequal fingerprints yield 'different'", async () => {
    const context = requireContext();
    const stableLeft = context.Bool.const("stableLeft3");
    const stableRight = context.Bool.const("stableRight3");
    const equal = context.Bool.const("equalFingerprints3");
    const decision = verdict(stableLeft, stableRight, equal);

    const result = await checkUnsat((solver) => {
      solver.add(stableLeft, stableRight, context.Not(equal));
      solver.add(context.Not(decision.eq(context.Int.val(DIFFERENT))));
    });

    expect(result).toBe("unsat");
  });

  it("proves all-equal replay fingerprints make every pair equal", async () => {
    const context = requireContext();
    const { Int, And, Not } = context;
    const common = Int.const("commonFingerprint");

    const fingerprints = Array.from({ length: 4 }, (_, index) =>
      Int.const(`replayFingerprint${index}`)
    );

    // 前提：所有重放指纹都等于同一个 f。
    const allEqual = And(
      ...fingerprints.map((fingerprint) => fingerprint.eq(common))
    );

    const pairs = [];

    for (let i = 0; i < fingerprints.length; i++) {
      for (let j = i + 1; j < fingerprints.length; j++) {
        const left = fingerprints[i];
        const right = fingerprints[j];

        if (left === undefined || right === undefined) {
          throw new Error("fingerprint index out of range");
        }

        pairs.push(
          checkUnsat((solver) => {
            solver.add(allEqual);
            // 取反：存在一对不等。
            solver.add(Not(left.eq(right)));
          })
        );
      }
    }

    await expect(Promise.all(pairs)).resolves.toEqual(pairs.map(() => "unsat"));
  });

  it("proves strict mode returns the original input whenever verification fails", async () => {
    const context = requireContext();
    const { Bool, Int, And, Not, If } = context;
    const strict = Bool.const("strict");
    const rebuildVerified = Bool.const("rebuildVerified");
    const behaviorVerified = Bool.const("behaviorVerified");
    const inputCode = Int.const("inputCode");
    const candidateCode = Int.const("candidateCode");

    // restore.js：verified = rebuildVerified ∧ behaviorVerified；
    // strict 下任何未验证都回退，finalCode 取原始输入。
    const verified = And(rebuildVerified, behaviorVerified);
    const reverted = And(strict, Not(verified));
    const returned = If(reverted, inputCode, candidateCode);

    const behaviorFailure = await checkUnsat((solver) => {
      solver.add(strict, rebuildVerified, Not(behaviorVerified));
      solver.add(Not(returned.eq(inputCode)));
    });

    const rebuildFailure = await checkUnsat((solver) => {
      solver.add(strict, behaviorVerified, Not(rebuildVerified));
      solver.add(Not(returned.eq(inputCode)));
    });

    expect([behaviorFailure, rebuildFailure]).toEqual(["unsat", "unsat"]);
  });

  it("proves the equivalence verdict is symmetric in argument order", async () => {
    const context = requireContext();
    const { Bool, Int, Not } = context;
    const stableLeft = Bool.const("symStableLeft");
    const stableRight = Bool.const("symStableRight");
    const left = Int.const("symLeftFingerprint");
    const right = Int.const("symRightFingerprint");
    const EQUIVALENT_BOOL = context.Int.val(EQUIVALENT);

    const forward = verdict(stableLeft, stableRight, left.eq(right));
    const backward = verdict(stableRight, stableLeft, right.eq(left));

    const pairEqualityIsSymmetric = await checkUnsat((solver) => {
      solver.add(Not(left.eq(right).eq(right.eq(left))));
    });

    const verdictIsSymmetric = await checkUnsat((solver) => {
      solver.add(
        Not(forward.eq(EQUIVALENT_BOOL).eq(backward.eq(EQUIVALENT_BOOL)))
      );
    });

    expect([pairEqualityIsSymmetric, verdictIsSymmetric]).toEqual([
      "unsat",
      "unsat",
    ]);
  });

  it("proves virtual clock advances never move time backwards", async () => {
    const context = requireContext();
    const { Int, Not } = context;
    const now1 = Int.const("clockNow1");
    const delta = Int.const("clockDelta");
    const now2 = Int.const("clockNow2");

    const result = await checkUnsat((solver) => {
      solver.add(delta.ge(0));
      solver.add(now2.eq(now1.add(delta)));
      solver.add(Not(now2.ge(now1)));
    });

    expect(result).toBe("unsat");
  });
});

describe("formal: spot checks align the laws with the implementation", () => {
  it("seals Date.now() and Math.random() across independent runtimes", async () => {
    const code = `(function () {
      return [Date.now(), Math.random(), performance.now()].join("|");
    })()`;

    const first = await createClosedRuntime();
    const second = await createClosedRuntime();

    try {
      expect(first.fingerprint(code)).toBe(second.fingerprint(code));
    } finally {
      await first.dispose();
      await second.dispose();
    }
  });

  it("classifies equal and unequal completion values", async () => {
    const equivalent = await verifyEquivalence("1 + 1", "2");
    const different = await verifyEquivalence("1", "2");

    expect(equivalent.status).toBe("equivalent");
    expect(different.status).toBe("different");
  });

  it("verifies a dead-code IIFE and keeps behavior equivalent", async () => {
    const input = `(function () {
      var dead = 1;
      0;
      if (false) { globalThis.__cj_restore_formal_dead = 1; }
      return 7;
    })();`;

    const result = await restoreProgram(input, { replays: 2 });

    expect(result.audit.status).toBe("verified");
    expect(result.audit.equivalence.status).toBe("equivalent");
    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("dead");

    // SAFETY: the test writes an ad-hoc global marker to prove the restore
    // path never observes it.
    const globalWithFlag = globalThis as typeof globalThis & {
      __cj_restore_formal_dead?: unknown;
    };

    expect(globalWithFlag.__cj_restore_formal_dead).toBeUndefined();
  });
});
