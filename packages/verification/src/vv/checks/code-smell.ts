import fs from "node:fs";

import traverseModule from "@babel/traverse";
import * as t from "@babel/types";

import { collectSourceFiles, rel } from "../harness/files.js";
import {
  astChildNodes,
  isAstNode,
  missingRootFindings,
  parseErrorFinding,
  parseSource,
  functionName,
} from "./shared.js";
import type { AstValue, CheckContext, CheckLane, Finding } from "./shared.js";

const traverse = traverseModule;

/** 代码坏味道：超长函数、参数过多、嵌套过深、超大文件、TODO。 */
export const codeSmellLane = {
  id: "check/code-smell",
  label: "坏味道检查",
  category: "check",
  async run(ctx: CheckContext) {
    const config = ctx.config.check.smell;
    const { files, missingRoots } = collectSourceFiles(
      ctx.cwd,
      config.roots ?? ["packages"]
    );
    const findings: Finding[] = missingRootFindings(missingRoots);
    let parseErrors = 0;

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

      const parsed = parseSource(code, {
        sourceType: "unambiguous",
        filename: file,
      });

      if (!parsed.ok) {
        parseErrors++;
        findings.push(parseErrorFinding(relative, parsed.error));
        continue;
      }

      traverse(parsed.ast, {
        Function(path) {
          const { node } = path;
          const line = node.loc?.start?.line ?? null;
          const name = functionName(node);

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

      function addError(
        codeName: string,
        message: string,
        line: number | null
      ) {
        findings.push({
          severity: "error",
          code: codeName,
          file: relative,
          line,
          message,
        });
      }

      function addWarn(codeName: string, message: string, line: number | null) {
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
      status:
        errors > 0 || parseErrors > 0 || missingRoots.length > 0
          ? "fail"
          : "pass",
      summary: {
        files: files.length,
        parsed: files.length - parseErrors,
        parseErrors,
        errors,
        warnings: findings.filter((entry) => entry.severity === "warn").length,
        info: findings.filter((entry) => entry.severity === "info").length,
      },
      findings,
    };
  },
} satisfies CheckLane;

function maxNesting(body: AstValue) {
  if (!body) {
    return 0;
  }

  function visit(current: AstValue, depth: number): number {
    if (!current || typeof current !== "object") {
      return depth;
    }

    if (Array.isArray(current)) {
      const list: readonly AstValue[] = current;

      return Math.max(depth, ...list.map((entry) => visit(entry, depth)));
    }

    if (!isAstNode(current) || t.isFunction(current)) {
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

    for (const child of astChildNodes(current)) {
      maximum = Math.max(maximum, visit(child, nextDepth));
    }

    return maximum;
  }

  return visit(body, 0);
}
