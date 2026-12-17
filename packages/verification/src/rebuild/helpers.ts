import { parse } from "@babel/parser";
import type * as t from "@babel/types";
import { expect } from "vitest";

import { execute } from "../vv/harness/execute.js";

const PARSER_OPTIONS: NonNullable<Parameters<typeof parse>[1]> = {
  sourceType: "unambiguous",
  allowReturnOutsideFunction: true,
};

interface Variant {
  code: string;
  pick: (body: readonly t.Statement[]) => t.Node | null | undefined;
}

function pickExpression(body: readonly t.Statement[]) {
  const statement = body[0];

  return statement?.type === "ExpressionStatement"
    ? statement.expression
    : null;
}

function returnedArgument(expression: t.Expression) {
  if (
    expression.type !== "FunctionExpression" &&
    expression.type !== "ArrowFunctionExpression"
  ) {
    return null;
  }

  const body = expression.body;

  if (body.type !== "BlockStatement") {
    return null;
  }

  const first = body.body[0];

  return first?.type === "ReturnStatement" ? (first.argument ?? null) : null;
}

/** 把源码解析为单个表达式节点；必要时包进 async / generator 上下文。 */
export function parseExpression(source: string) {
  const variants: Variant[] = [
    {
      code: `(${source})`,
      pick: (body) => pickExpression(body),
    },
    {
      code: `(async function () { return (${source}); })`,
      pick: (body) => {
        const expression = pickExpression(body);

        return expression ? returnedArgument(expression) : null;
      },
    },
    {
      code: `(function* () { return (${source}); })`,
      pick: (body) => {
        const expression = pickExpression(body);

        return expression ? returnedArgument(expression) : null;
      },
    },
  ];

  return parseFirst(variants, source);
}

/** 把源码解析为单条语句节点；必要时包进循环 / 函数上下文。 */
export function parseStatement(source: string) {
  const variants: Variant[] = [
    {
      code: source,
      pick: (body) => body[0] ?? null,
    },
    {
      code: `while (true) { ${source} }`,
      pick: (body) => {
        const statement = body[0];

        if (statement?.type !== "WhileStatement") {
          return null;
        }

        const block = statement.body;

        return block.type === "BlockStatement" ? (block.body[0] ?? null) : null;
      },
    },
    {
      code: `function f() { ${source} }`,
      pick: (body) => {
        const statement = body[0];

        if (statement?.type !== "FunctionDeclaration") {
          return null;
        }

        const block = statement.body;

        return block.type === "BlockStatement" ? (block.body[0] ?? null) : null;
      },
    },
  ];

  return parseFirst(variants, source);
}

function parseFirst(variants: Variant[], source: string) {
  let lastError: Error | null = null;

  for (const variant of variants) {
    try {
      const ast = parse(variant.code, PARSER_OPTIONS);
      const picked = variant.pick(ast.program.body);

      if (picked) {
        return picked;
      }
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
    }
  }

  throw lastError ?? new Error(`cannot parse: ${source}`);
}

/** 在隔离 vm 中执行并以行为指纹比较原程序与重建程序。 */
export function expectSameBehavior(input: string, output: string, label = "") {
  const before = execute(input);
  const after = execute(output);
  const detail = `${label}\n--- input ---\n${input}\n--- output ---\n${output}`;
  const beforeState = {
    timedOut: before.timedOut,
    truncated: before.truncated,
  };
  const afterState = {
    timedOut: after.timedOut,
    truncated: after.truncated,
  };

  expect(
    beforeState,
    `${detail}\ninput execution was not a complete observation`
  ).toEqual({ timedOut: false, truncated: false });
  expect(
    afterState,
    `${detail}\noutput execution was not a complete observation`
  ).toEqual({ timedOut: false, truncated: false });
  expect(before.ok, detail).toBe(after.ok);

  if (!before.ok) {
    expect(
      before.error,
      `${detail}\ninput failure has no recorded error`
    ).toBeTruthy();
  }

  if (!after.ok) {
    expect(
      after.error,
      `${detail}\noutput failure has no recorded error`
    ).toBeTruthy();
  }

  expect(after, detail).toEqual(before);

  return { before, after };
}
