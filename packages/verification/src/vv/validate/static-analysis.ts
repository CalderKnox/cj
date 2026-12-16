import type { ParserPlugin } from "@babel/parser";
import traverse from "@babel/traverse";
import type { Node } from "@babel/types";
import type { DeobfuscateOptions } from "@cj/restore/deobfuscate.js";

import { truncate } from "../harness/stable.js";
import type { createAnalyzer } from "../harness/static-analysis.js";
import type { LaneFinding } from "../lanes.js";
import type { StageContext } from "../stages/helpers.js";

/**
 * 程序分析驱动的静态验证：输出不得引入新的自由变量，也不得新增顶层绑定。
 * 允许输出减少自由引用（例如 atob 被折叠掉），但新增即视为可疑。
 */
export const staticAnalysisLane = {
  id: "validate/static-analysis",
  label: "静态分析验证",
  category: "validate",
  async run(ctx: StageContext) {
    const findings: LaneFinding[] = [];
    let checked = 0;
    let newFreeReferences = 0;
    let newTopLevelBindings = 0;
    let transformErrors = 0;
    let parseErrors = 0;

    for (const testCase of ctx.cases) {
      const outcome = await ctx.transforms.get(testCase);

      if (!outcome.ok) {
        transformErrors += 1;
        findings.push({
          severity: "error",
          code: "static-analysis-transform-error",
          file: testCase.id,
          message: outcome.error.message,
        });
        continue;
      }

      const input = ctx.analyze(
        testCase.code,
        analyzeOptions(testCase.options)
      );
      const output = ctx.analyze(
        outcome.output,
        analyzeOptions(testCase.options)
      );

      if (!input.parse.ok) {
        parseErrors += 1;
        findings.push({
          severity: "error",
          code: "static-analysis-input-parse-error",
          file: testCase.id,
          message: input.parse.error.message,
        });
        continue;
      }

      if (!output.parse.ok) {
        parseErrors += 1;
        findings.push({
          severity: "error",
          code: "static-analysis-output-parse-error",
          file: testCase.id,
          message: output.parse.error.message,
        });
        continue;
      }

      const before = scopeFacts(input.parse.ast);
      const after = scopeFacts(output.parse.ast);
      checked++;

      const addedFree = after.free.filter(
        (name) => !before.free.includes(name)
      );

      if (addedFree.length > 0) {
        newFreeReferences += addedFree.length;
        findings.push({
          severity: "error",
          code: "new-free-reference",
          file: testCase.id,
          message: `输出引入新的自由变量: ${addedFree.join(", ")}`,
        });
      }

      const addedTopLevel = after.topLevel.filter(
        (name) => !before.topLevel.includes(name)
      );

      if (addedTopLevel.length > 0) {
        newTopLevelBindings += addedTopLevel.length;
        findings.push({
          severity: "error",
          code: "new-top-level-binding",
          file: testCase.id,
          message: `输出引入新的顶层绑定: ${addedTopLevel.join(", ")}`,
        });
      }
    }

    if (checked === 0) {
      findings.push({
        severity: "error",
        code: "no-cases-checked",
        message: "静态分析验证没有检查任何用例",
      });
    }

    return {
      status:
        checked === 0 ||
        transformErrors > 0 ||
        parseErrors > 0 ||
        newFreeReferences > 0 ||
        newTopLevelBindings > 0
          ? "fail"
          : "pass",
      summary: {
        checked,
        transformErrors,
        parseErrors,
        newFreeReferences,
        newTopLevelBindings,
        findings: truncate(JSON.stringify(findings), 2000),
      },
      findings,
    };
  },
};

type AnalyzeOptions = Parameters<ReturnType<typeof createAnalyzer>>[1];

const analyzeOptions: (options?: DeobfuscateOptions) => AnalyzeOptions = (
  options
) => {
  const result: AnalyzeOptions = {};

  if (options?.sourceType !== undefined) {
    result.sourceType = options.sourceType;
  }

  if (options?.filename !== undefined) {
    result.filename = options.filename;
  }

  if (options?.parserPlugins !== undefined) {
    // SAFETY: corpora only carry plain parser plugin names; Babel accepts them.
    result.parserPlugins = [...options.parserPlugins] as ParserPlugin[];
  }

  return result;
};

function scopeFacts(ast: Node) {
  const free = new Set<string>();
  let topLevel = new Set<string>();

  traverse(ast, {
    ReferencedIdentifier(path) {
      const { name } = path.node;

      if (!path.scope.getBinding(name)) {
        free.add(name);
      }
    },
    Program(path) {
      topLevel = new Set(Object.keys(path.scope.bindings));
    },
  });

  return {
    free: [...free].sort(),
    topLevel: [...topLevel].sort(),
  };
}
