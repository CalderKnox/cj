import { parse } from "@babel/parser";
import { expect } from "vitest";

import { execute } from "../vv/harness/execute.js";

const PARSER_OPTIONS = {
  sourceType: "unambiguous",
  allowReturnOutsideFunction: true,
  plugins: ["topLevelAwait"],
};

/** 把源码解析为单个表达式节点；必要时包进 async / generator 上下文。 */
export function parseExpression(source) {
  const variants = [
    {
      code: `(${source})`,
      pick: (body) => body[0].expression,
    },
    {
      code: `(async function () { return (${source}); })`,
      pick: (body) => body[0].expression.body.body[0].argument,
    },
    {
      code: `(function* () { return (${source}); })`,
      pick: (body) => body[0].expression.body.body[0].argument,
    },
  ];

  return parseFirst(variants, source);
}

/** 把源码解析为单条语句节点；必要时包进循环 / 函数上下文。 */
export function parseStatement(source) {
  const variants = [
    {
      code: source,
      pick: (body) => body[0],
    },
    {
      code: `while (true) { ${source} }`,
      pick: (body) => body[0].body.body[0],
    },
    {
      code: `function f() { ${source} }`,
      pick: (body) => body[0].body.body[0],
    },
  ];

  return parseFirst(variants, source);
}

function parseFirst(variants, source) {
  let lastError = null;

  for (const variant of variants) {
    try {
      const ast = parse(variant.code, PARSER_OPTIONS);
      const picked = variant.pick(ast.program.body);

      if (picked) {
        return picked;
      }
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError ?? new Error(`cannot parse: ${source}`);
}

/** 在隔离 vm 中执行并以行为指纹比较原程序与重建程序。 */
export function expectSameBehavior(input, output, label = "") {
  const before = execute(input);
  const after = execute(output);
  expect(
    after,
    `${label}\n--- input ---\n${input}\n--- output ---\n${output}`
  ).toEqual(before);

  return { before, after };
}
