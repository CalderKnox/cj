import * as t from "@babel/types";
import type {
  BinaryExpression,
  Expression,
  ParenthesizedExpression,
} from "@babel/types";

import { sha256, stableStringify } from "../vv/harness/stable.js";
import {
  CORE_SUBSET,
  normalizeExpression,
  numberNode,
  toSource,
} from "./expression-core.js";

/**
 * 成对语料生成器（ground truth）。
 *
 * 每个 case 是 `(original, obfuscated, config)` 三元组：
 * - `original` 是已知的、语义正确的源表达式/程序；
 * - `obfuscated` 由**确定性、语义保持**的变换生成；
 * - `config` 记录 seed、变换序列、变量界与证明层，附 provenance hash。
 *
 * 因为 original 是已知的，重建质量可以用“与 original 的 AST 距离”衡量，
 * 而不是用残留代理指标。外部混淆器（javascript-obfuscator 等）通过
 * `EXTERNAL_OBFUSCATORS` 清单声明固定版本 / 配置 / 语料 hash，适配器可
 * 后续接入；内置生成器保证离线、可复现。
 */
export const EXTERNAL_OBFUSCATORS = Object.freeze([
  {
    id: "javascript-obfuscator",
    pinnedVersion: "4.1.1",
    config: {
      controlFlowFlattening: true,
      deadCodeInjection: true,
      stringArray: true,
      selfDefending: false,
    },
  },
  {
    id: "obfuscator.io",
    pinnedVersion: "2.19.0",
    config: {
      controlFlowFlattening: true,
      stringArray: true,
      rotateStringArray: true,
      selfDefending: false,
    },
  },
  {
    id: "jsjiami",
    pinnedVersion: "v7",
    config: { stringArray: true, selfDefending: true },
  },
  {
    id: "jsconfuser",
    pinnedVersion: "1.0.0",
    config: { stringArray: true, controlFlowFlattening: true },
  },
  {
    id: "sojson",
    pinnedVersion: "v7",
    config: { stringArray: true, selfDefending: true },
  },
  {
    id: "jsfuck",
    pinnedVersion: "0.5.0",
    config: { encoding: "jsfuck" },
  },
  {
    id: "cff-generator",
    pinnedVersion: "builtin-v0",
    config: { dispatch: "while-switch", stateEncoding: "integer" },
  },
]);

/** 证明层。 */
type Tier = "proven" | "tested";

/** 确定性随机源。 */
type Random = () => number;

/** 变体裁决。 */
type Verdict = "accept" | "refuse";

const VARIABLES = Object.freeze(["a", "b", "c"]);

const PROVEN_BINARY = Object.freeze(["+", "-", "*"] as const);
const TESTED_BINARY = Object.freeze([
  "/",
  "%",
  "**",
  "|",
  "&",
  "^",
  "<<",
  ">>",
  ">>>",
] as const);
const COMPARISONS = Object.freeze([
  "===",
  "!==",
  "<",
  ">",
  "<=",
  ">=",
] as const);
const LOGICAL = Object.freeze(["&&", "||"] as const);

const PROVEN_RULES = Object.freeze([
  "add-zero",
  "mul-one",
  "sub-zero",
  "double-negative",
  "sub-negative",
  "opaque-conditional",
  "dead-comparison",
  "constant-encode",
  "associate-add",
]);

const TESTED_RULES = Object.freeze(["scale-divide", "bitwise-mba"]);

/** 用于成员判断的字符串视图（保留字面量数组给 AST 构造器）。 */
const TESTED_BINARY_SET = new Set<string>(TESTED_BINARY);
const COMPARISONS_SET = new Set<string>(COMPARISONS);

/** 生成一组确定性成对语料。 */
export function generateCorpus(
  options: { count?: number; seed?: number; tier?: Tier } = {}
) {
  const count = options.count ?? 20;
  const seed = options.seed ?? 1;
  const tier = options.tier ?? "proven";
  const cases = [];

  for (let index = 0; index < count; index++) {
    cases.push(generateCase({ seed, index, tier }));
  }

  const corpusHash = sha256(
    stableStringify(
      cases.map((entry) => ({
        id: entry.id,
        originalHash: entry.provenance.originalHash,
        obfuscatedHash: entry.provenance.obfuscatedHash,
        configHash: entry.provenance.configHash,
      }))
    )
  );

  return { cases, corpusHash, seed, tier };
}

/** 生成单个表达式 case。 */
export function generateCase({
  seed,
  index,
  tier = "proven",
}: {
  seed: number;
  index: number;
  tier?: Tier;
}) {
  const random = mulberry32(mixSeed(seed, index));
  const env = makeEnvironment(random);
  const originalAst = generateIntExpression(random, VARIABLES, 3, tier);
  const applied: string[] = [];
  let obfuscatedAst = t.cloneNode(originalAst, true);

  const allowed =
    tier === "proven" ? PROVEN_RULES : [...PROVEN_RULES, ...TESTED_RULES];
  const rounds = 1 + Math.floor(random() * 3);

  for (let round = 0; round < rounds; round++) {
    const rule = pick(random, allowed);

    if (rule === "scale-divide" || rule === "bitwise-mba") {
      continue;
    }

    const next = applyRule(random, obfuscatedAst, rule);

    if (next) {
      obfuscatedAst = next;
      applied.push(rule);
    }
  }

  const original = toSource(originalAst);
  const obfuscated = toSource(obfuscatedAst);
  const config = {
    kind: "expression",
    tier: caseTier(originalAst, applied, tier),
    seed,
    index,
    env,
    variables: [...VARIABLES],
    obfuscations: applied,
    subset: CORE_SUBSET.id,
  };

  return {
    id: `expr-${tier}-${seed}-${index}`,
    kind: "expression",
    tier: config.tier,
    env,
    original,
    obfuscated,
    config,
    originalAst,
    obfuscatedAst,
    originalNormalized: normalizeExpression(originalAst),
    provenance: provenanceOf(original, obfuscated, config),
  };
}

/**
 * CFF（控制流平坦化）case：Tier 2，只做差分验证。
 *
 * original 是顺序语句的 IIFE；obfuscated 把同一序列压进
 * `while(true) switch(state)` 状态机。两者完成值相同。
 */
export function generateCffCase({
  seed,
  index,
}: {
  seed: number;
  index: number;
}) {
  const random = mulberry32(mixSeed(seed, index));
  const env = makeEnvironment(random);
  const add = intBetween(random, -20, 20);
  const mul = intBetween(random, -5, 5);
  const threshold = intBetween(random, -10, 10);

  const original = `(function () {
  var a = ${env.a};
  var b = ${env.b};
  a = a + ${add};
  b = b * ${mul};
  if (a < ${threshold}) { a = a + 1; } else { b = b + 1; }
  return a * 1000 + b;
})()`;

  const obfuscated = `(function () {
  var a = ${env.a};
  var b = ${env.b};
  var __state = 0;
  while (true) {
    switch (__state) {
      case 0: a = a + ${add}; __state = 1; continue;
      case 1: b = b * ${mul}; __state = 2; continue;
      case 2:
        if (a < ${threshold}) { a = a + 1; } else { b = b + 1; }
        __state = 3;
        continue;
      case 3: return a * 1000 + b;
    }
  }
})()`;

  const config = {
    kind: "cff",
    tier: "tested",
    seed,
    index,
    env,
    obfuscations: ["control-flow-flattening"],
    subset: "cj-core-stmt-tested-v0",
  };

  return {
    id: `cff-${seed}-${index}`,
    kind: "cff",
    tier: "tested",
    env,
    original,
    obfuscated,
    config,
    provenance: provenanceOf(original, obfuscated, config),
  };
}

/**
 * 生成“带单出口自然循环”的 CFF 样本。
 *
 * 原程序是一个正常 `while` 循环；混淆版把循环拆成
 * `while (true) switch (__state)` 状态机，控制流图里存在回边
 * （1 → 0）。这是 `restoreSwitchDispatchers` 的“单入口自然循环”还原
 * 目标；它与线性 CFF 一起构成程序级规范形的独立真值语料。
 */
export function generateCffLoopCase({
  seed,
  index,
}: {
  seed: number;
  index: number;
}) {
  const random = mulberry32(mixSeed(seed, index));
  const limit = intBetween(random, 1, 9);

  const original = `(function () {
  var i = 0, s = 0;
  while (i < ${limit}) { s = s + i; i = i + 1; }
  return s;
})()`;

  const obfuscated = `(function () {
  var i = 0, s = 0;
  var __state = 0;
  while (true) {
    switch (__state) {
      case 0: if (i < ${limit}) { __state = 1; continue; } else { __state = 2; continue; }
      case 1: s = s + i; i = i + 1; __state = 0; continue;
      case 2: return s;
    }
  }
})()`;

  const config = {
    kind: "cff-loop",
    tier: "tested",
    seed,
    index,
    limit,
    obfuscations: ["control-flow-flattening"],
    subset: "cj-core-stmt-tested-v0",
  };

  return {
    id: `cff-loop-${seed}-${index}`,
    kind: "cff",
    variant: "natural-loop",
    tier: "tested",
    original,
    obfuscated,
    config,
    provenance: provenanceOf(original, obfuscated, config),
  };
}

function provenanceOf<T extends object>(
  original: string,
  obfuscated: string,
  config: T
) {
  const configHash = sha256(stableStringify(config));

  return {
    originalHash: sha256(original),
    obfuscatedHash: sha256(obfuscated),
    configHash,
  };
}

/**
 * 原生函数源码字符 case：Tier 2（仅差分真值，不产生 Z3 证书）。
 *
 * original 直接输出一个由稳定字符组成的词；obfuscated 用
 * `([].fill + [])[i]` 从 `Function.prototype.toString` 的原生源码前缀
 * `"function"` 中逐字符取出同一内容。只使用 V8 / QuickJS 都一致的前 7 个
 * 字符，因此三 oracle（V8 / QuickJS / reference 跳过）语义一致；该类别
 * 的程序级规范形由 `cleanBundle({ sandbox: true, replays: 2 })` 给出。
 */
const NATIVE_SOURCE_WORDS = Object.freeze([
  "co",
  "in",
  "on",
  "no",
  "to",
  "icon",
  "coin",
  "into",
  "tint",
  "con",
]);

/** `"function fill() {...}"` 的前 7 个字符在 V8 与 QuickJS 中一致。 */
const NATIVE_SOURCE_INDICES: Readonly<Record<string, number>> = Object.freeze({
  f: 0,
  u: 1,
  n: 2,
  c: 3,
  t: 4,
  i: 5,
  o: 6,
});

/** 生成 generateNativeSourceCase 的确定性语料。 */
export function generateNativeSourceCase({
  seed,
  index,
}: {
  seed: number;
  index: number;
}) {
  const word = elementAt(NATIVE_SOURCE_WORDS, index);
  const indices = [...word].map((character) => {
    const at = NATIVE_SOURCE_INDICES[character];

    if (at === undefined) {
      throw new Error(`unencodable native-source character: ${character}`);
    }

    return at;
  });
  const reads = indices.map((at) => `([].fill + [])[${at}]`).join(" + ");
  const original = `console.log(${JSON.stringify(word)});`;
  const obfuscated = `console.log(${reads});`;
  const config = {
    kind: "native-source",
    tier: "tested",
    seed,
    index,
    word,
    indices,
    obfuscations: ["native-source-char"],
    subset: "cj-core-stmt-tested-v0",
  };

  return {
    id: `native-source-${seed}-${index}`,
    kind: "native-source",
    tier: "tested",
    original,
    obfuscated,
    config,
    provenance: provenanceOf(original, obfuscated, config),
  };
}

/**
 * 常量别名查表 case：Tier 2（仅差分真值）。
 *
 * original 与 obfuscated 保留同一条 `const U = T` 别名声明，唯一差异是
 * 读取点：`T.<key>` vs `U.<key>`。两者都应折成同一字面量，因此默认
 * `restoreProgram` 的规范形逐字节相同。别名链的安全条件由生产 pass
 * `resolveLiteralTables` 负责。
 */
const ALIAS_TABLE_KEYS = Object.freeze(["a", "b", "c", "d"]);
const ALIAS_TABLE_VALUES = Object.freeze(["alpha", "beta", "gamma", "delta"]);

/** 生成 generateAliasTableCase 的确定性语料。 */
export function generateAliasTableCase({
  seed,
  index,
}: {
  seed: number;
  index: number;
}) {
  const random = mulberry32(mixSeed(seed, index));
  const key = pick(random, ALIAS_TABLE_KEYS);
  const otherKey = pick(
    random,
    ALIAS_TABLE_KEYS.filter((candidate) => candidate !== key)
  );
  const value = pick(random, ALIAS_TABLE_VALUES);
  const table = `{ ${key}: ${JSON.stringify(value)}, ${otherKey}: ${JSON.stringify(`v${index}`)} }`;
  const original = `(function () {
  const T = ${table};
  const U = T;
  console.log(T.${key});
})()`;
  const obfuscated = `(function () {
  const T = ${table};
  const U = T;
  console.log(U.${key});
})()`;
  const config = {
    kind: "alias-table",
    tier: "tested",
    seed,
    index,
    key,
    otherKey,
    value,
    obfuscations: ["alias-table-read"],
    subset: "cj-core-stmt-tested-v0",
  };

  return {
    id: `alias-table-${seed}-${index}`,
    kind: "alias-table",
    tier: "tested",
    original,
    obfuscated,
    config,
    provenance: provenanceOf(original, obfuscated, config),
  };
}

/**
 * 工厂返回字面量表 case：Tier 2（仅差分真值）。
 *
 * 两侧保留同一个纯工厂与 `const T = make()`；original 直接输出已知字面量，
 * obfuscated 读取工厂表。默认 `restoreProgram` 折叠后两侧规范形逐字节
 * 相同。工厂安全条件由生产 pass 的只读表证明负责。
 */
const FACTORY_TABLE_KEYS = Object.freeze(["a", "b", "c", "d"]);
const FACTORY_TABLE_VALUES = Object.freeze(["alpha", "beta", "gamma", "delta"]);

/** 生成 generateFactoryTableCase 的确定性语料。 */
export function generateFactoryTableCase({
  seed,
  index,
}: {
  seed: number;
  index: number;
}) {
  const random = mulberry32(mixSeed(seed, index));
  const key = pick(random, FACTORY_TABLE_KEYS);
  const otherKey = pick(
    random,
    FACTORY_TABLE_KEYS.filter((candidate) => candidate !== key)
  );
  const value = pick(random, FACTORY_TABLE_VALUES);
  const factory = `function make() {
    return { ${key}: ${JSON.stringify(value)}, ${otherKey}: ${JSON.stringify(`v${index}`)} };
  }`;
  const original = `(function () {
  ${factory}
  const T = make();
  console.log(${JSON.stringify(value)});
})()`;
  const obfuscated = `(function () {
  ${factory}
  const T = make();
  console.log(T.${key});
})()`;
  const config = {
    kind: "factory-table",
    tier: "tested",
    seed,
    index,
    key,
    otherKey,
    value,
    obfuscations: ["factory-table-read"],
    subset: "cj-core-stmt-tested-v0",
  };

  return {
    id: `factory-table-${seed}-${index}`,
    kind: "factory-table",
    tier: "tested",
    original,
    obfuscated,
    config,
    provenance: provenanceOf(original, obfuscated, config),
  };
}

/**
 * 嵌套字面量表链 case：Tier 2（仅差分真值）。
 *
 * 两侧保留同一张嵌套表；original 直接输出已知字面量，obfuscated 读取
 * 静态成员链。默认 `restoreProgram` 折叠后两侧规范形逐字节相同。
 */
const NESTED_TABLE_KEYS = Object.freeze(["a", "b", "c"]);
const NESTED_TABLE_SUBKEYS = Object.freeze(["x", "y", "z"]);
const NESTED_TABLE_VALUES = Object.freeze(["alpha", "beta", "gamma", "delta"]);

/** 生成 generateNestedTableCase 的确定性语料。 */
export function generateNestedTableCase({
  seed,
  index,
}: {
  seed: number;
  index: number;
}) {
  const random = mulberry32(mixSeed(seed, index));
  const key = pick(random, NESTED_TABLE_KEYS);
  const subkey = pick(random, NESTED_TABLE_SUBKEYS);
  const value = pick(random, NESTED_TABLE_VALUES);
  const table = `{ ${key}: { ${subkey}: ${JSON.stringify(value)} } }`;
  const original = `(function () {
  const T = ${table};
  console.log(${JSON.stringify(value)});
})()`;
  const obfuscated = `(function () {
  const T = ${table};
  console.log(T.${key}.${subkey});
})()`;
  const config = {
    kind: "nested-table",
    tier: "tested",
    seed,
    index,
    key,
    subkey,
    value,
    obfuscations: ["nested-table-chain"],
    subset: "cj-core-stmt-tested-v0",
  };

  return {
    id: `nested-table-${seed}-${index}`,
    kind: "nested-table",
    tier: "tested",
    original,
    obfuscated,
    config,
    provenance: provenanceOf(original, obfuscated, config),
  };
}

/**
 * 字面量数组 `slice` 投影 case：Tier 2（仅差分真值）。
 *
 * 两侧保留同一张字面量数组；original 直接输出已知元素，obfuscated 读取
 * `T.slice(start, end)[i]`。默认 `restoreProgram` 折叠后两侧规范形逐字节
 * 相同。投影安全条件由生产 pass 负责（原始元素、常量实参、无原型改写）。
 */
const SLICE_TABLE_VALUES = Object.freeze(["alpha", "beta", "gamma", "delta"]);

/** 生成 generateSliceTableCase 的确定性语料。 */
export function generateSliceTableCase({
  seed,
  index,
}: {
  seed: number;
  index: number;
}) {
  const random = mulberry32(mixSeed(seed, index));
  const start = intBetween(random, 0, 2);
  const end = intBetween(random, start + 1, SLICE_TABLE_VALUES.length);
  const key = intBetween(random, 0, end - start - 1);
  const expected = SLICE_TABLE_VALUES.slice(start, end)[key];
  const table = `[${SLICE_TABLE_VALUES.map((value) => JSON.stringify(value)).join(", ")}]`;
  const original = `(function () {
  const T = ${table};
  console.log(${JSON.stringify(expected)});
})()`;
  const obfuscated = `(function () {
  const T = ${table};
  console.log(T.slice(${start}, ${end})[${key}]);
})()`;
  const config = {
    kind: "slice-table",
    tier: "tested",
    seed,
    index,
    start,
    end,
    key,
    value: expected,
    obfuscations: ["slice-projection"],
    subset: "cj-core-stmt-tested-v0",
  };

  return {
    id: `slice-table-${seed}-${index}`,
    kind: "slice-table",
    tier: "tested",
    original,
    obfuscated,
    config,
    provenance: provenanceOf(original, obfuscated, config),
  };
}

/**
 * 只读数组方法投影 case：Tier 2（仅差分真值）。
 *
 * 两侧保留同一张原始常量数组；original 直接输出已知结果，obfuscated 读取
 * `T.join(...)` / `T.at(...)` / `T.indexOf(...)` / `T.lastIndexOf(...)` /
 * `T.includes(...)`。默认 `restoreProgram` 折叠后两侧规范形逐字节相同。
 */
const ARRAY_METHOD_VALUES = Object.freeze(["alpha", "beta", "alpha", "gamma"]);

/** 数组方法投影的计算结果。 */
type ComputedValue = string | number | boolean | undefined;

interface ArrayMethodVariant {
  method: string;
  args: string;
  compute: (values: readonly string[]) => ComputedValue;
}

const ARRAY_METHOD_VARIANTS: readonly ArrayMethodVariant[] = Object.freeze([
  { method: "join", args: '"-"', compute: (values) => values.join("-") },
  { method: "join", args: "", compute: (values) => values.join(",") },
  { method: "at", args: "1", compute: (values) => values[1] },
  {
    method: "indexOf",
    args: '"alpha"',
    compute: (values) => values.indexOf("alpha"),
  },
  {
    method: "lastIndexOf",
    args: '"alpha"',
    compute: (values) => values.lastIndexOf("alpha"),
  },
  {
    method: "includes",
    args: '"missing"',
    compute: (values) => values.includes("missing"),
  },
  {
    method: "includes",
    args: '"beta"',
    compute: (values) => values.includes("beta"),
  },
]);

/** 生成 generateArrayMethodCase 的确定性语料。 */
export function generateArrayMethodCase({
  seed,
  index,
}: {
  seed: number;
  index: number;
}) {
  const variant = elementAt(ARRAY_METHOD_VARIANTS, index);
  const expected = variant.compute([...ARRAY_METHOD_VALUES]);
  const table = `[${ARRAY_METHOD_VALUES.map((value) => JSON.stringify(value)).join(", ")}]`;
  const original = `(function () {
  const T = ${table};
  console.log(${JSON.stringify(expected)});
})()`;
  const obfuscated = `(function () {
  const T = ${table};
  console.log(T.${variant.method}(${variant.args}));
})()`;
  const config = {
    kind: "array-method-table",
    tier: "tested",
    seed,
    index,
    method: variant.method,
    args: variant.args,
    expected,
    obfuscations: ["array-method-projection"],
    subset: "cj-core-stmt-tested-v0",
  };

  return {
    id: `array-method-table-${seed}-${index}`,
    kind: "array-method-table",
    tier: "tested",
    original,
    obfuscated,
    config,
    provenance: provenanceOf(original, obfuscated, config),
  };
}

/**
 * `JSON.stringify` 纯字面量 case：Tier 2（仅差分真值）。
 *
 * original 直接输出 JSON 文本字符串；obfuscated 对同一纯字面量调用
 * `JSON.stringify`。默认 `restoreProgram` 折叠后两侧规范形逐字节相同。
 */
interface JsonLiteralVariant {
  code: string;
  value: unknown;
}

const JSON_LITERAL_VARIANTS: readonly JsonLiteralVariant[] = Object.freeze([
  {
    code: '{a:"alpha",b:1,c:[true,null]}',
    value: { a: "alpha", b: 1, c: [true, null] },
  },
  { code: '[1,"beta",{c:true}]', value: [1, "beta", { c: true }] },
  { code: '{a:{b:{c:"gamma"}}}', value: { a: { b: { c: "gamma" } } } },
  { code: '{1:"one",x:["y"]}', value: { 1: "one", x: ["y"] } },
  { code: 'JSON.parse("{\\"a\\":1}").a', value: 1 },
  { code: 'JSON.parse("[1,2]").length', value: 2 },
  { code: 'JSON.parse("1")', value: 1 },
]);

/** 生成 generateJsonLiteralCase 的确定性语料。 */
export function generateJsonLiteralCase({
  seed,
  index,
}: {
  seed: number;
  index: number;
}) {
  const variant = elementAt(JSON_LITERAL_VARIANTS, index);
  const jsonText = JSON.stringify(variant.value);
  const original = `console.log(${JSON.stringify(jsonText)});`;
  const obfuscated = `console.log(JSON.stringify(${variant.code}));`;
  const config = {
    kind: "json-literal",
    tier: "tested",
    seed,
    index,
    jsonText,
    obfuscations: ["json-stringify"],
    subset: "cj-core-stmt-tested-v0",
  };

  return {
    id: `json-literal-${seed}-${index}`,
    kind: "json-literal",
    tier: "tested",
    original,
    obfuscated,
    config,
    provenance: provenanceOf(original, obfuscated, config),
  };
}

/**
 * 纯数值内建调用 case：Tier 2（仅差分真值）。
 *
 * original 直接输出已知结果；obfuscated 调用确定性 `Math` 方法或
 * `parseInt` / `parseFloat` / `Number` / `isNaN` / `isFinite`。默认
 * `restoreProgram` 折叠后两侧规范形逐字节相同。
 */
interface NumericBuiltinVariant {
  code: string;
  value: number | boolean;
}

const NUMERIC_BUILTIN_VARIANTS: readonly NumericBuiltinVariant[] =
  Object.freeze([
    { code: "Math.max(1,2)", value: 2 },
    { code: "Math.pow(2,10)", value: 1024 },
    { code: "Math.floor(1.9)", value: 1 },
    { code: 'parseInt("10",10)', value: 10 },
    { code: 'Number("5")', value: 5 },
    { code: "isNaN(1)", value: false },
    { code: "isFinite(1)", value: true },
  ]);

/** 生成 generateNumericBuiltinCase 的确定性语料。 */
export function generateNumericBuiltinCase({
  seed,
  index,
}: {
  seed: number;
  index: number;
}) {
  const variant = elementAt(NUMERIC_BUILTIN_VARIANTS, index);
  const original = `console.log(${JSON.stringify(variant.value)});`;
  const obfuscated = `console.log(${variant.code});`;
  const config = {
    kind: "numeric-builtin",
    tier: "tested",
    seed,
    index,
    call: variant.code,
    value: variant.value,
    obfuscations: ["numeric-builtin-call"],
    subset: "cj-core-stmt-tested-v0",
  };

  return {
    id: `numeric-builtin-${seed}-${index}`,
    kind: "numeric-builtin",
    tier: "tested",
    original,
    obfuscated,
    config,
    provenance: provenanceOf(original, obfuscated, config),
  };
}

/**
 * `Object.keys/values/entries` 终点原始值 case：Tier 2（仅差分真值）。
 *
 * original 直接输出已知结果；obfuscated 对内联纯字面量对象做键/值/条目
 * 投影。默认 `restoreProgram` 折叠后两侧规范形逐字节相同。
 */
interface ObjectGlobalVariant {
  code: string;
  value: number | string;
}

const OBJECT_GLOBAL_VARIANTS: readonly ObjectGlobalVariant[] = Object.freeze([
  { code: "Object.keys({a:1,b:2}).length", value: 2 },
  { code: "Object.keys({a:1,b:2})[0]", value: "a" },
  { code: "Object.values({a:1,b:2})[1]", value: 2 },
  { code: "Object.entries({a:1})[0][0]", value: "a" },
  { code: "Object.entries({a:1})[0][1]", value: 1 },
  { code: 'Object.keys({2:"x",1:"y"})[0]', value: "1" },
]);

/** 生成 generateObjectGlobalCase 的确定性语料。 */
export function generateObjectGlobalCase({
  seed,
  index,
}: {
  seed: number;
  index: number;
}) {
  const variant = elementAt(OBJECT_GLOBAL_VARIANTS, index);
  const original = `console.log(${JSON.stringify(variant.value)});`;
  const obfuscated = `console.log(${variant.code});`;
  const config = {
    kind: "object-global",
    tier: "tested",
    seed,
    index,
    call: variant.code,
    value: variant.value,
    obfuscations: ["object-global-projection"],
    subset: "cj-core-stmt-tested-v0",
  };

  return {
    id: `object-global-${seed}-${index}`,
    kind: "object-global",
    tier: "tested",
    original,
    obfuscated,
    config,
    provenance: provenanceOf(original, obfuscated, config),
  };
}

/**
 * `String.prototype.split` 端点投影 case：Tier 2（仅差分真值）。
 *
 * original 直接输出已知结果；obfuscated 对字符串字面量 split 后读取索引 /
 * length。默认 `restoreProgram` 折叠后两侧规范形逐字节相同。
 */
interface SplitStringVariant {
  code: string;
  value: string | number;
}

const SPLIT_STRING_VARIANTS: readonly SplitStringVariant[] = Object.freeze([
  { code: '"a,b,c".split(",")[1]', value: "b" },
  { code: '"a,b,c".split(",").length', value: 3 },
  { code: '"abc".split("")[0]', value: "a" },
  { code: '"a,b".split(",",1)[0]', value: "a" },
  { code: '"abc".split()[0]', value: "abc" },
]);

/** 生成 generateSplitStringCase 的确定性语料。 */
export function generateSplitStringCase({
  seed,
  index,
}: {
  seed: number;
  index: number;
}) {
  const variant = elementAt(SPLIT_STRING_VARIANTS, index);
  const original = `console.log(${JSON.stringify(variant.value)});`;
  const obfuscated = `console.log(${variant.code});`;
  const config = {
    kind: "split-string",
    tier: "tested",
    seed,
    index,
    call: variant.code,
    value: variant.value,
    obfuscations: ["split-projection"],
    subset: "cj-core-stmt-tested-v0",
  };

  return {
    id: `split-string-${seed}-${index}`,
    kind: "split-string",
    tier: "tested",
    original,
    obfuscated,
    config,
    provenance: provenanceOf(original, obfuscated, config),
  };
}

/**
 * 内联数组 `flat` / `concat` 端点投影 case：Tier 2（仅差分真值）。
 *
 * original 直接输出已知结果；obfuscated 对内联数组字面量做 flat / concat
 * 后读取索引 / length。默认 `restoreProgram` 折叠后两侧规范形逐字节相同。
 */
interface ArrayProjectionVariant {
  code: string;
  value: number;
}

const ARRAY_PROJECTION_VARIANTS: readonly ArrayProjectionVariant[] =
  Object.freeze([
    { code: "[1,[2,[3]]].flat()[1]", value: 2 },
    { code: "[1,[2,[3]]].flat().length", value: 3 },
    { code: "[1,[2,[3]]].flat(2)[2]", value: 3 },
    { code: "[1].concat([2,3],4)[2]", value: 3 },
    { code: "[1].concat([2,3]).length", value: 3 },
  ]);

/** 生成 generateArrayProjectionCase 的确定性语料。 */
export function generateArrayProjectionCase({
  seed,
  index,
}: {
  seed: number;
  index: number;
}) {
  const variant = elementAt(ARRAY_PROJECTION_VARIANTS, index);
  const original = `console.log(${JSON.stringify(variant.value)});`;
  const obfuscated = `console.log(${variant.code});`;
  const config = {
    kind: "array-projection",
    tier: "tested",
    seed,
    index,
    call: variant.code,
    value: variant.value,
    obfuscations: ["array-projection"],
    subset: "cj-core-stmt-tested-v0",
  };

  return {
    id: `array-projection-${seed}-${index}`,
    kind: "array-projection",
    tier: "tested",
    original,
    obfuscated,
    config,
    provenance: provenanceOf(original, obfuscated, config),
  };
}

/**
 * 逗号表达式提升 case：Tier 2（仅差分真值）。
 *
 * original 是已拆分的语句形态；obfuscated 把前一元素放回 `if` 测试 /
 * 变量初始化器的逗号表达式里。两侧 `restoreProgram` 在闭环境验证后必须
 * 收敛到同一规范形。`throw` 位置在封闭运行时里两侧都会 revert，未纳入。
 */
interface SequenceSplitVariant {
  original: string;
  obfuscated: string;
}

const SEQUENCE_SPLIT_VARIANTS: readonly SequenceSplitVariant[] = Object.freeze([
  {
    original: "function f(a) { console.log(a); if (a) console.log(2); } f(1);",
    obfuscated:
      "function f(a) { if ((console.log(a), a)) console.log(2); } f(1);",
  },
  {
    original:
      "function f() { console.log(1); var x = 2; return x; } console.log(f());",
    obfuscated:
      "function f() { var x = (console.log(1), 2); return x; } console.log(f());",
  },
  {
    original:
      "function f(o) { o.x = 1; if (o.x) o.y = 2; } var o = {}; f(o); console.log(o.y);",
    obfuscated:
      "function f(o) { if ((o.x = 1, o.x)) o.y = 2; } var o = {}; f(o); console.log(o.y);",
  },
  {
    original:
      "function f() { var i; console.log(1); for (i = 0; i < 2; i++) console.log(i); } f();",
    obfuscated:
      "function f() { var i; for ((console.log(1), i = 0); i < 2; i++) console.log(i); } f();",
  },
]);

/** 生成 generateSequenceSplitCase 的确定性语料。 */
export function generateSequenceSplitCase({
  seed,
  index,
}: {
  seed: number;
  index: number;
}) {
  const variant = elementAt(SEQUENCE_SPLIT_VARIANTS, index);
  const config = {
    kind: "sequence-split",
    tier: "tested",
    seed,
    index,
    obfuscations: ["sequence-split"],
    subset: "cj-core-stmt-tested-v0",
  };

  return {
    id: `sequence-split-${seed}-${index}`,
    kind: "sequence-split",
    tier: "tested",
    original: variant.original,
    obfuscated: variant.obfuscated,
    config,
    provenance: provenanceOf(variant.original, variant.obfuscated, config),
  };
}

/* -------------------------------------------------------------------------- *
 * Phase 2 (P2-C): indirect call / indirect jump corpus
 *
 * Each case is still an `(original, obfuscated, config)` pair. `verdict`
 * records what the future resolver is expected to do: `accept` cases must
 * remain semantically equivalent to `original`; `refuse` cases are also
 * semantically equivalent but contain a shape the resolver must reject
 * (mutable table, accessor, Proxy, identity escape, dynamic scope, ...).
 *
 * The expected `reason` / `check` / `code` values mirror
 * `docs/indirect-jump-call-plan.md` §4.2 / §4.3 and §5.2. They are metadata
 * only: P2-C does not implement or assert a resolver.
 * -------------------------------------------------------------------------- */

const INDIRECT_SUBSET = "cj-core-stmt-tested-v0";

/** 目标函数体超过 `MAX_EXPRESSION_NODES = 100` 时用于拒绝。 */
const INDIRECT_BUDGET_ARRAY_LENGTH = 120;

/** 跳转表超过 `MAX_TABLE_ENTRIES = 4096` 时用于拒绝。 */
const INDIRECT_BUDGET_TABLE_LENGTH = 4097;

const INDIRECT_BUDGET_TABLE = Object.freeze(
  ["1", "2", "3"]
    .concat(Array.from({ length: INDIRECT_BUDGET_TABLE_LENGTH - 3 }, () => "0"))
    .join(", ")
);

const INDIRECT_BUDGET_ARRAY = Object.freeze(
  Array.from({ length: INDIRECT_BUDGET_ARRAY_LENGTH }, (_, index) =>
    String(index + 1)
  ).join(", ")
);

const INDIRECT_JUMP_PREFIX = "const log = [];\n";
const INDIRECT_JUMP_SUFFIX =
  '\nconsole.log(run());\nconsole.log(log.join(","));';

const INDIRECT_JUMP_LINEAR_ORIGINAL = `${INDIRECT_JUMP_PREFIX}function run() {
  log.push("a");
  log.push("b");
  return "done";
}${INDIRECT_JUMP_SUFFIX}`;

const INDIRECT_JUMP_DIAMOND_ORIGINAL = `${INDIRECT_JUMP_PREFIX}function run(x) {
  if (x) {
    log.push("a");
  } else {
    log.push("b");
  }
  return "done";
}
console.log(run(true));
console.log(run(false));
console.log(log.join(","));`;

function jumpProgram(body: string) {
  return `${INDIRECT_JUMP_PREFIX}function run() {\n${body}\n}${INDIRECT_JUMP_SUFFIX}`;
}

/**
 * 与 `jumpProgram` 相同，但给 `run` 加一个**运行时未知**的参数。
 *
 * 用于“表 / 状态被条件写入”的 refuse 语料：`if (0)` 会被 `deadBranches`
 * 静态折叠，使间接跳转在后续轮次被误接受；参数值在 pass 内不可证明，
 * 因此写入保持为真实的动态写入。
 */
function jumpProgramWithFlag(body: string) {
  return `${INDIRECT_JUMP_PREFIX}function run(flag) {\n${body}\n}\nconsole.log(run(false));\nconsole.log(log.join(","));`;
}

function indirectNumber(random: Random) {
  return intBetween(random, 1, 9);
}

/** 间接语料的细节字段。 */
interface IndirectDetails {
  addend?: number;
  offset?: number;
  bodyNodes?: number;
  variant?: string;
  entry?: number;
  branches?: number;
  tableEntries?: number;
}

/** 间接语料变体的构建结果。 */
interface IndirectBuildResult {
  original: string;
  obfuscated: string;
  details: IndirectDetails;
}

/** 间接语料变体。 */
interface IndirectVariant {
  readonly name: string;
  readonly verdict: Verdict;
  readonly reason: string | null;
  readonly check: string;
  readonly code: string | null;
  readonly build: (random: Random) => IndirectBuildResult;
}

/**
 * 间接调用语料：形状与 `generateCffCase` 一致。
 *
 * Accept 形态覆盖对象池（静态键 / 数字键）、数组表、工厂表、别名表与
 * call-through；Refuse 形态覆盖 A2 §3.1 的 C2/C4/C5/C6/C7/C8/C9/C11/C12/C13。
 */
export const INDIRECT_CALL_VARIANTS: readonly IndirectVariant[] = Object.freeze(
  [
    {
      name: "object-pool-static-key",
      verdict: "accept",
      reason: null,
      check: "read-only-table",
      code: null,
      build(random) {
        const addend = indirectNumber(random);

        return {
          original: `const T = { a: x => x + ${addend} };
const k = "a";
console.log(T.a(3));`,
          obfuscated: `const T = { a: x => x + ${addend} };
const k = "a";
console.log(T[k](3));`,
          details: { addend },
        };
      },
    },
    {
      name: "object-pool-numeric-key",
      verdict: "accept",
      reason: null,
      check: "read-only-table",
      code: "constant-key",
      build(random) {
        const addend = indirectNumber(random);

        return {
          original: `const T = { 0: x => x + ${addend} };
const i = 0;
console.log(T[0](3));`,
          obfuscated: `const T = { 0: x => x + ${addend} };
const i = 0;
console.log(T[i](3));`,
          details: { addend },
        };
      },
    },
    {
      name: "array-table-index",
      verdict: "accept",
      reason: null,
      check: "read-only-table",
      code: null,
      build(random) {
        const addend = indirectNumber(random);

        return {
          original: `const T = [x => x + ${addend}];
const i = 0;
console.log(T[0](3));`,
          obfuscated: `const T = [x => x + ${addend}];
const i = 0;
console.log(T[i](3));`,
          details: { addend },
        };
      },
    },
    {
      name: "factory-table",
      verdict: "accept",
      reason: null,
      check: "read-only-table",
      code: "factory-table",
      build(random) {
        const addend = indirectNumber(random);

        return {
          original: `function make() {
  return { a: x => x + ${addend} };
}
const T = make();
const k = "a";
console.log(T.a(3));`,
          obfuscated: `function make() {
  return { a: x => x + ${addend} };
}
const T = make();
const k = "a";
console.log(T[k](3));`,
          details: { addend },
        };
      },
    },
    {
      name: "alias-table",
      verdict: "accept",
      reason: null,
      check: "read-only-table",
      code: null,
      build(random) {
        const addend = indirectNumber(random);

        return {
          original: `const T = { a: x => x + ${addend} };
const U = T;
const k = "a";
console.log(U.a(3));`,
          obfuscated: `const T = { a: x => x + ${addend} };
const U = T;
const k = "a";
console.log(U[k](3));`,
          details: { addend },
        };
      },
    },
    {
      name: "pure-offset-call-through",
      verdict: "accept",
      reason: null,
      check: "callee-resolved",
      code: null,
      build(random) {
        const offset = indirectNumber(random) + 96;

        return {
          original: `function add(a, b) {
  return b + a;
}
function w(a, b) {
  return add(b, a);
}
const k = w;
console.log(w(3, ${offset}));`,
          obfuscated: `function add(a, b) {
  return b + a;
}
function w(a, b) {
  return add(b, a);
}
const k = w;
console.log(k(3, ${offset}));`,
          details: { offset },
        };
      },
    },
    {
      name: "refuse-mutable-table",
      verdict: "refuse",
      reason: "mutable-binding",
      check: "immutable-binding",
      code: "table-reassigned",
      build(random) {
        const addend = indirectNumber(random);

        return {
          original: `const T = { a: x => x + ${addend} };
console.log(T.a(3));`,
          obfuscated: `let T = { a: x => x + ${addend} };
if (0) { T = { a: x => x + ${addend + 1} }; }
const k = "a";
console.log(T[k](3));`,
          details: { addend },
        };
      },
    },
    {
      name: "refuse-multiple-key-defs",
      verdict: "refuse",
      reason: "multiple-reaching-definitions",
      check: "unique-reaching-definition",
      code: "non-static-key",
      build(random) {
        const addend = indirectNumber(random);

        return {
          original: `const T = { a: x => x + ${addend}, b: x => x + ${addend + 1} };
console.log(T.a(3));`,
          obfuscated: `const T = { a: x => x + ${addend}, b: x => x + ${addend + 1} };
function run(flag) {
  let k = "a";
  if (flag) { k = "b"; }
  console.log(T[k](3));
}
run(false);`,
          details: { addend },
        };
      },
    },
    {
      name: "refuse-getter",
      verdict: "refuse",
      reason: "getter-or-proxy",
      check: "no-accessor-or-proxy",
      code: "accessor",
      build(random) {
        const addend = indirectNumber(random);

        return {
          original: `const T = { a: x => x + ${addend} };
console.log(T.a(3));`,
          obfuscated: `const T = { get a() { return x => x + ${addend}; } };
const k = "a";
console.log(T[k](3));`,
          details: { addend },
        };
      },
    },
    {
      name: "refuse-proxy",
      verdict: "refuse",
      reason: "getter-or-proxy",
      check: "no-accessor-or-proxy",
      code: "proxy",
      build(random) {
        const addend = indirectNumber(random);

        return {
          original: `const T = { a: x => x + ${addend} };
console.log(T.a(3));`,
          obfuscated: `const T = new Proxy({ a: x => x + ${addend} }, {});
const k = "a";
console.log(T[k](3));`,
          details: { addend },
        };
      },
    },
    {
      name: "refuse-call-apply-bind",
      verdict: "refuse",
      reason: "call-apply-bind",
      check: "call-only-references",
      code: "call",
      build(random) {
        const addend = indirectNumber(random);

        return {
          original: `const T = { a: x => x + ${addend} };
console.log(T.a(3));`,
          obfuscated: `const T = { a: x => x + ${addend} };
console.log(T.a.call(null, 3));`,
          details: { addend },
        };
      },
    },
    {
      name: "refuse-this-sensitive",
      verdict: "refuse",
      reason: "this-sensitive",
      check: "this-insensitive",
      code: "this",
      build(random) {
        const addend = indirectNumber(random);

        return {
          original: `const T = { y: ${addend}, a: function (x) { return this.y + x; } };
console.log(T.a(3));`,
          obfuscated: `const T = { y: ${addend}, a: function (x) { return this.y + x; } };
console.log(T["a"](3));`,
          details: { addend },
        };
      },
    },
    {
      name: "refuse-identity-escape",
      verdict: "refuse",
      reason: "identity-escape",
      check: "no-identity-escape",
      code: "argument-as-value",
      build(random) {
        const addend = indirectNumber(random);

        return {
          original: `const T = { a: x => x + ${addend} };
console.log(T.a(3));`,
          obfuscated: `const T = { a: x => x + ${addend} };
const seen = T.a;
console.log(T.a(3));`,
          details: { addend },
        };
      },
    },
    {
      name: "refuse-identity-name",
      verdict: "refuse",
      reason: "identity-escape",
      check: "no-identity-escape",
      code: "name",
      build(random) {
        const addend = indirectNumber(random);

        return {
          original: `const T = { a: function named(x) { return x + ${addend}; } };
console.log(T.a.name);
console.log(T.a(3));`,
          obfuscated: `const T = { a: function named(x) { return x + ${addend}; } };
console.log(T["a"].name);
console.log(T["a"](3));`,
          details: { addend },
        };
      },
    },
    {
      name: "refuse-arity",
      verdict: "refuse",
      reason: "unsupported-shape",
      check: "argument-purity",
      code: "arity-mismatch",
      build(random) {
        const addend = indirectNumber(random);

        return {
          original: `const T = { a: x => x + ${addend} };
console.log(T.a(3));`,
          obfuscated: `const T = { a: x => x + ${addend} };
console.log(T["a"](3, 99));`,
          details: { addend },
        };
      },
    },
    {
      name: "refuse-spread",
      verdict: "refuse",
      reason: "unsupported-shape",
      check: "argument-purity",
      code: "spread",
      build(random) {
        const addend = indirectNumber(random);

        return {
          original: `const T = { a: x => x + ${addend} };
console.log(T.a(3));`,
          obfuscated: `const T = { a: x => x + ${addend} };
const xs = [3];
console.log(T["a"](...xs));`,
          details: { addend },
        };
      },
    },
    {
      name: "refuse-uninitialized",
      verdict: "refuse",
      reason: "uninitialized",
      check: "initialization-order",
      code: "tdz",
      build(random) {
        const addend = indirectNumber(random);

        return {
          original: `const T = { a: x => x + ${addend} };
var x;
console.log(T.a(x));`,
          obfuscated: `const T = { a: x => x + ${addend} };
console.log(T["a"](x));
var x = 1;`,
          details: { addend },
        };
      },
    },
    {
      name: "refuse-budget",
      verdict: "refuse",
      reason: "budget",
      check: "within-budget",
      code: "budget-exhausted",
      build(random) {
        const addend = indirectNumber(random);

        return {
          original: `const T = { a: x => [${INDIRECT_BUDGET_ARRAY}].length + x + ${addend} };
console.log(T.a(3));`,
          obfuscated: `const T = { a: x => [${INDIRECT_BUDGET_ARRAY}].length + x + ${addend} };
const k = "a";
console.log(T[k](3));`,
          details: {
            addend,
            bodyNodes: INDIRECT_BUDGET_ARRAY_LENGTH,
          },
        };
      },
    },
    {
      name: "refuse-dynamic-scope",
      verdict: "refuse",
      reason: "dynamic-scope",
      check: "dynamic-scope-clean",
      code: "with-statement",
      build(random) {
        const addend = indirectNumber(random);

        return {
          original: `const T = { a: x => x + ${addend} };
console.log(T.a(3));`,
          obfuscated: `var o = {};
with (o) {
  const T = { a: x => x + ${addend} };
  const k = "a";
  console.log(T[k](3));
}`,
          details: { addend },
        };
      },
    },
  ]
);

/**
 * 间接跳转语料：selector-table / transition-table 两种归一化形态。
 *
 * Accept 形态对应 A2 §4.3 的线性、入口投影与菱形；Refuse 形态覆盖
 * J2/J4/J5/J6/J7/J8/J9/J11/J12/J13 的代表性输入。
 */
export const INDIRECT_JUMP_VARIANTS: readonly IndirectVariant[] = Object.freeze(
  [
    {
      name: "selector-table-linear",
      verdict: "accept",
      reason: null,
      check: "unique-table-and-state",
      code: null,
      build() {
        return {
          original: INDIRECT_JUMP_LINEAR_ORIGINAL,
          obfuscated: jumpProgram(`  const J = [1, 2, 3];
  var s = 0;
  while (true) {
    switch (J[s]) {
      case 1: log.push("a"); s = 1; continue;
      case 2: log.push("b"); s = 2; continue;
      case 3: return "done";
    }
  }`),
          details: { variant: "selector-table" },
        };
      },
    },
    {
      name: "transition-table-linear",
      verdict: "accept",
      reason: null,
      check: "unique-table-and-state",
      code: null,
      build() {
        return {
          original: INDIRECT_JUMP_LINEAR_ORIGINAL,
          obfuscated: jumpProgram(`  const J = [1, 2, 3];
  var s = 0;
  while (true) {
    switch (s) {
      case 0: log.push("a"); s = J[s]; continue;
      case 1: log.push("b"); s = J[s]; continue;
      case 2: return "done";
    }
  }`),
          details: { variant: "transition-table" },
        };
      },
    },
    {
      name: "entry-through-table",
      verdict: "accept",
      reason: null,
      check: "unique-table-and-state",
      code: "entry-projected",
      build() {
        return {
          original: `${INDIRECT_JUMP_PREFIX}function run() {
  log.push("a");
  return "done";
}${INDIRECT_JUMP_SUFFIX}`,
          obfuscated: jumpProgram(`  const J = [2, 3];
  var s = 0;
  while (true) {
    switch (J[s]) {
      case 2: log.push("a"); s = 1; continue;
      case 3: return "done";
    }
  }`),
          details: { variant: "selector-table", entry: 2 },
        };
      },
    },
    {
      name: "diamond-through-table",
      verdict: "accept",
      reason: null,
      check: "unique-table-and-state",
      code: null,
      build() {
        return {
          original: INDIRECT_JUMP_DIAMOND_ORIGINAL,
          obfuscated: `${INDIRECT_JUMP_PREFIX}function run(x) {
  const J = [1, 2, 3, 4];
  var s = 0;
  while (true) {
    switch (J[s]) {
      case 1: if (x) { s = 1; } else { s = 2; } continue;
      case 2: log.push("a"); s = 3; continue;
      case 3: log.push("b"); s = 3; continue;
      case 4: return "done";
    }
  }
}
console.log(run(true));
console.log(run(false));
console.log(log.join(","));`,
          details: { variant: "selector-table", branches: 2 },
        };
      },
    },
    {
      name: "refuse-mutable-table",
      verdict: "refuse",
      reason: "mutable-binding",
      check: "immutable-binding",
      code: "table-reassigned",
      build() {
        return {
          original: INDIRECT_JUMP_LINEAR_ORIGINAL,
          obfuscated: jumpProgramWithFlag(`  let J = [1, 2, 3];
  if (flag) { J = [9, 9, 9]; }
  var s = 0;
  while (true) {
    switch (J[s]) {
      case 1: log.push("a"); s = 1; continue;
      case 2: log.push("b"); s = 2; continue;
      case 3: return "done";
    }
  }`),
          details: {},
        };
      },
    },
    {
      name: "refuse-table-mutated",
      verdict: "refuse",
      reason: "dynamic-write",
      check: "no-dynamic-write",
      code: "table-mutated",
      build() {
        return {
          original: INDIRECT_JUMP_LINEAR_ORIGINAL,
          obfuscated: jumpProgram(`  const J = [1, 2, 3];
  J.push(4);
  var s = 0;
  while (true) {
    switch (J[s]) {
      case 1: log.push("a"); s = 1; continue;
      case 2: log.push("b"); s = 2; continue;
      case 3: return "done";
    }
  }`),
          details: {},
        };
      },
    },
    {
      name: "refuse-table-escaped",
      verdict: "refuse",
      reason: "identity-escape",
      check: "no-identity-escape",
      code: "table-escaped",
      build() {
        return {
          original: INDIRECT_JUMP_LINEAR_ORIGINAL,
          obfuscated: jumpProgram(`  const J = [1, 2, 3];
  function consume(value) { return value.length; }
  consume(J);
  var s = 0;
  while (true) {
    switch (J[s]) {
      case 1: log.push("a"); s = 1; continue;
      case 2: log.push("b"); s = 2; continue;
      case 3: return "done";
    }
  }`),
          details: {},
        };
      },
    },
    {
      name: "refuse-multiple-state-defs",
      verdict: "refuse",
      reason: "multiple-reaching-definitions",
      check: "unique-reaching-definition",
      code: "state-multiple-definitions",
      build() {
        return {
          original: INDIRECT_JUMP_LINEAR_ORIGINAL,
          obfuscated: jumpProgramWithFlag(`  const J = [1, 2, 3];
  var s = 0;
  if (flag) { s = 1; }
  while (true) {
    switch (J[s]) {
      case 1: log.push("a"); s = 1; continue;
      case 2: log.push("b"); s = 2; continue;
      case 3: return "done";
    }
  }`),
          details: {},
        };
      },
    },
    {
      name: "refuse-getter",
      verdict: "refuse",
      reason: "getter-or-proxy",
      check: "no-accessor-or-proxy",
      code: "accessor",
      build() {
        return {
          original: INDIRECT_JUMP_LINEAR_ORIGINAL,
          obfuscated: jumpProgram(`  const J = {
    get 0() { return 1; },
    get 1() { return 2; },
    get 2() { return 3; }
  };
  var s = 0;
  while (true) {
    switch (J[s]) {
      case 1: log.push("a"); s = 1; continue;
      case 2: log.push("b"); s = 2; continue;
      case 3: return "done";
    }
  }`),
          details: {},
        };
      },
    },
    {
      name: "refuse-proxy",
      verdict: "refuse",
      reason: "getter-or-proxy",
      check: "no-accessor-or-proxy",
      code: "proxy",
      build() {
        return {
          original: INDIRECT_JUMP_LINEAR_ORIGINAL,
          obfuscated: jumpProgram(`  const J = new Proxy([1, 2, 3], {});
  var s = 0;
  while (true) {
    switch (J[s]) {
      case 1: log.push("a"); s = 1; continue;
      case 2: log.push("b"); s = 2; continue;
      case 3: return "done";
    }
  }`),
          details: {},
        };
      },
    },
    {
      name: "refuse-dynamic-index",
      verdict: "refuse",
      reason: "side-effectful-key",
      check: "static-selector",
      code: "call-index",
      build() {
        return {
          original: INDIRECT_JUMP_LINEAR_ORIGINAL,
          obfuscated: jumpProgram(`  const J = [1, 2, 3];
  var s = 0;
  function pick() { return s; }
  while (true) {
    switch (J[pick()]) {
      case 1: log.push("a"); s = 1; continue;
      case 2: log.push("b"); s = 2; continue;
      case 3: return "done";
    }
  }`),
          details: {},
        };
      },
    },
    {
      name: "refuse-non-primitive-value",
      verdict: "refuse",
      reason: "unsupported-shape",
      check: "supported-shape",
      code: "non-primitive-table-value",
      build() {
        return {
          original: INDIRECT_JUMP_LINEAR_ORIGINAL,
          obfuscated: jumpProgram(`  const J = [1, 2, 3, { x: 4 }];
  var s = 0;
  while (true) {
    switch (J[s]) {
      case 1: log.push("a"); s = 1; continue;
      case 2: log.push("b"); s = 2; continue;
      case 3: return "done";
    }
  }`),
          details: {},
        };
      },
    },
    {
      name: "refuse-uninitialized-entry",
      verdict: "refuse",
      reason: "uninitialized",
      check: "entry-provable",
      code: "entry-not-provable",
      build() {
        return {
          original: INDIRECT_JUMP_LINEAR_ORIGINAL,
          obfuscated: jumpProgram(`  const J = [1, 2, 3];
  var s;
  if (1) { s = 0; }
  while (true) {
    switch (J[s]) {
      case 1: log.push("a"); s = 1; continue;
      case 2: log.push("b"); s = 2; continue;
      case 3: return "done";
    }
  }`),
          details: {},
        };
      },
    },
    {
      name: "refuse-budget",
      verdict: "refuse",
      reason: "budget",
      check: "within-budget",
      code: "budget-exhausted",
      build() {
        return {
          original: INDIRECT_JUMP_LINEAR_ORIGINAL,
          obfuscated: jumpProgram(`  const J = [${INDIRECT_BUDGET_TABLE}];
  var s = 0;
  while (true) {
    switch (J[s]) {
      case 1: log.push("a"); s = 1; continue;
      case 2: log.push("b"); s = 2; continue;
      case 3: return "done";
    }
  }`),
          details: { tableEntries: INDIRECT_BUDGET_TABLE_LENGTH },
        };
      },
    },
    {
      name: "refuse-dynamic-scope",
      verdict: "refuse",
      reason: "dynamic-scope",
      check: "dynamic-scope-clean",
      code: "with-statement",
      build() {
        return {
          original: INDIRECT_JUMP_LINEAR_ORIGINAL,
          obfuscated: jumpProgram(`  const J = [1, 2, 3];
  var s = 0;
  var o = {};
  with (o) {
    while (true) {
      switch (J[s]) {
        case 1: log.push("a"); s = 1; continue;
        case 2: log.push("b"); s = 2; continue;
        case 3: return "done";
      }
    }
  }`),
          details: {},
        };
      },
    },
    {
      name: "refuse-fallthrough",
      verdict: "refuse",
      reason: "unsupported-shape",
      check: "supported-graph",
      code: "fallthrough",
      build() {
        return {
          original: INDIRECT_JUMP_LINEAR_ORIGINAL,
          obfuscated: jumpProgram(`  const J = [1, 2, 3];
  var s = 0;
  while (true) {
    switch (J[s]) {
      case 1: log.push("a"); s = 1;
      case 2: log.push("b"); s = 2; continue;
      case 3: return "done";
    }
  }`),
          details: {},
        };
      },
    },
  ]
);

function buildIndirectCase({
  kind,
  idPrefix,
  variants,
  resolver,
  seed,
  index,
}: {
  kind: string;
  idPrefix: string;
  variants: readonly IndirectVariant[];
  resolver: string;
  seed: number;
  index: number;
}) {
  const variant = elementAt(variants, index);
  const random = mulberry32(mixSeed(seed, index));
  const built = variant.build(random);
  const config = {
    ...built.details,
    kind,
    tier: "tested",
    seed,
    index,
    variant: variant.name,
    verdict: variant.verdict,
    expected: {
      reason: variant.reason,
      check: variant.check,
      code: variant.code,
    },
    resolver,
    obfuscations: [variant.name],
    subset: INDIRECT_SUBSET,
  };

  return {
    id: `${idPrefix}-${variant.name}-${seed}-${index}`,
    kind,
    variant: variant.name,
    tier: "tested",
    verdict: variant.verdict,
    env: {},
    original: built.original,
    obfuscated: built.obfuscated,
    config,
    provenance: provenanceOf(built.original, built.obfuscated, config),
  };
}

/** 生成一个间接调用语料 case。 */
export function generateIndirectCallCase({
  seed,
  index,
}: {
  seed: number;
  index: number;
}) {
  return buildIndirectCase({
    kind: "indirect-call",
    idPrefix: "indirect-call",
    variants: INDIRECT_CALL_VARIANTS,
    resolver: "resolveIndirectCallee",
    seed,
    index,
  });
}

/** 生成一个间接跳转语料 case。 */
export function generateIndirectJumpCase({
  seed,
  index,
}: {
  seed: number;
  index: number;
}) {
  return buildIndirectCase({
    kind: "indirect-jump",
    idPrefix: "indirect-jump",
    variants: INDIRECT_JUMP_VARIANTS,
    resolver: "resolveIndirectJump",
    seed,
    index,
  });
}

function caseTier(
  originalAst: Expression,
  applied: readonly string[],
  requested: Tier
) {
  if (requested === "tested") {
    return "tested";
  }

  const usesTested =
    containsTestedOperator(originalAst) ||
    applied.some((rule) => TESTED_RULES.includes(rule));

  return usesTested ? "tested" : "proven";
}

const containsTestedOperator: (
  node: Expression | null | undefined
) => boolean = (node) => {
  if (!node || typeof node !== "object") {
    return false;
  }

  if (
    node.type === "BinaryExpression" &&
    TESTED_BINARY_SET.has(node.operator)
  ) {
    return true;
  }

  if (
    node.type === "UnaryExpression" &&
    (node.operator === "~" || node.operator === "typeof")
  ) {
    return true;
  }

  if (node.type === "LogicalExpression" && node.operator === "??") {
    return true;
  }

  return childrenOf(node).some((child) => containsTestedOperator(child));
};

function childrenOf(node: Expression) {
  switch (node.type) {
    case "UnaryExpression": {
      return [node.argument];
    }

    case "BinaryExpression": {
      return [binaryLeft(node), node.right];
    }

    case "LogicalExpression": {
      return [node.left, node.right];
    }

    case "ConditionalExpression": {
      return [node.test, node.consequent, node.alternate];
    }

    case "SequenceExpression": {
      return node.expressions;
    }

    default: {
      return [];
    }
  }
}

function makeEnvironment(random: Random) {
  return {
    a: intBetween(random, -50, 50),
    b: intBetween(random, -50, 50),
    c: intBetween(random, -50, 50),
  };
}

const generateIntExpression: (
  random: Random,
  variables: readonly string[],
  depth: number,
  tier: Tier
) => Expression = (random, variables, depth, tier) => {
  if (depth <= 0 || random() < 0.28) {
    return terminal(random, variables, tier);
  }

  const kind = pick(random, [
    "binary",
    "binary",
    "binary",
    "unary",
    "conditional",
    "logical",
    "sequence",
  ]);

  if (kind === "unary") {
    const operator = random() < 0.5 ? "-" : "+";

    return t.unaryExpression(
      operator,
      generateIntExpression(random, variables, depth - 1, tier)
    );
  }

  if (kind === "conditional") {
    return t.conditionalExpression(
      generateBooleanExpression(random, variables, depth - 1, tier),
      generateIntExpression(random, variables, depth - 1, tier),
      generateIntExpression(random, variables, depth - 1, tier)
    );
  }

  if (kind === "logical") {
    return t.logicalExpression(
      pick(random, LOGICAL),
      generateIntExpression(random, variables, depth - 1, tier),
      generateIntExpression(random, variables, depth - 1, tier)
    );
  }

  if (kind === "sequence") {
    return t.sequenceExpression([
      generateIntExpression(random, variables, depth - 1, tier),
      generateIntExpression(random, variables, depth - 1, tier),
    ]);
  }

  const operators =
    tier === "proven" ? PROVEN_BINARY : [...PROVEN_BINARY, ...TESTED_BINARY];

  return t.binaryExpression(
    pick(random, operators),
    generateIntExpression(random, variables, depth - 1, tier),
    generateIntExpression(random, variables, depth - 1, tier)
  );
};

const generateBooleanExpression: (
  random: Random,
  variables: readonly string[],
  depth: number,
  tier: Tier
) => Expression = (random, variables, depth, tier) => {
  if (depth <= 0 || random() < 0.3) {
    return t.binaryExpression(
      pick(random, COMPARISONS),
      generateIntExpression(random, variables, depth, tier),
      generateIntExpression(random, variables, depth, tier)
    );
  }

  const kind = pick(random, ["comparison", "comparison", "not", "logical"]);

  if (kind === "not") {
    return t.unaryExpression(
      "!",
      generateBooleanExpression(random, variables, depth - 1, tier)
    );
  }

  if (kind === "logical") {
    return t.logicalExpression(
      pick(random, LOGICAL),
      generateBooleanExpression(random, variables, depth - 1, tier),
      generateBooleanExpression(random, variables, depth - 1, tier)
    );
  }

  return t.binaryExpression(
    pick(random, COMPARISONS),
    generateIntExpression(random, variables, depth - 1, tier),
    generateIntExpression(random, variables, depth - 1, tier)
  );
};

function terminal(random: Random, variables: readonly string[], tier: Tier) {
  if (random() < 0.45) {
    return t.identifier(pick(random, variables));
  }

  const magnitude =
    tier === "proven" ? 10 ** (1 + Math.floor(random() * 4)) : 1000;

  return numberNode(intBetween(random, -magnitude, magnitude));
}

function applyRule(random: Random, root: Expression, rule: string) {
  switch (rule) {
    case "add-zero": {
      return replaceRandom(root, random, (node) =>
        isIntExpression(node)
          ? withSide(random)
            ? t.binaryExpression("+", node, t.numericLiteral(0))
            : t.binaryExpression("+", t.numericLiteral(0), node)
          : null
      );
    }

    case "mul-one": {
      return replaceRandom(root, random, (node) =>
        isIntExpression(node)
          ? t.binaryExpression("*", node, t.numericLiteral(1))
          : null
      );
    }

    case "sub-zero": {
      return replaceRandom(root, random, (node) =>
        isIntExpression(node)
          ? t.binaryExpression("-", node, t.numericLiteral(0))
          : null
      );
    }

    case "double-negative": {
      return replaceRandom(root, random, (node) =>
        isIntExpression(node)
          ? t.unaryExpression("-", t.unaryExpression("-", node))
          : null
      );
    }

    case "sub-negative": {
      return replaceRandom(root, random, (node) => {
        if (
          node.type !== "BinaryExpression" ||
          node.operator !== "+" ||
          !isIntExpression(binaryLeft(node)) ||
          !isIntExpression(node.right)
        ) {
          return null;
        }

        return t.binaryExpression(
          "-",
          binaryLeft(node),
          t.unaryExpression("-", node.right)
        );
      });
    }

    case "opaque-conditional": {
      return replaceRandom(root, random, (node) =>
        isIntExpression(node)
          ? withSide(random)
            ? t.conditionalExpression(
                t.numericLiteral(1),
                node,
                numberNode(intBetween(random, -5, 5))
              )
            : t.conditionalExpression(
                t.numericLiteral(0),
                numberNode(intBetween(random, -5, 5)),
                node
              )
          : null
      );
    }

    case "dead-comparison": {
      return replaceRandom(root, random, (node) =>
        isIntExpression(node)
          ? t.conditionalExpression(
              t.binaryExpression(
                "===",
                t.numericLiteral(0),
                t.numericLiteral(0)
              ),
              node,
              numberNode(intBetween(random, -5, 5))
            )
          : null
      );
    }

    case "constant-encode": {
      return replaceRandom(root, random, (node) => {
        if (node.type !== "NumericLiteral") {
          return null;
        }

        const offset = intBetween(random, 1, 9);

        return t.binaryExpression(
          "-",
          t.binaryExpression("+", node, numberNode(offset)),
          numberNode(offset)
        );
      });
    }

    case "associate-add": {
      return replaceRandom(root, random, (node) => {
        if (
          node.type !== "BinaryExpression" ||
          node.operator !== "+" ||
          binaryLeft(node).type !== "BinaryExpression"
        ) {
          return null;
        }

        const left = binaryLeft(node);

        if (left.type !== "BinaryExpression" || left.operator !== "+") {
          return null;
        }

        return t.binaryExpression(
          "+",
          binaryLeft(left),
          t.binaryExpression("+", left.right, node.right)
        );
      });
    }

    default: {
      return null;
    }
  }
}

function withSide(random: Random) {
  return random() < 0.5;
}

const isIntExpression: (node: Expression | null | undefined) => boolean = (
  node
) => {
  if (!node) {
    return false;
  }

  switch (node.type) {
    case "NumericLiteral":
    case "Identifier": {
      return true;
    }

    case "UnaryExpression": {
      return node.operator !== "!" && node.operator !== "typeof";
    }

    case "BinaryExpression": {
      return !COMPARISONS_SET.has(node.operator);
    }

    case "LogicalExpression": {
      return true;
    }

    case "ConditionalExpression": {
      return (
        isIntExpression(node.consequent) && isIntExpression(node.alternate)
      );
    }

    case "SequenceExpression": {
      return node.expressions.every((expression) =>
        isIntExpression(expression)
      );
    }

    case "ParenthesizedExpression": {
      return isIntExpression(parenthesizedExpression(node));
    }

    default: {
      return false;
    }
  }
};

interface ReplacementCandidate {
  node: Expression;
  parent: Expression | null;
  key: string | null;
  index: number | null;
}

function replaceRandom(
  root: Expression,
  random: Random,
  build: (node: Expression) => Expression | null
) {
  const candidates: ReplacementCandidate[] = [];

  walkNodes(root, (node, parent, key, index) => {
    if (build(node)) {
      candidates.push({ node, parent, key, index });
    }
  });

  if (candidates.length === 0) {
    return null;
  }

  const target = pick(random, candidates);
  const replacement = build(target.node);

  if (!replacement) {
    return null;
  }

  if (target.parent == null || target.key == null) {
    return replacement;
  }

  const slot = Reflect.get(target.parent, target.key);

  if (target.index != null && Array.isArray(slot)) {
    Reflect.set(slot, target.index, replacement);
  } else {
    Reflect.set(target.parent, target.key, replacement);
  }

  return root;
}

const walkNodes: (
  node: Expression | null | undefined,
  visitor: (
    node: Expression,
    parent: Expression | null,
    key: string | null,
    index: number | null
  ) => void,
  parent?: Expression | null,
  key?: string | null,
  index?: number | null
) => void = (node, visitor, parent = null, key = null, index = null) => {
  if (!node || typeof node !== "object") {
    return;
  }

  visitor(node, parent, key, index);

  for (const entry of childEntries(node)) {
    walkNodes(entry.node, visitor, node, entry.key, entry.index ?? null);
  }
};

/** 子边：属性键与可选数组索引。 */
interface ChildEntry {
  key: string;
  node: Expression;
  index?: number;
}

/** 枚举表达式节点的子边（键名 + 可选数组索引）。 */
export const childEntries: (node: Expression) => ChildEntry[] = (node) => {
  switch (node.type) {
    case "UnaryExpression": {
      return [{ key: "argument", node: node.argument }];
    }

    case "BinaryExpression": {
      return [
        { key: "left", node: binaryLeft(node) },
        { key: "right", node: node.right },
      ];
    }

    case "LogicalExpression": {
      return [
        { key: "left", node: node.left },
        { key: "right", node: node.right },
      ];
    }

    case "ConditionalExpression": {
      return [
        { key: "test", node: node.test },
        { key: "consequent", node: node.consequent },
        { key: "alternate", node: node.alternate },
      ];
    }

    case "SequenceExpression": {
      return node.expressions.map((expression, index) => ({
        key: "expressions",
        index,
        node: expression,
      }));
    }

    case "ParenthesizedExpression": {
      return [{ key: "expression", node: parenthesizedExpression(node) }];
    }

    default: {
      return [];
    }
  }
};

/**
 * 取括号表达式的内部节点。
 *
 * Babel 的 `ParenthesizedExpression.expression` 类型允许 `PrivateName`，但
 * `parseExpression()` 产出的表达式树不会包含私有名。
 */
const parenthesizedExpression: (node: ParenthesizedExpression) => Expression = (
  node
) => {
  // SAFETY: parseExpression() never produces a PrivateName in this position,
  // so the runtime node is always an Expression.
  return node.expression as Expression;
};

const binaryLeft: (node: BinaryExpression) => Expression = (node) => {
  // SAFETY: a PrivateName left operand is only possible for the `in` operator,
  // which CJ-Core rejects and parseExpression() with no plugins cannot produce.
  return node.left as Expression;
};

function pick<T>(random: Random, values: readonly T[]) {
  return elementAt(values, Math.floor(random() * values.length));
}

function elementAt<T>(values: readonly T[], index: number) {
  const value = values[index % values.length];

  if (value === undefined) {
    throw new Error("empty value list");
  }

  return value;
}

function intBetween(random: Random, min: number, max: number) {
  return min + Math.floor(random() * (max - min + 1));
}

function mixSeed(seed: number, index: number) {
  return (seed + Math.imul(index + 1, 0x9e_37_79_b9)) >>> 0;
}

function mulberry32(seed: number) {
  let state = seed >>> 0;

  return function next() {
    state = (state + 0x6d_2b_79_f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);

    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}
