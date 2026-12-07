import traverseModule from "@babel/traverse";

import { truncate } from "../harness/stable.js";

const traverse = traverseModule.default ?? traverseModule;

/**
 * 程序分析驱动的静态验证：输出不得引入新的自由变量，也不得新增顶层绑定。
 * 允许输出减少自由引用（例如 atob 被折叠掉），但新增即视为可疑。
 */
export const staticAnalysisLane = {
  id: "validate/static-analysis",
  label: "静态分析验证",
  category: "validate",
  async run(ctx) {
    const findings = [];
    let checked = 0;
    let newFreeReferences = 0;
    let newTopLevelBindings = 0;

    for (const testCase of ctx.cases) {
      const outcome = await ctx.transforms.get(testCase);

      if (!outcome.ok) {
        continue;
      }

      const input = ctx.analyze(testCase.code, testCase.options);
      const output = ctx.analyze(outcome.output, testCase.options);

      if (!input.parse.ok || !output.parse.ok) {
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
        checked === 0 || newFreeReferences > 0 || newTopLevelBindings > 0
          ? "fail"
          : "pass",
      summary: {
        checked,
        newFreeReferences,
        newTopLevelBindings,
        findings: truncate(JSON.stringify(findings), 2000),
      },
      findings,
    };
  },
};

function scopeFacts(ast) {
  const free = new Set();
  let topLevel = new Set();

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
