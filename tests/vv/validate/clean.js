import { cleanBundle } from "../../../src/restore/index.js";
import { truncate } from "../harness/stable.js";

/**
 * 一站式 clean（含沙箱前导）验证 lane。
 *
 * 对每个启用 `sandbox` 的语料 case 执行 `cleanBundle()`，并要求：
 * - 终态只能是 `verified` 或 `reverted`；
 * - `verified` 时：最终输出与原始输入等价（或无候选变化）、
 *   `audit.prepare` 存在且状态为 `verified` / `skipped`、输出 lint 通过；
 * - `reverted` 时：返回原始输入、`changed === false`、`guarantees` 为空；
 * - 至少执行一个 case，且至少一个 case 达到 `verified`（覆盖真实收益）。
 *
 * 该 lane 只消费 `cleanBundle` 的审计，不重新定义等价。
 */
/**
 * 内置对抗夹具：不依赖语料，即使语料被裁剪也能验证 lane 的核心契约。
 */
const CLEAN_FIXTURES = [
  {
    id: "xor-decoder",
    expect: "verified",
    code: `(function () {
      function dec(s, k) {
        var r = "";
        for (var i = 0; i < s.length; i++) {
          r += String.fromCharCode(s.charCodeAt(i) ^ k);
        }
        return r;
      }
      return dec("\\x10\\x1d\\x14\\x14\\x17", 0x78);
    })();`,
  },
  {
    id: "cross-call-state",
    expect: "reverted",
    code: `function dec(x) {
      dec.count = (dec.count || 0) + 1;
      return x + dec.count;
    }
    var a = dec(10);
    var b = dec(10);
    console.log(a, b);`,
  },
  {
    id: "module-source",
    expect: "reverted",
    options: { sourceType: "module" },
    code: `export const value = dec(0);
    function dec(i) { return ["x"][i]; }`,
  },
  {
    id: "prelude-replay",
    expect: "verified",
    code: `function table() {
      var store = ["a", "b"];
      table = function () { return store; };
      return table();
    }
    function dec(i) {
      dec = function (j) { return table()[j]; };
      return dec(i);
    }
    (function () { var t = table(); t.push(t.shift()); })();
    var out = dec(1);`,
  },
];

export const cleanLane = {
  id: "validate/clean",
  label: "一站式清洁验证",
  category: "validate",
  async run(ctx) {
    const findings = [];
    const checks = [];
    const timeoutMs = ctx.config.execute.timeoutMs ?? 1000;
    const limits = { timeoutMs };
    const corpusCases = (ctx.cases ?? [])
      .filter((testCase) => testCase.options?.sandbox === true)
      .map((testCase) => ({
        id: `corpus:${testCase.id}`,
        code: testCase.code,
        options: testCase.options ?? {},
      }));
    const cases = [
      ...CLEAN_FIXTURES.map((fixture) => ({
        id: `fixture:${fixture.id}`,
        code: fixture.code,
        options: { sandbox: true, ...fixture.options },
        expect: fixture.expect,
      })),
      ...corpusCases,
    ];

    if (cases.length === 0) {
      findings.push({
        severity: "error",
        code: "clean-no-sandbox-cases",
        message: "clean lane requires at least one sandbox case",
      });
    }

    for (const testCase of cases) {
      const id = `clean:${testCase.id}`;
      let result;

      try {
        result = await cleanBundle(testCase.code, {
          ...testCase.options,
          sandbox: true,
          sandboxOptions: {
            ...testCase.options?.sandboxOptions,
            timeoutMs,
          },
          replays: 2,
          limits,
        });
      } catch (error) {
        checks.push({
          id,
          kind: "clean",
          status: "fail",
          error: truncate(error?.message ?? String(error), 1000),
        });
        findings.push({
          severity: "error",
          code: "clean-error",
          file: id,
          message: truncate(error?.message ?? String(error), 1000),
        });

        continue;
      }

      const audit = result.audit;
      const verified = audit.status === "verified";
      const reverted = audit.status === "reverted";
      const identity = result.code === testCase.code;
      const equivalenceOk = verified
        ? audit.equivalence?.status === "equivalent" ||
          audit.equivalence?.reason === "no-candidate-changes"
        : true;
      const prepareOk = verified
        ? audit.prepare?.status === "verified" ||
          audit.prepare?.status === "skipped"
        : true;
      const lintOk = verified ? audit.clean?.lint?.status === "pass" : true;
      const revertOk = reverted ? identity && result.changed === false : true;
      const expectedOk =
        !testCase.expect ||
        (testCase.expect === "verified" ? verified : reverted);

      const ok =
        (verified || reverted) &&
        equivalenceOk &&
        prepareOk &&
        lintOk &&
        revertOk &&
        expectedOk;

      checks.push({
        id,
        kind: "clean",
        status: ok ? "pass" : "fail",
        expected: testCase.expect ?? "verified-or-reverted-with-invariants",
        actual: `${audit.status}/${audit.equivalence?.status ?? "-"}`,
        prepare: audit.prepare?.status ?? null,
        lint: audit.clean?.lint?.status ?? null,
        changed: result.changed,
      });

      if (!expectedOk) {
        findings.push({
          severity: "error",
          code: "clean-expected-status",
          file: id,
          message: `期望 ${testCase.expect}，实际 ${audit.status}`,
        });
      }

      if (!verified && !reverted) {
        findings.push({
          severity: "error",
          code: "clean-unexpected-status",
          file: id,
          message: `clean 状态为 ${audit.status}`,
        });
      }

      if (!equivalenceOk) {
        findings.push({
          severity: "error",
          code: "clean-not-equivalent",
          file: id,
          message: `最终等价状态为 ${audit.equivalence?.status}`,
        });
      }

      if (!prepareOk) {
        findings.push({
          severity: "error",
          code: "clean-prepare-not-verified",
          file: id,
          message: `prepare 状态为 ${audit.prepare?.status ?? "missing"}`,
        });
      }

      if (!lintOk) {
        findings.push({
          severity: "error",
          code: "clean-lint-failed",
          file: id,
          message: `输出 lint 状态为 ${audit.clean?.lint?.status ?? "missing"}`,
          evidence: { introduced: audit.clean?.lint?.introduced ?? null },
        });
      }

      if (!revertOk) {
        findings.push({
          severity: "error",
          code: "clean-revert-not-identity",
          file: id,
          message: "reverted 结果必须原样返回输入",
        });
      }
    }

    const executed = checks.filter((check) => check.status !== "skip");
    const passed = executed.filter((check) => check.status === "pass").length;
    const verifiedCount = checkedVerified(checks);

    if (cases.length > 0 && verifiedCount === 0) {
      findings.push({
        severity: "error",
        code: "clean-no-verified-case",
        message: "clean lane produced no verified sandbox case",
      });
    }

    return {
      status: findings.length > 0 ? "fail" : "pass",
      summary: {
        fixtures: CLEAN_FIXTURES.length,
        corpusCases: corpusCases.length,
        cases: executed.length,
        passed,
        failed: executed.length - passed,
        verified: verifiedCount,
        reverted: executed.length - verifiedCount,
      },
      checks,
      findings,
    };
  },
};

function checkedVerified(checks) {
  return checks.filter(
    (check) => check.status === "pass" && check.actual?.startsWith("verified/")
  ).length;
}
