import fs from "node:fs";

import traverseModule from "@babel/traverse";
import * as t from "@babel/types";

import { listSourceFiles, rel } from "../harness/files.js";
import { astChildNodes, isAstNode, parseSource } from "./shared.js";
import type { AstValue, CheckContext, CheckLane, Finding } from "./shared.js";

const traverse = traverseModule;

/** 复杂度检查：圈复杂度（分支数）与认知复杂度（嵌套加权）。 */
export const complexityLane = {
  id: "check/complexity",
  label: "复杂度检查",
  category: "check",
  async run(ctx: CheckContext) {
    const config = ctx.config.check.complexity;
    const files = listSourceFiles(ctx.cwd, config.roots ?? ["packages"]);
    const findings: Finding[] = [];
    let functions = 0;
    let maxCyclomatic = 0;
    let maxCognitive = 0;

    for (const file of files) {
      const relative = rel(ctx.cwd, file);

      const parsed = parseSource(fs.readFileSync(file, "utf-8"), {
        sourceType: "unambiguous",
        filename: file,
      });

      if (!parsed.ok) {
        continue;
      }

      traverse(parsed.ast, {
        Function(path) {
          functions++;
          const metrics = measure(path.node);
          maxCyclomatic = Math.max(maxCyclomatic, metrics.cyclomatic);
          maxCognitive = Math.max(maxCognitive, metrics.cognitive);

          if (
            metrics.cyclomatic > config.cyclomatic ||
            metrics.cognitive > config.cognitive
          ) {
            findings.push({
              severity: "warn",
              code: "high-complexity",
              file: relative,
              line: path.node.loc?.start?.line ?? null,
              message: `${functionName(path.node)} 复杂度偏高`,
              evidence: metrics,
            });
          }
        },
      });
    }

    return {
      status: findings.length > config.maxViolations ? "fail" : "pass",
      summary: {
        files: files.length,
        functions,
        violations: findings.length,
        maxViolations: config.maxViolations,
        thresholds: {
          cyclomatic: config.cyclomatic,
          cognitive: config.cognitive,
        },
        maxCyclomatic,
        maxCognitive,
      },
      findings,
    };
  },
} satisfies CheckLane;

function measure(node: t.Function) {
  let cyclomatic = 1;
  let cognitive = 0;
  const start = node.body;

  if (!start) {
    return { cyclomatic, cognitive };
  }

  if (start.type === "BlockStatement") {
    for (const statement of start.body) {
      visit(statement, 0);
    }
  } else {
    visit(start, 0);
  }

  return { cyclomatic, cognitive };

  function visit(current: AstValue, depth: number): void {
    if (!current || typeof current !== "object") {
      return;
    }

    if (Array.isArray(current)) {
      const list: readonly AstValue[] = current;

      for (const entry of list) {
        visit(entry, depth);
      }

      return;
    }

    if (!isAstNode(current)) {
      return;
    }

    if (t.isFunction(current)) {
      return;
    }

    let increment = 0;
    let nest = false;

    switch (current.type) {
      case "IfStatement":
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement":
      case "WhileStatement":
      case "DoWhileStatement":
      case "CatchClause": {
        increment = 1;
        nest = true;
        break;
      }

      case "ConditionalExpression": {
        increment = 1;
        nest = true;
        break;
      }

      case "LogicalExpression": {
        increment = 1;
        break;
      }

      case "SwitchCase": {
        if (current.test) {
          increment = 1;
        }
        break;
      }

      default: {
        break;
      }
    }

    if (increment > 0) {
      cyclomatic += increment;
      cognitive += 1 + depth;
    }

    const nextDepth = nest ? depth + 1 : depth;

    for (const child of astChildNodes(current)) {
      visit(child, nextDepth);
    }
  }
}

function functionName(node: t.Node) {
  if (t.isFunctionDeclaration(node) || t.isFunctionExpression(node)) {
    return node.id?.name ?? "<anonymous>";
  }

  if (
    t.isObjectMethod(node) ||
    t.isClassMethod(node) ||
    t.isClassPrivateMethod(node)
  ) {
    return t.isIdentifier(node.key) ? node.key.name : "<anonymous>";
  }

  return "<anonymous>";
}
