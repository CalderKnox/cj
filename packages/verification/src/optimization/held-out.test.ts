import vm from "node:vm";

import { generate } from "@babel/generator";
import { stringLiteral } from "@babel/types";
import { rebuildBundle } from "cj";
import { describe, expect, it } from "vitest";

import { normalize } from "../fixture-execution.js";

const TRIAL = { transforms: { scalarPropagation: true } };

type CallArg = string | number | boolean | null | undefined;

interface HeldOutCall {
  name: string;
  args: CallArg[];
  expected?: number | boolean;
}

interface HeldOutEntry {
  id: string;
  code: string;
  calls: HeldOutCall[];
}

/**
 * 冻结留出语料：不参与 `packages/verification/src/optimization/corpus.json` 的 A06–A10 判定。
 * 每条程序给出手写的调用预期；参考执行是原程序在隔离 vm 中的真实运行，
 * 候选输出必须逐调用与参考一致（包括抛错类别）。
 */
const HELD_OUT: HeldOutEntry[] = [
  {
    id: "ternary-same",
    code: "function f(p){let x=p?5:5;return x+1}",
    calls: [
      { name: "f", args: [true], expected: 6 },
      { name: "f", args: [false], expected: 6 },
    ],
  },
  {
    id: "ternary-different",
    code: "function f(p){let x=p?5:9;return x+1}",
    calls: [
      { name: "f", args: [true], expected: 6 },
      { name: "f", args: [false], expected: 10 },
    ],
  },
  {
    id: "short-circuit-unknown",
    code: "function f(a){let x=a||7;return x+1}",
    calls: [
      { name: "f", args: [0], expected: 8 },
      { name: "f", args: [1], expected: 2 },
    ],
  },
  {
    id: "same-node-write",
    code: "function f(){let x=1;x=x+1;return x}",
    calls: [{ name: "f", args: [], expected: 2 }],
  },
  {
    id: "try-catch-write",
    code: "function f(p){let x=1;try{if(p)throw 1;x=2}catch(e){}return x}",
    calls: [
      { name: "f", args: [true], expected: 1 },
      { name: "f", args: [false], expected: 2 },
    ],
  },
  {
    id: "aliased-member-write",
    code: "function f(){const o={v:1};const a=o;a.v=2;return o.v+o.v}",
    calls: [{ name: "f", args: [], expected: 4 }],
  },
  {
    id: "closure-write",
    code: "function f(p){let x=1;const g=()=>{x=9};if(p)g();return x+1}",
    calls: [
      { name: "f", args: [true], expected: 10 },
      { name: "f", args: [false], expected: 2 },
    ],
  },
  {
    id: "signed-zero",
    code: "function f(p){let x;if(p){x=0}else{x=-0}return Object.is(x,-0)}",
    calls: [
      { name: "f", args: [true], expected: false },
      { name: "f", args: [false], expected: true },
    ],
  },
  {
    id: "switch-fallthrough",
    code: "function f(p){let x;switch(p){case 1:case 2:x=4;break;default:x=4}return x*2}",
    calls: [
      { name: "f", args: [1], expected: 8 },
      { name: "f", args: [2], expected: 8 },
      { name: "f", args: [3], expected: 8 },
    ],
  },
  {
    id: "top-level-uncalled",
    code: "function g(){let x;if(1){x=6}else{x=6}return x+2} const y=1;",
    calls: [{ name: "g", args: [], expected: 8 }],
  },
  {
    id: "nested-ternary-join",
    code: "function f(p,q){let x=p?q?3:3:3;return x+1}",
    calls: [
      { name: "f", args: [true, true], expected: 4 },
      { name: "f", args: [true, false], expected: 4 },
      { name: "f", args: [false, true], expected: 4 },
    ],
  },
  {
    id: "undefined-argument",
    code: "function f(a){return arguments.length}",
    calls: [{ name: "f", args: [undefined], expected: 1 }],
  },
];

const TDZ = {
  id: "tdz",
  code: "function f(){let x=x+1;return x}",
  throws: "ReferenceError",
};

function serializeArgument(argument: CallArg) {
  if (argument === undefined) {
    return "undefined";
  }

  if (typeof argument === "number") {
    if (Number.isNaN(argument)) {
      return "NaN";
    }

    if (argument === Infinity) {
      return "Infinity";
    }

    if (argument === -Infinity) {
      return "-Infinity";
    }

    return Object.is(argument, -0) ? "-0" : String(argument);
  }

  return typeof argument === "string"
    ? generate(stringLiteral(argument)).code
    : String(argument);
}

function observe(code: string, call: HeldOutCall) {
  const args = call.args.map(serializeArgument).join(",");
  const source = `(() => { ${code}; return (${call.name})(${args}); })()`;

  try {
    return {
      ok: true,
      value: vm.runInNewContext(source, {}, { timeout: 1000 }),
    };
  } catch (error) {
    const name =
      typeof error === "object" &&
      error !== null &&
      "name" in error &&
      typeof error.name === "string"
        ? error.name
        : "Error";

    return {
      ok: false,
      error: name,
    };
  }
}

describe("scalar propagation · held-out adversarial corpus", () => {
  for (const entry of HELD_OUT) {
    it(`keeps ${entry.id} equivalent to the original program`, () => {
      const baseline = rebuildBundle(entry.code);
      const result = rebuildBundle(entry.code, TRIAL);

      expect(baseline.audit.status).toBe("verified");
      expect(result.audit.status).toBe("verified");

      for (const call of entry.calls) {
        const original = observe(entry.code, call);
        const transformed = observe(result.code, call);

        expect(transformed).toEqual(original);
        expect(original).toEqual({ ok: true, value: call.expected });
      }
    });
  }

  it("keeps the TDZ throw class for the original and the candidate", () => {
    const result = rebuildBundle(TDZ.code, TRIAL);

    expect(result.audit.status).toBe("verified");
    expect(normalize(result.code)).toContain("let x = x + 1;");
    expect(observe(TDZ.code, { name: "f", args: [] })).toEqual({
      ok: false,
      error: TDZ.throws,
    });
    expect(observe(result.code, { name: "f", args: [] })).toEqual({
      ok: false,
      error: TDZ.throws,
    });
  });

  it("is deterministic and idempotent across the held-out corpus", () => {
    for (const entry of HELD_OUT) {
      const first = rebuildBundle(entry.code, TRIAL);
      const second = rebuildBundle(entry.code, TRIAL);
      const again = rebuildBundle(first.code, TRIAL);

      expect(second.code).toBe(first.code);
      expect(again.code).toBe(first.code);
      expect(again.audit.status).toBe("verified");
    }
  });
});
