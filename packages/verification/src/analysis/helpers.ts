import { parse } from "@babel/parser";
import type { NodePath } from "@babel/traverse";
import traverseModule from "@babel/traverse";
import type * as t from "@babel/types";
import type { FunctionCFG, ProgramCFGResult } from "@cj/analysis/cfg.js";
import { buildProgramCFG } from "@cj/analysis/cfg.js";
import type { ReferenceBindingTable } from "@cj/analysis/references.js";
import {
  createBindingTable,
  extractReferences,
} from "@cj/analysis/references.js";

const traverse = traverseModule;

/**
 * 测试辅助：解析源码并建立 Program + 所有函数的 CFG。
 *
 * 返回的 NodePath 仍然指向同一棵 AST，可在遍历结束后继续使用。
 */
export function buildFixture(
  code: string,
  options: { sourceType?: "script" | "module" | "unambiguous" } = {}
) {
  const ast = parse(code, {
    sourceType: options.sourceType ?? "script",
  });

  let built: ProgramCFGResult | null = null;

  traverse(ast, {
    Program(path: NodePath<t.Program>) {
      built = buildProgramCFG(path);
      path.stop();
    },
  });

  // SAFETY: the Program visitor runs before traverse returns; TypeScript does
  // not observe assignments performed inside the visitor callback.
  const result = built as ProgramCFGResult | null;

  if (result === null) {
    throw new Error("fixture has no Program");
  }

  return {
    ast,
    program: result.program,
    functions: result.functions,
    functionByNode: result.functionByNode,
    byId: result.byId,
    referencesFor(cfg: FunctionCFG, table?: ReferenceBindingTable) {
      return extractReferences(cfg, table ?? createBindingTable());
    },
  };
}

/**
 * 按函数名（或 `<anonymous>`）查找函数 CFG。
 */
export function findFunction(functions: FunctionCFG[], name: string | null) {
  return (
    functions.find((cfg) => cfg.kind === "function" && cfg.name === name) ??
    null
  );
}

/**
 * 取某个 CFG 中第一个指定 kind 的节点。
 */
export function firstNodeOfKind(cfg: FunctionCFG, kind: string) {
  return cfg.nodes.find((node) => node.kind === kind) ?? null;
}
