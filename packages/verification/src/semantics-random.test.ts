import vm from "node:vm";

import { deobfuscate } from "cj";
import { describe, expect, it } from "vitest";

/**
 * 确定性的伪随机语义对比测试。
 *
 * 随机生成只包含 var（以及单独一组 let）的程序，把原程序和去混淆后的
 * 程序放进 node:vm 执行，要求返回完全相同的结果。这样可以覆盖大量
 * “声明/赋值/读/分支/循环/嵌套函数”排列，而不仅仅是手写的固定用例。
 */

type Random = () => number;

function mulberry32(seed: number) {
  let state = seed >>> 0;

  return function next() {
    state = (state + 0x6d_2b_79_f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);

    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function pick<T>(random: Random, values: readonly T[]) {
  // SAFETY: mulberry32 returns a value in [0, 1), so the index stays in bounds.
  return values[Math.floor(random() * values.length)] as T;
}

function makeExpression(random: Random, variables: string[]) {
  const kind = pick(random, ["literal", "literal", "read", "binary", "call"]);
  const literal = pick(random, ["0", "1", "2", '"x"', "true", "null"]);
  const variable = pick(random, variables);

  switch (kind) {
    case "read": {
      return variable;
    }

    case "binary": {
      return `${pick(random, variables)} + ${literal}`;
    }

    case "call": {
      return `String(${pick(random, variables)})`;
    }

    default: {
      return literal;
    }
  }
}

function makeAssignmentStatement(
  random: Random,
  variables: string[],
  functionCounter: number
) {
  const variable = pick(random, variables);
  const expression = makeExpression(random, variables);

  const templates: ((v: string, e: string) => string)[] = [
    (v, e) => `${v} = ${e};`,
    (v, e) => `${v} = ${e}, log.push(String(${v}));`,
    (v, e) => `log.push("s"), ${v} = ${e};`,
    (v, e) => `if (${pick(random, ["true", "false"])}) ${v} = ${e};`,
    (v, e) => `if (${pick(random, ["true", "false"])}) { ${v} = ${e}; }`,
    (v, e) => `{ ${v} = ${e}; }`,
    (v, e) =>
      `for (var i${functionCounter} = 0; i${functionCounter} < 2; i${functionCounter}++) { ${v} = ${e}; }`,
    (v, e) =>
      `function f${functionCounter}() { ${v} = ${e}; } f${functionCounter}();`,
    (v, e) => `try { ${v} = ${e}; } catch (error) {}`,
    (v, e) =>
      `switch (${pick(random, ["1", "2"])}) { case 1: ${v} = ${e}; break; default: log.push(String(${v})); }`,
  ];

  return pick(random, templates)(variable, expression);
}

function makeVarDeclaration(random: Random, variables: string[]) {
  const count = random() < 0.35 ? 2 : 1;
  const chosen = [...variables].sort(() => random() - 0.5).slice(0, count);

  const declarators = chosen.map((variable) =>
    random() < 0.5
      ? variable
      : `${variable} = ${makeExpression(random, variables)}`
  );

  return `var ${declarators.join(", ")};`;
}

function makeLetDeclaration(random: Random, variables: string[]) {
  const count = random() < 0.35 ? 2 : 1;
  const chosen = [...variables].sort(() => random() - 0.5).slice(0, count);

  const declarators = chosen.map((variable) =>
    random() < 0.5
      ? variable
      : `${variable} = ${pick(random, ["0", "1", '"x"'])}`
  );

  return `let ${declarators.join(", ")};`;
}

function makeProgram(random: Random, { useLet }: { useLet: boolean }) {
  const variables = ["a", "b", "c"];
  const body = [];

  // 保证每个变量至少声明一次（var 模式还会随机插入重复声明）
  if (useLet) {
    body.push(makeLetDeclaration(random, variables));
  } else {
    for (let i = 0; i < 3; i++) {
      body.push(makeVarDeclaration(random, variables));
    }
  }

  const statementCount = 2 + Math.floor(random() * 6);

  for (let i = 0; i < statementCount; i++) {
    body.push(makeAssignmentStatement(random, variables, i));

    if (!useLet && random() < 0.25) {
      body.push(makeVarDeclaration(random, variables));
    }
  }

  const reads = variables
    .map((variable) => `String(${variable})`)
    .join(' + "," + ');

  return `(function () {
    var log = [];
    ${body.join("\n    ")}
    return log.join("|") + "#" + ${reads};
  })()`;
}

function execute(code: string) {
  try {
    return { ok: true, value: vm.runInNewContext(code) };
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
  } catch (error) {
    // SAFETY: vm.runInNewContext throws Error instances.
    return { ok: false, error: (error as Error).name };
  }
}

describe("randomized semantic equivalence", () => {
  it("preserves var program behavior across generated orderings", () => {
    const random = mulberry32(0x5e_ed);

    for (let iteration = 0; iteration < 120; iteration++) {
      const code = makeProgram(random, { useLet: false });
      const output = deobfuscate(code);
      const original = execute(code);
      const transformed = execute(output);

      expect(
        transformed,
        `iteration ${iteration}\n${code}\n---\n${output}`
      ).toEqual(original);
    }
  }, 60_000);

  it("preserves let program behavior across generated orderings", () => {
    const random = mulberry32(0xc0_ff_ee);

    for (let iteration = 0; iteration < 120; iteration++) {
      const code = makeProgram(random, { useLet: true });
      const output = deobfuscate(code);
      const original = execute(code);
      const transformed = execute(output);

      expect(
        transformed,
        `iteration ${iteration}\n${code}\n---\n${output}`
      ).toEqual(original);
    }
  }, 60_000);
});
