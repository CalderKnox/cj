import vm from "node:vm";

import { cleanBundle, rebuildBundle, restoreProgram } from "cj";
import { describe, expect, it } from "vitest";

const TRIAL = { transforms: { scalarPropagation: true } };

type CallArg = string | number | boolean | bigint | null | undefined;

interface CounterexampleCall {
  args: CallArg[];
  expected: number;
}

interface Counterexample {
  id: string;
  code: string;
  refusal: string;
  calls: CounterexampleCall[];
}

/**
 * 已知反例：读取点与写入位于同一个 CFG 节点，或被嵌套函数捕获。
 * 节点入口的 reaching definitions / before 状态看不到节点内先执行的赋值，
 * 抽象解释也不会建模 getter / IIFE 的闭包写入；两者都不能证明读取点是常量。
 */
const COUNTEREXAMPLES: Counterexample[] = [
  {
    id: "ternary-assignment",
    code: "function f(p){let x=1;return (p ? x=9 : x=8)+x}",
    refusal: "scalar-same-node-write",
    calls: [
      { args: [true], expected: 18 },
      { args: [false], expected: 16 },
    ],
  },
  {
    id: "short-circuit-or",
    code: "function f(p){let x=1;return (p || (x=9)) + x}",
    refusal: "scalar-same-node-write",
    calls: [
      { args: [true], expected: 2 },
      { args: [false], expected: 18 },
    ],
  },
  {
    id: "short-circuit-and",
    code: "function f(p){let x=1;return (p && (x=9)) + x}",
    refusal: "scalar-same-node-write",
    calls: [
      { args: [true], expected: 18 },
      { args: [false], expected: 1 },
    ],
  },
  {
    id: "getter-closure-write",
    code: "function f(){let x=1;const o={get v(){x=9;return 0}};return o.v+x}",
    refusal: "scalar-closure-write",
    calls: [{ args: [], expected: 9 }],
  },
  {
    id: "iife-closure-write",
    code: "function f(){let x=1;(()=>{x=9})();return x}",
    refusal: "scalar-closure-write",
    calls: [{ args: [], expected: 9 }],
  },
  {
    id: "arguments-alias",
    code: "function f(x){x=1;arguments[0]=9;return x}",
    refusal: "scalar-arguments-alias",
    calls: [{ args: [5], expected: 9 }],
  },
];

function observe(code: string, args: readonly CallArg[]) {
  return vm.runInNewContext(
    `(() => { ${code}; return f(...__args); })()`,
    { __args: args },
    { timeout: 1000 }
  );
}

function fuzzCampaign(entry: Counterexample) {
  return {
    cases: entry.calls.map((call, index) => ({
      id: `case-${index}`,
      targetName: "f",
      args: call.args,
    })),
  };
}

function refusalCodes(audit: ReturnType<typeof rebuildBundle>["audit"]) {
  return (audit.refusals ?? []).map((entry) => entry.code);
}

function expectBehavior(code: string, entry: Counterexample) {
  for (const call of entry.calls) {
    expect(observe(code, call.args)).toBe(call.expected);
  }
}

describe("known counterexamples · static rebuild entry", () => {
  for (const entry of COUNTEREXAMPLES) {
    it(`does not fold the ${entry.id} read`, () => {
      const result = rebuildBundle(entry.code, TRIAL);

      expect(result.audit.status).toBe("verified");
      expect(result.audit.transforms.scalarReplacement).toBe(0);
      expect(refusalCodes(result.audit)).toContain(entry.refusal);

      expectBehavior(entry.code, entry);
      expectBehavior(result.code, entry);
    });
  }
});

describe("known counterexamples · restore and clean", () => {
  for (const entry of COUNTEREXAMPLES) {
    it(`keeps ${entry.id} equivalent through restore without fuzz`, async () => {
      const result = await restoreProgram(entry.code, TRIAL);

      expect(result.audit.status).toBe("verified");

      expectBehavior(entry.code, entry);
      expectBehavior(result.code, entry);
    });

    it(`keeps ${entry.id} equivalent through restore with fuzz`, async () => {
      const result = await restoreProgram(entry.code, {
        ...TRIAL,
        fuzz: fuzzCampaign(entry),
      });

      expect(result.audit.status).toBe("verified");

      const fuzz = "fuzz" in result.audit ? result.audit.fuzz : undefined;

      if (!fuzz || !("differential" in fuzz)) {
        throw new Error("expected fuzz differential evidence");
      }

      expect(fuzz.differential.counterexamples).toHaveLength(0);

      expectBehavior(entry.code, entry);
      expectBehavior(result.code, entry);
    });

    it(`keeps ${entry.id} equivalent through clean with fuzz`, async () => {
      const result = await cleanBundle(entry.code, {
        ...TRIAL,
        fuzz: fuzzCampaign(entry),
      });

      expect(result.audit.status).toBe("verified");

      const fuzz = "fuzz" in result.audit ? result.audit.fuzz : undefined;

      if (!fuzz || !("differential" in fuzz)) {
        throw new Error("expected fuzz differential evidence");
      }

      expect(fuzz.differential.counterexamples).toHaveLength(0);

      expectBehavior(entry.code, entry);
      expectBehavior(result.code, entry);
    });
  }
});
