import { truncate } from "../harness/stable.js";
import { parseCode } from "../harness/static-analysis.js";
import type { LaneFinding } from "../lanes.js";
import type { TestLane, TestLaneContext } from "./helpers.js";
import { compareBehavior, executionSnapshot } from "./helpers.js";

const CASES = [
  { id: "empty", code: "" },
  { id: "whitespace", code: "  \n\t\n" },
  { id: "comments-only", code: "// only a comment\n/* and a block */" },
  { id: "directive", code: '"use strict"; var a = 1;' },
  { id: "crlf", code: "var a = 1;\r\nvar b = 2;" },
  { id: "bom", code: "﻿var a = 1;" },
  { id: "unicode-nul", code: 'var s = "😀\\u0000";' },
  { id: "large-string", code: `var s = "${"a".repeat(20_000)}";` },
  { id: "regex", code: "var r = /a\\/b/g;" },
  { id: "shebang", code: "#!/usr/bin/env node\nvar a = 1;", execute: false },
  { id: "top-level-return", code: "return 1;", execute: false },
  { id: "optional-chain", code: "var a = null ?? 1; var b = ({}).x?.y;" },
  { id: "class-fields", code: "class A { x = 1; } new A();" },
  { id: "bigint", code: "var a = 1n + 2n;" },
  { id: "deep-parens", code: `var x = ${"(".repeat(60)}1${")".repeat(60)};` },
  { id: "numeric-separators", code: "var a = 1_000 + 0x10;" },
  { id: "template", code: "var s = `a${1}b`;" },
  { id: "try-catch", code: "try { throw new Error('x'); } catch (error) {}" },
];

/** 边界测试：空输入、注释、BOM、CRLF、深层嵌套、Unicode、编译边界等。 */
export const boundaryLane = {
  id: "test/boundary",
  label: "边界测试",
  category: "test",
  async run(ctx: TestLaneContext) {
    const findings: LaneFinding[] = [];
    let executed = 0;
    let mismatched = 0;
    let transformErrors = 0;
    let parseErrors = 0;
    let idempotencyErrors = 0;

    for (const boundary of CASES) {
      const testCase = {
        id: `boundary/${boundary.id}`,
        code: boundary.code,
        options: {},
      };

      const fresh = await ctx.transforms.fresh(testCase, boundary.code);

      if (!fresh.ok) {
        transformErrors++;
        findings.push({
          severity: "error",
          code: "boundary-transform-error",
          file: boundary.id,
          message: fresh.error?.message ?? "transform failed",
        });
        continue;
      }

      const parsed = parseCode(fresh.output, { sourceType: "script" });

      if (!parsed.ok) {
        parseErrors++;
        findings.push({
          severity: "error",
          code: "boundary-parse-error",
          file: boundary.id,
          message: parsed.error.message,
          evidence: { output: truncate(fresh.output, 2000) },
        });
        continue;
      }

      const second = await ctx.transforms.fresh(testCase, fresh.output);

      if (!second.ok || second.output !== fresh.output) {
        idempotencyErrors++;
        findings.push({
          severity: "error",
          code: "boundary-idempotency-error",
          file: boundary.id,
          message: second.ok
            ? "输出不幂等"
            : (second.error?.message ?? "transform failed"),
        });
      }

      if (boundary.execute === false) {
        continue;
      }

      const comparison = compareBehavior(
        ctx,
        boundary.code,
        fresh.output,
        `${boundary.id}.js`
      );

      executed++;

      if (!comparison.comparable || !comparison.matched) {
        mismatched++;
        findings.push({
          severity: "error",
          code: comparison.comparable
            ? "boundary-mismatch"
            : "boundary-truncated",
          file: boundary.id,
          message: "边界输入的去混淆行为不一致",
          evidence: {
            original: executionSnapshot(comparison.original),
            transformed: executionSnapshot(comparison.transformed),
          },
        });
      }
    }

    const failed =
      findings.length > 0 ||
      transformErrors > 0 ||
      parseErrors > 0 ||
      idempotencyErrors > 0 ||
      mismatched > 0;

    return {
      status: failed ? "fail" : "pass",
      summary: {
        cases: CASES.length,
        executed,
        transformErrors,
        parseErrors,
        idempotencyErrors,
        mismatched,
      },
      findings,
    };
  },
} satisfies TestLane;
