import vm from "node:vm";

import { generate } from "@babel/generator";
import { stringLiteral } from "@babel/types";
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

type EncodeObserved = (value: Observed, seen?: Set<object>) => string;

/** 标签编码：区分 NaN / -0 / undefined / 对象，避免 JSON 丢失信息。 */
const encode: EncodeObserved = (value, seen = new Set()) => {
  if (typeof value === "number") {
    if (Number.isNaN(value)) {
      return "number:NaN";
    }

    if (value === Infinity) {
      return "number:Infinity";
    }

    if (value === -Infinity) {
      return "number:-Infinity";
    }

    return Object.is(value, -0) ? "number:-0" : `number:${String(value)}`;
  }

  if (value === undefined) {
    return "undefined";
  }

  if (value === null) {
    return "null";
  }

  if (typeof value !== "object") {
    return `${typeof value}:${String(value)}`;
  }

  if (seen.has(value)) {
    return "cyclic";
  }

  const tag = Object.prototype.toString.call(value);

  if (tag === "[object Date]") {
    // SAFETY: Object.prototype.toString reported a Date tag for this object.
    const date = value as Date;
    const time = date.getTime();

    return Number.isNaN(time) ? "date:Invalid" : `date:${date.toISOString()}`;
  }

  if (tag === "[object RegExp]") {
    // SAFETY: Object.prototype.toString reported a RegExp tag for this object.
    const pattern = value as RegExp;

    return `regexp:${pattern.source}/${pattern.flags}`;
  }

  seen.add(value);

  try {
    if (Array.isArray(value)) {
      return `array:[${value.map((item) => encode(item, seen)).join(",")}]`;
    }

    // SAFETY: arrays, dates and regexps were excluded; remaining objects map keys to observed values.
    const record = value as { readonly [key: string]: Observed };
    const keys = Object.keys(record).sort((left, right) =>
      left < right ? -1 : left > right ? 1 : 0
    );
    const fields = keys.map(
      (key) => `${JSON.stringify(key)}:${encode(record[key], seen)}`
    );

    return `object:{${fields.join(",")}}`;
  } finally {
    seen.delete(value);
  }
};

type SerializeObservedArgument = (value: Observed) => string;

const serializeArgument: SerializeObservedArgument = (value) => {
  if (value === undefined) {
    return "undefined";
  }

  if (value === null) {
    return "null";
  }

  if (typeof value === "number") {
    if (Number.isNaN(value)) {
      return "NaN";
    }

    if (value === Infinity) {
      return "Infinity";
    }

    if (value === -Infinity) {
      return "-Infinity";
    }

    return Object.is(value, -0) ? "-0" : String(value);
  }

  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }

  if (typeof value === "string") {
    return generate(stringLiteral(value)).code;
  }

  if (typeof value === "bigint") {
    return `${String(value)}n`;
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => serializeArgument(item)).join(",")}]`;
  }

  if (value instanceof Date) {
    return `new Date(${serializeArgument(value.getTime())})`;
  }

  if (value instanceof RegExp) {
    return value.toString();
  }

  // SAFETY: remaining observed objects map string keys to observed values.
  const record = value as { readonly [key: string]: Observed };
  const keys = Object.keys(record).sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0
  );

  return `({${keys
    .map(
      (key) =>
        `[${generate(stringLiteral(key)).code}]:${serializeArgument(record[key])}`
    )
    .join(",")}})`;
};

function observe(code: string, args: readonly Observed[]) {
  try {
    const value = vm.runInNewContext(
      `(() => { ${code}; return f(${args.map(serializeArgument).join(",")}); })()`,
      {},
      { timeout: 1000 }
    );

    // SAFETY: vm.runInNewContext returns a value produced by the observed program.
    return `ok:${encode(value as Observed)}`;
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
  it("distinguishes object observations and serializes undefined arguments", () => {
    expect(observe("function f(){return {a:1,b:[1,2]}}", [])).toBe(
      observe("function f(){return {b:[1,2],a:1}}", [])
    );
    expect(observe("function f(){return {a:1}}", [])).not.toBe(
      observe("function f(){return {a:2}}", [])
    );
    expect(observe("function f(){return [1,2]}", [])).not.toBe(
      observe("function f(){return {0:1,1:2}}", [])
    );
    expect(observe("function f(a){return arguments.length}", [undefined])).toBe(
      "ok:number:1"
    );
  });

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
