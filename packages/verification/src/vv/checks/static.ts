import fs from "node:fs";

import traverseModule from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";

import {
  collectProductionFiles,
  collectSourceFiles,
  rel,
} from "../harness/files.js";
import {
  missingRootFindings,
  parseErrorFinding,
  parseSource,
} from "./shared.js";
import type { CheckContext, CheckLane, Finding, Severity } from "./shared.js";

const traverse = traverseModule;

interface AstPath {
  node: t.Node;
}

/** 静态分析：扫描危险构造、空 catch、debugger、库代码中的 console 与 TODO。 */
export const staticLane = {
  id: "check/static",
  label: "静态检查",
  category: "check",
  async run(ctx: CheckContext) {
    const config = ctx.config.check.static;
    const { files, missingRoots } = config.includeTests
      ? collectSourceFiles(ctx.cwd, ["packages", "scripts"])
      : collectProductionFiles(ctx.cwd, ["packages", "scripts"]);
    const findings: Finding[] = missingRootFindings(missingRoots);
    let parseErrors = 0;

    for (const file of files) {
      const relative = rel(ctx.cwd, file);
      const code = fs.readFileSync(file, "utf-8");
      const parsed = parseSource(code, {
        sourceType: "unambiguous",
        filename: relative,
      });

      if (!parsed.ok) {
        parseErrors++;
        findings.push(parseErrorFinding(relative, parsed.error));
        continue;
      }

      const add = (
        codeName: string,
        severity: Severity,
        message: string,
        path: AstPath
      ) => {
        findings.push({
          severity,
          code: codeName,
          file: relative,
          line: path.node.loc?.start?.line ?? null,
          message,
        });
      };

      traverse(parsed.ast, {
        CallExpression(path) {
          const { callee } = path.node;

          if (isUnboundIdentifier(path.get("callee"), "eval")) {
            add("direct-eval", "error", "库 / 测试代码中出现直接 eval", path);
          }

          if (isUnboundIdentifier(path.get("callee"), "Function")) {
            add("function-constructor", "warn", "使用 Function 构造器", path);
          }

          if (
            callee.type === "MemberExpression" &&
            !callee.computed &&
            callee.object.type === "Identifier" &&
            callee.object.name === "process" &&
            callee.property.type === "Identifier" &&
            callee.property.name === "exit"
          ) {
            add("process-exit", "error", "直接调用 process.exit", path);
          }

          if (
            relative.startsWith("packages/") &&
            callee.type === "MemberExpression" &&
            !callee.computed &&
            callee.object.type === "Identifier" &&
            callee.object.name === "console"
          ) {
            add(
              "console-in-library",
              "warn",
              "库代码中出现 console 调用",
              path
            );
          }
        },
        NewExpression(path) {
          if (isUnboundIdentifier(path.get("callee"), "Function")) {
            add("function-constructor", "warn", "使用 new Function", path);
          }
        },
        WithStatement(path) {
          add("with-statement", "error", "出现 with 语句", path);
        },
        DebuggerStatement(path) {
          add("debugger", "error", "出现 debugger 语句", path);
        },
        AssignmentExpression(path) {
          if (isProtoMember(path.node.left)) {
            add("proto-assignment", "error", "写入 __proto__", path);
          }
        },
        CatchClause(path) {
          if (path.node.body.body.length === 0) {
            add("empty-catch", "warn", "空 catch 块吞掉异常", path);
          }
        },
      });

      code.split(/\r?\n/).forEach((line, index) => {
        if (/(?:\/\/|\/\*)\s*(TODO|FIXME)\b/.test(line)) {
          findings.push({
            severity: "info",
            code: "todo-marker",
            file: relative,
            line: index + 1,
            message: "存在 TODO / FIXME 标记",
          });
        }
      });
    }

    const errors = findings.filter(
      (entry) => entry.severity === "error"
    ).length;

    const warnings = findings.filter(
      (entry) => entry.severity === "warn"
    ).length;

    return {
      status:
        parseErrors > 0 ||
        errors > config.maxErrors ||
        warnings > config.maxWarnings ||
        missingRoots.length > 0
          ? "fail"
          : "pass",
      summary: {
        files: files.length,
        parsed: files.length - parseErrors,
        parseErrors,
        errors,
        warnings,
        info: findings.filter((entry) => entry.severity === "info").length,
        maxErrors: config.maxErrors,
        maxWarnings: config.maxWarnings,
      },
      findings,
    };
  },
} satisfies CheckLane;

function isUnboundIdentifier(
  path: NodePath<t.Node> | null | undefined,
  name: string
) {
  if (!path) {
    return false;
  }

  const { node } = path;

  if (node.type !== "Identifier" || node.name !== name) {
    return false;
  }

  return !path.scope.getBinding(name);
}

function isProtoMember(node: t.Node | null | undefined) {
  if (node?.type !== "MemberExpression") {
    return false;
  }

  if (!node.computed) {
    return (
      node.property?.type === "Identifier" && node.property.name === "__proto__"
    );
  }

  return (
    node.property?.type === "StringLiteral" &&
    node.property.value === "__proto__"
  );
}
