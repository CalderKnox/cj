import fs from "node:fs";

import traverseModule from "@babel/traverse";
import * as t from "@babel/types";

import { listSourceFiles, rel } from "../harness/files.js";
import { parseCode } from "../harness/static-analysis.js";

const traverse = traverseModule.default ?? traverseModule;

/** 代码坏味道：超长函数、参数过多、嵌套过深、超大文件、TODO。 */
export const codeSmellLane = {
  id: "check/code-smell",
  label: "坏味道检查",
  category: "check",
  async run(ctx) {
    const config = ctx.config.check.smell;
    const files = listSourceFiles(ctx.cwd, config.roots ?? ["packages"]);
    const findings = [];

    for (const file of files) {
      const relative = rel(ctx.cwd, file);
      const code = fs.readFileSync(file, "utf-8");
      const lineCount = code.split(/\r?\n/).length;

      if (lineCount > config.hardFileLines) {
        addError(
          "oversized-file",
          `文件 ${lineCount} 行，超过硬上限 ${config.hardFileLines}`,
          null
        );
      } else if (lineCount > config.softFileLines) {
        addWarn(
          "long-file",
          `文件 ${lineCount} 行，超过建议上限 ${config.softFileLines}`,
          null
        );
      }

      const parsed = parseCode(code, {
        sourceType: "unambiguous",
        filename: file,
      });

      if (!parsed.ok) {
        continue;
      }

      traverse(parsed.ast, {
        Function(path) {
          const { node } = path;
          const line = node.loc?.start?.line ?? null;
          const name = node.id?.name ?? node.key?.name ?? "<anonymous>";

          const length = node.loc
            ? node.loc.end.line - node.loc.start.line + 1
            : 0;

          const params = node.params.length;

          if (length > config.hardFunctionLines) {
            addError("oversized-function", `${name} 长达 ${length} 行`, line);
          } else if (length > config.softFunctionLines) {
            addWarn("long-function", `${name} 长达 ${length} 行`, line);
          }

          if (params > config.hardParams) {
            addError("too-many-params", `${name} 有 ${params} 个参数`, line);
          } else if (params > config.softParams) {
            addWarn("many-params", `${name} 有 ${params} 个参数`, line);
          }

          const nesting = maxNesting(node.body);

          if (nesting > config.hardNesting) {
            addError("deep-nesting", `${name} 嵌套深度 ${nesting}`, line);
          } else if (nesting > config.softNesting) {
            addWarn("nested-code", `${name} 嵌套深度 ${nesting}`, line);
          }
        },
      });

      code.split(/\r?\n/).forEach((text, index) => {
        if (/(?:\/\/|\/\*)\s*(TODO|FIXME)\b/.test(text)) {
          findings.push({
            severity: "info",
            code: "todo-marker",
            file: relative,
            line: index + 1,
            message: "存在 TODO / FIXME",
          });
        }
      });

      function addError(codeName, message, line) {
        findings.push({
          severity: "error",
          code: codeName,
          file: relative,
          line,
          message,
        });
      }

      function addWarn(codeName, message, line) {
        findings.push({
          severity: "warn",
          code: codeName,
          file: relative,
          line,
          message,
        });
      }
    }

    const errors = findings.filter(
      (entry) => entry.severity === "error"
    ).length;

    return {
      status: errors > 0 ? "fail" : "pass",
      summary: {
        files: files.length,
        errors,
        warnings: findings.filter((entry) => entry.severity === "warn").length,
        info: findings.filter((entry) => entry.severity === "info").length,
      },
      findings,
    };
  },
};

function maxNesting(body) {
  if (!body) {
    return 0;
  }

  function visit(current, depth) {
    if (!current || typeof current !== "object") {
      return depth;
    }

    if (Array.isArray(current)) {
      return Math.max(depth, ...current.map((entry) => visit(entry, depth)));
    }

    if (!current.type || t.isFunction(current)) {
      return depth;
    }

    const nesting = [
      "IfStatement",
      "ForStatement",
      "ForInStatement",
      "ForOfStatement",
      "WhileStatement",
      "DoWhileStatement",
      "SwitchStatement",
      "TryStatement",
      "CatchClause",
    ].includes(current.type);

    const nextDepth = nesting ? depth + 1 : depth;
    let maximum = nextDepth;

    for (const key of t.VISITOR_KEYS[current.type] ?? []) {
      const value = current[key];

      if (Array.isArray(value)) {
        for (const entry of value) {
          maximum = Math.max(maximum, visit(entry, nextDepth));
        }
      } else if (value) {
        maximum = Math.max(maximum, visit(value, nextDepth));
      }
    }

    return maximum;
  }

  return visit(body, 0);
}
