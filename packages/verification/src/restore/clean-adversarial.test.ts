import { restoreProgram, verifyEquivalence } from "@cj/restore";
import { describe, expect, it } from "vitest";

/**
 * 对抗性“干净重建”不变式套件。
 *
 * 每个样本都经过 `restoreProgram(code, { replays: 1, strict: true })`，
 * 断言唯一的两种出口：
 *
 * 1. `verified`：要么封闭运行时给出 `equivalent`（此时再做一次独立差分
 *    重放，确认不是自证其说），要么候选与输入逐字节相同（`no-candidate-changes`
 *    的身份路径，行为天然相同）；
 * 2. `reverted`：`code` 必须原样返回输入，`changed === false`。
 *
 * 绝不允许出现“verified 但 equivalence 为 different / unstable / inconclusive”
 * 的结果——那正是“接受了一次改变副作用的变换”。
 */

const LIMITS = Object.freeze({
  timeoutMs: 300,
  settleMicrotasks: 200,
  maxLogEntries: 64,
});

const RESTORE_OPTIONS = Object.freeze({
  replays: 1,
  strict: true,
  limits: LIMITS,
});

/**
 * 覆盖任务要求的效果类别的具体样本。
 * 每个样本都含一段可被结构化重建当作候选的死代码（通常是一个零引用局部
 * 绑定），从而尽量让流水线真的产生候选；但不断言它们一定发生变化。
 */
const SAMPLES = [
  // ------------------------------------------------------------------ read
  {
    id: "read/getter",
    code: `(function () {
      var log = [];
      var unused;
      var o = { get x() { log.push("get"); return 1; } };
      o.x;
      return log.join(",");
    })();`,
  },
  {
    id: "read/proxy",
    code: `(function () {
      var log = [];
      var unused;
      var p = new Proxy({}, { get: function (target, key) { log.push(key); return 3; } });
      var value = p.a;
      return log.join(",") + value;
    })();`,
  },
  {
    id: "read/tdz-typeof",
    code: `(function () {
      var unused;
      var observed;
      try { typeof x; observed = "no-throw"; } catch (error) { observed = error.name; }
      let x = 1;
      return observed + "#" + x;
    })();`,
  },
  {
    id: "read/member-throws",
    code: `(function () {
      var unused;
      var observed;
      try { null.field; observed = "no-throw"; } catch (error) { observed = error.name; }
      return observed;
    })();`,
  },

  // ----------------------------------------------------------------- write
  {
    id: "write/global-assignment",
    code: `(function () {
      var unused;
      globalThis.__cj_clean_adv_write = 1;
      return typeof globalThis.__cj_clean_adv_write;
    })();`,
  },
  {
    id: "write/object-mutation",
    code: `(function () {
      var unused;
      var o = { a: 1 };
      o.a = 2;
      o.b = 3;
      return o.a + o.b;
    })();`,
  },
  {
    id: "write/delete",
    code: `(function () {
      var unused;
      var o = { a: 1 };
      delete o.a;
      return "a" in o;
    })();`,
  },
  {
    id: "write/update",
    code: `(function () {
      var unused;
      var n = 0;
      n++;
      ++n;
      n += 3;
      return n;
    })();`,
  },

  // ------------------------------------------------------------- call / env
  {
    id: "env/math-random",
    code: `(function () {
      var unused;
      var value = Math.random();
      return value;
    })();`,
  },
  {
    id: "env/date-now",
    code: `(function () {
      var unused;
      return Date.now();
    })();`,
  },
  {
    id: "env/performance-now",
    code: `(function () {
      var unused;
      return performance.now();
    })();`,
  },
  {
    id: "env/console-log",
    code: `(function () {
      var unused;
      console.log("cj-clean-adv-log", 1);
      return 1;
    })();`,
  },
  {
    id: "env/set-timeout-zero",
    code: `(function () {
      var unused;
      setTimeout(function () { console.log("cj-clean-adv-timer"); }, 0);
      return 1;
    })();`,
  },
  {
    id: "env/promise-microtask",
    code: `(function () {
      var unused;
      Promise.resolve().then(function () { console.log("cj-clean-adv-microtask"); });
      return 1;
    })();`,
  },

  // --------------------------------------------------------------- control
  {
    id: "control/throw-finally",
    code: `(function () {
      var unused;
      var out = [];
      try {
        out.push("try");
        throw new Error("adv");
      } catch (error) {
        out.push(error.message);
      } finally {
        out.push("finally");
      }
      return out.join("|");
    })();`,
  },
  {
    id: "control/labeled-continue",
    code: `(function () {
      var unused;
      var log = [];
      outer: for (var i = 0; i < 3; i++) {
        for (var j = 0; j < 3; j++) {
          if (j === 1) continue outer;
          log.push(i + "" + j);
        }
      }
      return log.join(",");
    })();`,
  },
  {
    id: "control/return-in-dead-branch",
    code: `(function () {
      var unused;
      if (false) { return "dead"; }
      return "alive";
    })();`,
  },
  {
    id: "control/dead-branch-hoisted-var",
    code: `(function () {
      var unused;
      if (false) { var hidden = 1; return "dead"; }
      return typeof hidden;
    })();`,
  },

  // ------------------------------------------------------------------ bind
  {
    id: "bind/unreachable-var-hoisting",
    code: `(function () {
      var unused;
      if (false) { var x = 1; }
      return typeof x + "#" + String(x);
    })();`,
  },
  {
    id: "bind/annex-b-block-function",
    code: `(function () {
      var unused;
      if (false) { function f() { return 1; } }
      return typeof f;
    })();`,
  },
  {
    id: "bind/duplicate-function-declaration",
    code: `(function () {
      var unused;
      function f() { return 1; }
      var value = f();
      function f() { return 2; }
      return value;
    })();`,
  },
  {
    id: "bind/var-merged-into-dead-branch",
    code: `(function () {
      var a;
      if (false) { a = 1; }
      var unused;
      return typeof a + "#" + String(a);
    })();`,
  },
  {
    id: "bind/merged-declaration-and-assignment",
    code: `(function () {
      var a;
      a = 1;
      var unused;
      return a;
    })();`,
  },

  // -------------------------------------------------------- destructuring
  {
    id: "destructuring/getter",
    code: `(function () {
      var log = [];
      var unused;
      var { x } = { get x() { log.push("get"); return 1; } };
      var [y] = [log.push("iter")];
      return log.join(",") + "#" + x + y;
    })();`,
  },

  // ------------------------------------------------------------------ meta
  {
    id: "meta/direct-eval",
    code: `(function () {
      var unused;
      var x = 1;
      eval("x = 2");
      return x;
    })();`,
  },
  {
    id: "meta/with",
    code: `(function () {
      var unused;
      var o = { x: 2 };
      with (o) { return x; }
    })();`,
  },
  {
    id: "meta/function-constructor",
    code: `(function () {
      var unused;
      var f = Function("return 42");
      return f();
    })();`,
  },

  // ----------------------------------------------------------------- async
  {
    id: "async/await",
    code: `(function () {
      var unused;
      async function f() { await 1; return 2; }
      return typeof f;
    })();`,
  },
  {
    id: "async/yield",
    code: `(function () {
      var unused;
      function* g() { yield 1; yield 2; }
      var it = g();
      return it.next().value + it.next().value;
    })();`,
  },
  {
    id: "async/unhandled-rejection",
    code: `(function () {
      var unused;
      Promise.reject(new Error("cj-clean-adv-rejection"));
      return 1;
    })();`,
  },

  // ----------------------------------------------------------------- state
  {
    id: "state/local-storage",
    code: `(function () {
      var unused;
      localStorage.setItem("cj-clean-adv", "local");
      return localStorage.getItem("cj-clean-adv");
    })();`,
  },
  {
    id: "state/session-storage",
    code: `(function () {
      var unused;
      sessionStorage.setItem("cj-clean-adv", "session");
      return sessionStorage.getItem("cj-clean-adv");
    })();`,
  },
  {
    id: "state/document-cookie",
    code: `(function () {
      var unused;
      document.cookie = "cj_clean_adv=1";
      return 1;
    })();`,
  },
  {
    id: "state/location-href",
    code: `(function () {
      var unused;
      location.href = "https://example.invalid/cj-clean-adv";
      return 1;
    })();`,
  },
  {
    id: "state/window-name",
    code: `(function () {
      var unused;
      window.name = "cj-clean-adv-name";
      return window.name;
    })();`,
  },

  // ------------------------------------------------------------ primitives
  {
    id: "primitives/throw-number",
    code: `(function () {
      var unused;
      throw 42;
    })();`,
  },
  {
    id: "primitives/throw-error-42",
    code: `(function () {
      var unused;
      throw new Error("42");
    })();`,
  },
  {
    id: "primitives/negative-zero",
    code: `(function () {
      var unused;
      return -0;
    })();`,
  },
  {
    id: "primitives/nan-infinity",
    code: `(function () {
      var unused;
      return [NaN, Infinity, -Infinity];
    })();`,
  },
  {
    id: "primitives/symbol",
    code: `(function () {
      var unused;
      var s = Symbol("cj-clean-adv");
      return typeof s;
    })();`,
  },
  {
    id: "primitives/symbol-global",
    code: `(function () {
      var unused;
      globalThis[Symbol.for("cj.clean.adv")] = 1;
      return 1;
    })();`,
  },
  {
    id: "primitives/map-set-order",
    code: `(function () {
      var unused;
      var m = new Map([["b", 1], ["a", 2]]);
      var s = new Set([3, 1, 2]);
      return Array.from(m.keys()).join(",") + "|" + Array.from(s).join(",");
    })();`,
  },
];

/**
 * 封闭运行时必须区分、因此绝不能被“等价”合并的差分对。
 * 这些不是重建立即变换的样本，而是证明观察面足以支撑不变式的对照。
 */
const DIFFERENTIAL_PAIRS = [
  {
    id: "primitives/throw-42-vs-error-42",
    left: "throw 42",
    right: 'throw new Error("42")',
  },
  {
    id: "primitives/throw-string-vs-error",
    left: 'throw "boom"',
    right: 'throw new Error("boom")',
  },
  {
    id: "primitives/negative-zero-vs-zero",
    left: "var unused; -0",
    right: "var unused; 0",
  },
  {
    id: "primitives/nan-vs-infinity",
    left: "NaN",
    right: "Infinity",
  },
  {
    id: "primitives/symbol-state",
    left: 'globalThis[Symbol.for("cj.clean.adv.pair")] = 1; 0',
    right: 'globalThis[Symbol.for("cj.clean.adv.pair")] = 2; 0',
  },
  {
    id: "primitives/map-order",
    left: 'Array.from(new Map([["a", 1], ["b", 2]]).keys()).join(",")',
    right: 'Array.from(new Map([["b", 2], ["a", 1]]).keys()).join(",")',
  },
  {
    id: "primitives/set-order",
    left: "Array.from(new Set([1, 2, 3])).join(',')",
    right: "Array.from(new Set([3, 2, 1])).join(',')",
  },
  {
    id: "env/unhandled-rejection-message",
    left: 'Promise.reject(new Error("A")); 0',
    right: 'Promise.reject(new Error("B")); 0',
  },
];

async function assertRestoreInvariant(sample: { id: string; code: string }) {
  const result = await restoreProgram(sample.code, RESTORE_OPTIONS);
  const { audit } = result;
  const { equivalence } = audit;

  expect(
    ["verified", "reverted"],
    `${sample.id}: strict mode only yields verified or reverted`
  ).toContain(audit.status);

  if (audit.status === "reverted") {
    // fail-closed：没有通过验证就必须逐字节返回输入。
    expect(result.code, `${sample.id}: reverted output equals input`).toBe(
      sample.code
    );
    expect(result.changed, `${sample.id}: reverted output is unchanged`).toBe(
      false
    );
    expect(result.audit.outputHash, `${sample.id}: reverted hashes match`).toBe(
      result.audit.inputHash
    );
    expect(
      result.audit.guarantees,
      `${sample.id}: reverted has no guarantees`
    ).toEqual([]);

    return result;
  }

  expect(audit.status).toBe("verified");

  if (equivalence.status !== "equivalent") {
    // 唯一允许的“无等价证据的 verified”是根本没有候选改动：
    // 输出与输入逐字节相同，行为自然相同。
    expect(
      equivalence.status,
      `${sample.id}: verified without equivalence must be identity`
    ).toBe("skipped");

    const reason = "reason" in equivalence ? equivalence.reason : undefined;

    expect(reason).toBe("no-candidate-changes");
    expect(result.code).toBe(sample.code);
    expect(result.changed).toBe(false);

    return result;
  }

  // 声称等价且确实改动过代码：独立再做一次差分重放，确认这项声明可复现。
  expect(
    result.code,
    `${sample.id}: equivalent verification implies a change`
  ).not.toBe(sample.code);

  const replay = await verifyEquivalence(sample.code, result.code, {
    replays: 1,
    limits: LIMITS,
  });

  expect(
    replay.status,
    `${sample.id}: independent replay agrees with verified equivalence`
  ).toBe("equivalent");
  expect(
    replay.original.fingerprints[0],
    `${sample.id}: fingerprint match`
  ).toBe(replay.restored.fingerprints[0]);

  return result;
}

describe("clean adversarial: restore never accepts a behavior change", () => {
  it.each(SAMPLES)(
    "$id preserves effects or reverts to input",
    async (sample) => {
      await assertRestoreInvariant(sample);
    }
  );
});

describe("clean adversarial: closed runtime distinguishes side-effect categories", () => {
  it.each(DIFFERENTIAL_PAIRS)("$id is observed as different", async (pair) => {
    const report = await verifyEquivalence(pair.left, pair.right, {
      replays: 1,
      limits: LIMITS,
    });

    expect(report.status, `${pair.id}: differential verdict`).toBe("different");
    expect(report.original.fingerprints[0]).not.toBe(
      report.restored.fingerprints[0]
    );
  });
});

describe("clean adversarial: forced negative verdicts fail closed", () => {
  const INPUT = `(function () {
    var unused;
    console.log("cj-clean-adv-forced");
    return 7;
  })();`;

  it('reverts to the input when equivalence is forced to "different"', async () => {
    const result = await restoreProgram(INPUT, {
      ...RESTORE_OPTIONS,
      __forceEquivalence: "different",
    });

    expect(result.audit.status).toBe("reverted");
    expect(result.code).toBe(INPUT);
    expect(result.changed).toBe(false);
    expect(result.audit.rejection).toMatchObject({
      code: "behavior-mismatch",
      check: "equivalence",
    });
    expect(result.audit.equivalence.status).toBe("different");
  });

  it('reverts to the input when equivalence is forced to "unstable"', async () => {
    const result = await restoreProgram(INPUT, {
      ...RESTORE_OPTIONS,
      __forceEquivalence: "unstable",
    });

    expect(result.audit.status).toBe("reverted");
    expect(result.code).toBe(INPUT);
    expect(result.changed).toBe(false);
    expect(result.audit.rejection).toMatchObject({
      code: "behavior-mismatch",
      check: "equivalence",
    });
    expect(result.audit.equivalence.status).toBe("unstable");
  });
});
