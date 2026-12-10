import type { LaneFinding } from "../lanes.js";
import type { TestLane, TestLaneContext } from "./helpers.js";
import { compareBehavior, executionSnapshot } from "./helpers.js";

/** 一条语义中性的蜕变关系。 */
interface Relation {
  id: string;
  transform: (code: string) => string;
}

const RELATIONS: readonly Relation[] = [
  {
    id: "comment-sandwich",
    transform: (code) => `/* vv-metamorphic */\n${code}\n// vv-metamorphic-end`,
  },
  {
    id: "crlf",
    transform: (code) => code.replaceAll(/\r?\n/g, "\r\n"),
  },
  {
    id: "bom",
    transform: (code) => `﻿${code}`,
  },
  {
    id: "trailing-comment",
    transform: (code) => `${code}\n/* vv-tail */`,
  },
];

/**
 * 蜕变测试：对输入做语义中性的变换（注释 / 换行 / BOM），
 * 要求去混淆后的可观察行为不变。
 */
export const metamorphicLane = {
  id: "test/metamorphic",
  label: "蜕变测试",
  category: "test",
  async run(ctx: TestLaneContext) {
    const { maxCases } = ctx.config.test.metamorphic;

    const eligible = ctx.cases.filter(
      (testCase) =>
        testCase.capabilities?.differential !== false &&
        !testCase.options?.sandbox &&
        testCase.options?.sourceType !== "module"
    );

    const selected = eligible.slice(0, maxCases);

    if (selected.length === 0) {
      return {
        status: "fail",
        summary: { cases: 0, relations: RELATIONS.length, checked: 0 },
        findings: [
          {
            severity: "error",
            code: "metamorphic-no-cases",
            message: "没有可用于蜕变测试的语料",
          },
        ],
      };
    }

    const findings: LaneFinding[] = [];
    let checked = 0;
    let mismatched = 0;

    for (const testCase of selected) {
      const base = await ctx.transforms.get(testCase);

      if (!base.ok) {
        mismatched++;
        findings.push({
          severity: "error",
          code: "metamorphic-base-error",
          file: testCase.id,
          message: base.error?.message ?? "transform failed",
        });
        continue;
      }

      for (const relation of RELATIONS) {
        const variant = relation.transform(testCase.code);
        const fresh = await ctx.transforms.fresh(testCase, variant);
        checked++;

        if (!fresh.ok) {
          mismatched++;
          findings.push({
            severity: "error",
            code: "metamorphic-transform-error",
            file: testCase.id,
            message: `${relation.id}: ${fresh.error?.message ?? "transform failed"}`,
          });
          continue;
        }

        const comparison = compareBehavior(
          ctx,
          base.output,
          fresh.output,
          `${testCase.id}-${relation.id}.js`
        );

        if (!comparison.comparable || !comparison.matched) {
          mismatched++;
          findings.push({
            severity: "error",
            code: comparison.comparable
              ? "metamorphic-mismatch"
              : "metamorphic-truncated",
            file: testCase.id,
            message: `${relation.id}: 蜕变关系不成立`,
            evidence: {
              relation: relation.id,
              original: executionSnapshot(comparison.original),
              transformed: executionSnapshot(comparison.transformed),
            },
          });
        }
      }
    }

    return {
      status: mismatched > 0 ? "fail" : "pass",
      summary: {
        cases: selected.length,
        relations: RELATIONS.length,
        checked,
        mismatched,
      },
      findings,
    };
  },
} satisfies TestLane;
