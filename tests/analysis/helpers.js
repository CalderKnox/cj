import { parse } from "@babel/parser";
import traverseModule from "@babel/traverse";

import { buildProgramCFG } from "../../src/insights/cfg.js";
import {
  extractReferences,
  createBindingTable,
} from "../../src/insights/references.js";

const traverse = traverseModule.default ?? traverseModule;

/**
 * 测试辅助：解析源码并建立 Program + 所有函数的 CFG。
 *
 * 返回的 NodePath 仍然指向同一棵 AST，可在遍历结束后继续使用。
 *
 * @param {string} code
 * @param {{ sourceType?: "script" | "module" | "unambiguous" }} [options]
 * @returns {{
 *   ast: object,
 *   program: ReturnType<typeof buildProgramCFG>["program"],
 *   functions: ReturnType<typeof buildProgramCFG>["functions"],
 *   functionByNode: WeakMap<object, object>,
 *   referencesFor: (cfg: object, table?: object) => object,
 * }}
 */
export function buildFixture(code, options = {}) {
  const ast = parse(code, {
    sourceType: options.sourceType ?? "script",
  });

  let built = null;
  traverse(ast, {
    Program(path) {
      built = buildProgramCFG(path);
      path.stop();
    },
  });

  if (!built) {
    throw new Error("fixture has no Program");
  }

  return {
    ast,
    program: built.program,
    functions: built.functions,
    functionByNode: built.functionByNode,
    byId: built.byId,
    referencesFor(cfg, table = createBindingTable()) {
      return extractReferences(cfg, table);
    },
  };
}

/**
 * 按函数名（或 `<anonymous>`）查找函数 CFG。
 *
 * @param {object[]} functions
 * @param {string | null} name
 */
export function findFunction(functions, name) {
  return (
    functions.find((cfg) => cfg.kind === "function" && cfg.name === name) ??
    null
  );
}

/**
 * 取某个 CFG 中第一个指定 kind 的节点。
 *
 * @param {object} cfg
 * @param {string} kind
 */
export function firstNodeOfKind(cfg, kind) {
  return cfg.nodes.find((node) => node.kind === kind) ?? null;
}
