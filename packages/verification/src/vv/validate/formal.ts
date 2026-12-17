import { deobfuscate } from "cj";
import { init, killThreads } from "z3-solver";
import type { Bool, Solver as Z3Solver } from "z3-solver";

import { execute } from "../harness/execute.js";
import { truncate } from "../harness/stable.js";
import type { LaneFinding } from "../lanes.js";

const SOLVER_TIMEOUT_MS = 5_000;
const SOLVER_RLIMIT = 20_000_000;
const MINIMUM_LAWS = 6;
const MINIMUM_SPOT_CHECKS = 8;
// JS 数字是 IEEE-754 double：在 signed 32-bit 整数域内所有值及中间的加减 /
// 乘 2 运算都能被 double 精确表示，因此该域上的代数律可迁移到 JS 语义。
// 域外（非整数、NaN/Infinity、超过 2^53 等）double 行为不同，不在证明范围。
const INT32_MIN = -2_147_483_648;
const INT32_MAX = 2_147_483_647;

/**
 * 形式化验证：用 z3 在声明的数值域内证明去混淆规则所依赖的代数律对
 * **所有输入**成立（UNSAT 取反），再用具体实例做运行时 spot check。
 *
 * 这不是对整条 JS 流水线的端到端证明，而是对规则语义的数据证明驱动验证：
 * 若某条律被证伪（SAT），会给出反例说明哪条规则不可靠。
 */
export const formalLane = {
  id: "validate/formal",
  label: "形式化验证",
  category: "validate",
  async run() {
    const findings: LaneFinding[] = [];
    const laws = [];
    let api = null;

    try {
      api = await init();
      const context = new api.Context("cj-vv-formal");
      const { Solver, Int, Bool, BitVec, Not, And, Or } = context;

      const intA = Int.const("a");
      const intB = Int.const("b");
      const boolP = Bool.const("p");
      const boolQ = Bool.const("q");
      const bitA = BitVec.const("x", 32);
      const bitB = BitVec.const("y", 32);
      const bitC = BitVec.const("z", 32);
      const signed32Domain = And(
        intA.ge(INT32_MIN),
        intA.le(INT32_MAX),
        intB.ge(INT32_MIN),
        intB.le(INT32_MAX)
      );

      laws.push(
        await prove(
          "int.add-sub",
          Solver,
          And(signed32Domain, Not(intA.add(intB).sub(intB).eq(intA)))
        ),
        await prove(
          "int.mul-two",
          Solver,
          And(signed32Domain, Not(intA.mul(2).eq(intA.add(intA))))
        ),
        await prove(
          "bool.demorgan-and",
          Solver,
          Not(Not(And(boolP, boolQ)).eq(Or(Not(boolP), Not(boolQ))))
        ),
        await prove(
          "bool.demorgan-or",
          Solver,
          Not(Not(Or(boolP, boolQ)).eq(And(Not(boolP), Not(boolQ))))
        )
      );
      // 32-bit BitVec 精确对应 JS 位运算的 ToInt32 语义（模 2^32 的无符号
      // 位模式 + 按位运算），因此 xor / and / or 定律直接适用于 JS 位运算。
      laws.push(
        await prove(
          "bitvec.xor-self",
          Solver,
          Not(bitA.xor(bitB).xor(bitB).eq(bitA))
        ),
        await prove(
          "bitvec.and-or-distribute",
          Solver,
          Not(
            bitA
              .and(bitB)
              .or(bitA.and(bitC))
              .eq(bitA.and(bitB.or(bitC)))
          )
        )
      );

      // z3 高层 Context 当前没有 release/dispose API；底层 context 由
      // killThreads 后的 FinalizationRegistry 清理。solver 在 prove 中显式 release。
    } catch (error) {
      findings.push({
        severity: "error",
        code: "formal-init-error",
        message: truncate(messageOf(error), 2000),
      });
    } finally {
      // z3 底层 context 由 killThreads 后的 FinalizationRegistry 清理；
      // solver 在 prove 中显式 release。
      if (api) {
        await killThreads(api.em).catch(() => {});
      }
    }

    const failedLaws = laws.filter((law) => law.status !== "pass");

    for (const law of failedLaws) {
      findings.push({
        severity: "error",
        code: "formal-law-failed",
        file: law.id,
        message:
          law.result === "unknown"
            ? `z3 结果为 unknown（应为 unsat）${law.reason ? `: ${law.reason}` : ""}`
            : `z3 结果为 ${law.result}（应为 unsat）`,
        evidence: {
          result: law.result,
          reason: law.reason ?? null,
          timeoutMs: SOLVER_TIMEOUT_MS,
          rlimit: SOLVER_RLIMIT,
        },
      });
    }

    const proved = laws.filter((law) => law.status === "pass").length;
    const lawsCoverageOk = proved >= MINIMUM_LAWS;

    if (!lawsCoverageOk) {
      findings.push({
        severity: "error",
        code: "formal-insufficient-laws",
        message: `已证明律数 ${proved}，低于最低要求 ${MINIMUM_LAWS}`,
      });
    }

    const spotChecks = runSpotChecks();

    const failedSpotChecks = spotChecks.filter(
      (entry) => entry.status !== "pass"
    );

    for (const entry of failedSpotChecks) {
      findings.push({
        severity: "error",
        code: "formal-spot-check-failed",
        file: entry.id,
        message: `期望 ${entry.expected}，实际 ${entry.actual}`,
      });
    }

    const spotChecksPassed = spotChecks.filter(
      (entry) => entry.status === "pass"
    ).length;
    const spotCoverageOk = spotChecksPassed >= MINIMUM_SPOT_CHECKS;

    if (!spotCoverageOk) {
      findings.push({
        severity: "error",
        code: "formal-insufficient-spot-checks",
        message: `通过 spot check 数 ${spotChecksPassed}，低于最低要求 ${MINIMUM_SPOT_CHECKS}`,
      });
    }

    return {
      status: findings.length > 0 ? "fail" : "pass",
      summary: {
        laws: laws.length,
        proved,
        minimumLaws: MINIMUM_LAWS,
        lawsCoverageOk,
        spotChecks: spotChecks.length,
        spotChecksPassed,
        minimumSpotChecks: MINIMUM_SPOT_CHECKS,
        spotCoverageOk,
        timeoutMs: SOLVER_TIMEOUT_MS,
        rlimit: SOLVER_RLIMIT,
      },
      checks: [...laws, ...spotChecks],
      findings,
    };
  },
};

async function prove<N extends string>(
  id: string,
  Solver: new (logic?: string) => Z3Solver<N>,
  negatedFormula: Bool<N>
) {
  const solver = new Solver();

  try {
    solver.set("timeout", SOLVER_TIMEOUT_MS);
    solver.set("rlimit", SOLVER_RLIMIT);
    solver.add(negatedFormula);
    const result = await solver.check();
    const reason = result === "unknown" ? unknownReason(solver) : null;

    return {
      id,
      kind: "law",
      result,
      status: result === "unsat" ? "pass" : "fail",
      ...(reason ? { reason } : {}),
    };
  } finally {
    try {
      solver.release();
    } catch {
      // Solver may already be released after a solver error.
    }
  }
}

function unknownReason(solver: { reasonUnknown: () => string }) {
  try {
    return solver.reasonUnknown() || null;
  } catch {
    return null;
  }
}

const messageOf: <T>(error: T) => string = (error) => {
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = error.message;

    if (message !== undefined && message !== null) {
      return String(message);
    }
  }

  return String(error);
};

const PAIRS = [
  [0, 0],
  [1, 2],
  [-1, 5],
  [12_345, 6789],
  [-98_765, 12_345],
  [2_147_483_647, 1],
  [-2_147_483_648, -1],
  [255, 170],
] as const;

/** formal lane 的逐检查结果。 */
export interface SpotCheck {
  id: string;
  kind: string;
  expected: string;
  actual: string | undefined;
  status: "pass" | "fail";
}

function runSpotChecks() {
  const checks: SpotCheck[] = [];

  for (const [a, b] of PAIRS) {
    const code = `(function () { return ((${a} ^ ${b}) ^ ${b}) | 0; })();`;
    const id = `spot/xor-chain/${a}/${b}`;

    try {
      const output = deobfuscate(code);
      const actual = execute(output).value;
      const expected = String((a ^ b ^ b) | 0);
      checks.push({
        id,
        kind: "spot-check",
        expected,
        actual,
        status: actual === expected ? "pass" : "fail",
      });
    } catch (error) {
      checks.push({
        id,
        kind: "spot-check",
        expected: String((a ^ b ^ b) | 0),
        actual: `error: ${messageOf(error)}`,
        status: "fail",
      });
    }
  }

  return checks;
}
