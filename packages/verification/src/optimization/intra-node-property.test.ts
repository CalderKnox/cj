import vm from "node:vm";

import { rebuildBundle } from "cj";
import { describe, expect, it } from "vitest";

const TRIAL = { transforms: { scalarPropagation: true } };
const VALUES = [
  "0",
  "1",
  "7",
  "-0",
  "NaN",
  "undefined",
  "null",
  '"a"',
  "true",
  "false",
];

type ObservedPrimitive =
  | string
  | number
  | boolean
  | bigint
  | symbol
  | null
  | undefined;

type Observed =
  | ObservedPrimitive
  | Date
  | RegExp
  | readonly Observed[]
  | { readonly [key: string]: Observed };

interface GeneratedProgram {
  code: string;
  args: Observed[][];
}

interface Mismatch {
  code: string;
  args: Observed[];
  original: string;
  transformed: string;
}

// 固定种子的线性同余生成器：同一输入每次得到同一程序序列。
function createRandom(seed: number) {
  let state = seed;

  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;

    return state / 2_147_483_648;
  };
}

function pick<T>(random: () => number, values: readonly T[]) {
  const value = values.at(Math.floor(random() * values.length));

  if (value === undefined) {
    throw new RangeError("cannot pick from an empty list");
  }

  return value;
}

/** 标签编码：区分 NaN / -0 / undefined / 对象，避免 JSON 丢失信息。 */
function encode(value: Observed) {
  if (typeof value === "number") {
    if (Number.isNaN(value)) {
      return "NaN";
    }
    return Object.is(value, -0) ? "-0" : String(value);
  }

  if (value === undefined) {
    return "undefined";
  }

  if (value !== null && typeof value === "object") {
    return "object";
  }

  return `${typeof value}:${String(value)}`;
}

function observe(code: string, args: readonly Observed[]) {
  try {
    const value = vm.runInNewContext(
      `(() => { ${code}; return f(${args.map((arg) => JSON.stringify(arg)).join(",")}); })()`,
      {},
      { timeout: 1000 }
    );

    return `ok:${encode(value)}`;
  } catch (error) {
    return `error:${error instanceof Error ? error.name : "Error"}`;
  }
}

const INTRA_NODE_EXPRESSIONS: ((w1: string, w2: string) => string)[] = [
  (w1, w2) => `(p ? x=${w1} : x=${w2}) + x`,
  (w1) => `(p || (x=${w1})) + x`,
  (w1) => `(p && (x=${w1})) + x`,
  (w1, w2) => `(x=${w1}) + (x=${w2}) + x`,
  (w1) => `((x=${w1}), x) + x`,
  (w1) => `(x += ${w1}) + x`,
  () => `(x++) + x`,
  () => `(++x) + x`,
  (w1) => `x + (x=${w1})`,
  (w1, w2) => `(x=${w1}) + x + (x=${w2})`,
];

const CLOSURE_PROGRAMS: ((w: string) => string)[] = [
  (w) =>
    `function f(q){let x=1;const o={get v(){x=${w};return 0}};return o.v+x}`,
  (w) => `function f(q){let x=1;const o={set v(n){x=${w}}};o.v=0;return x}`,
  (w) => `function f(q){let x=1;(()=>{x=${w}})();return x}`,
  (w) => `function f(q){let x=1;(function(){x=${w}})();return x}`,
  (w) => `function f(x){x=1;arguments[0]=${w};return x}`,
  (w) => `function f(x){let y=1;arguments[1]=${w};return y}`,
  (w) => `function f(q){let x=1;const g=()=>x;x=${w};return g()+x}`,
];

function intraNodePrograms(random: () => number, count: number) {
  const programs: GeneratedProgram[] = [];

  for (let index = 0; index < count; index++) {
    const init = pick(random, VALUES);
    const w1 = pick(random, VALUES);
    const w2 = pick(random, VALUES);
    const expression = pick(random, INTRA_NODE_EXPRESSIONS);

    programs.push({
      code: `function f(p){let x=${init};return ${expression(w1, w2)}}`,
      args: [[true], [false], [0], [1]],
    });
  }

  return programs;
}

function closurePrograms(random: () => number, count: number) {
  const programs: GeneratedProgram[] = [];

  for (let index = 0; index < count; index++) {
    const write = pick(random, VALUES);
    const template = pick(random, CLOSURE_PROGRAMS);

    programs.push({
      code: template(write),
      args: [
        [5, 7],
        [0, 1],
        [true, false],
      ],
    });
  }

  return programs;
}

describe("scalar propagation · deterministic property review", () => {
  it("keeps intra-node writes behaviourally equivalent", () => {
    const random = createRandom(0x5eed_1234);
    const programs = intraNodePrograms(random, 40);
    const mismatches: Mismatch[] = [];

    for (const program of programs) {
      const result = rebuildBundle(program.code, TRIAL);

      expect(result.audit.status).toBe("verified");

      for (const args of program.args) {
        const original = observe(program.code, args);
        const transformed = observe(result.code, args);

        if (original !== transformed) {
          mismatches.push({ code: program.code, args, original, transformed });
        }
      }
    }

    expect(mismatches).toEqual([]);
  });

  it("keeps closure and arguments writes behaviourally equivalent", () => {
    const random = createRandom(0xc105_5eed);
    const programs = closurePrograms(random, 35);
    const mismatches: Mismatch[] = [];

    for (const program of programs) {
      const result = rebuildBundle(program.code, TRIAL);

      expect(result.audit.status).toBe("verified");

      for (const args of program.args) {
        const original = observe(program.code, args);
        const transformed = observe(result.code, args);

        if (original !== transformed) {
          mismatches.push({ code: program.code, args, original, transformed });
        }
      }
    }

    expect(mismatches).toEqual([]);
  });
});
