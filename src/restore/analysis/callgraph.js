import * as t from "@babel/types";

import { collectGlobalTaint } from "../../utils/globals.js";
import { createBindingTable, extractReferences } from "./references.js";

/**
 * 过程间调用图（MECE：过程间层）。
 *
 * 本模块只回答两个问题：
 * 1. 某个调用点**可能**调用哪些函数体（`calls` / `edges`）；
 * 2. 每个函数体在语法层面有什么摘要（参数、调用、写入、返回、是否显式抛出）。
 *
 * 明确**不**做：数据流传播、污点分析、值求解、路径可行性。调用解析保持保守：
 * 无法静态确定的目标一律进入 `unresolvedCalls`，并在调用记录上写明 `reason`，
 * 绝不会被静默丢弃。出现直接 `eval` / `with` 时动态派发可能改写解析结果，
 * 因此 `complete=false` 并记录 `limitations`。
 *
 * 所有函数 / 调用 id 由遍历顺序决定（函数按 CFG 顺序、调用按 `cfgId + nodeId`），
 * 相同输入得到完全相同的输出，可直接写入审计并哈希。
 *
 * @typedef {{
 *   id: string,
 *   cfgId: number,
 *   name: string | null,
 *   kind: "program" | "function",
 *   bindingKey: string | null,
 *   nodeId: number | null,
 *   loc: object | null,
 * }} CallGraphFunction
 *
 * @typedef {{
 *   id: string,
 *   caller: string,
 *   nodeId: number,
 *   cfgId: number,
 *   name: string | null,
 *   accessPath: string | null,
 *   resolved: string[],
 *   resolution: "direct" | "iife" | "method" | "unresolved" | "dynamic",
 *   reason: string | null,
 *   argumentAccessPaths: Array<string | null>,
 *   loc: object | null,
 * }} CallGraphCall
 *
 * @typedef {{
 *   caller: string,
 *   callee: string | null,
 *   callId: string,
 *   kind: "direct" | "iife" | "method" | "unresolved",
 * }} CallGraphEdge
 *
 * @typedef {{
 *   id: string,
 *   name: string | null,
 *   parameterKeys: string[],
 *   returnExpressions: number,
 *   calls: string[],
 *   writes: string[],
 *   mayThrow: boolean,
 * }} CallGraphSummary
 *
 * @typedef {{
 *   functions: CallGraphFunction[],
 *   calls: CallGraphCall[],
 *   edges: CallGraphEdge[],
 *   unresolvedCalls: CallGraphCall[],
 *   summaries: Map<string, CallGraphSummary>,
 *   limitations: string[],
 *   complete: boolean,
 *   stats: { functions: number, calls: number, edges: number, resolved: number, unresolved: number },
 * }} CallGraph
 */

const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ObjectMethod",
  "ClassMethod",
  "ClassPrivateMethod",
]);

/**
 * 建立程序调用图。
 *
 * @param {{
 *   program: import("./cfg.js").FunctionCFG,
 *   functions: import("./cfg.js").FunctionCFG[],
 *   functionByNode: WeakMap<object, import("./cfg.js").FunctionCFG>,
 * }} programCFG `buildProgramCFG()` 的返回值。
 * @param {{ maxCalls?: number }} [options] `maxCalls` 超预算时截断调用并置 `complete=false`。
 * @returns {CallGraph}
 */
export function buildCallGraph(programCFG, options = {}) {
  if (!programCFG?.program || !Array.isArray(programCFG.functions)) {
    throw new TypeError("buildCallGraph() expects a buildProgramCFG() result");
  }

  const { program } = programCFG;
  const functionByNode = programCFG.functionByNode ?? new WeakMap();
  const cfgs = orderedCFGs(program, programCFG.functions);

  const maxCalls = Number.isInteger(options.maxCalls)
    ? Math.max(0, options.maxCalls)
    : Infinity;

  // 关键：整张程序共用一张绑定表，跨 CFG 的绑定 key 才可比较。
  const table = createBindingTable();
  const referencesById = new Map();

  for (const cfg of cfgs) {
    referencesById.set(cfg.id, extractReferences(cfg, table));
  }

  const functionIdByCfgId = new Map();
  const functionIdByNode = new WeakMap();

  const functions = cfgs.map((cfg, index) => {
    const id = `fn${index}`;
    functionIdByCfgId.set(cfg.id, id);
    functionIdByNode.set(cfg.node, id);

    return {
      id,
      cfgId: cfg.id,
      name: cfg.name ?? null,
      kind: cfg.kind === "program" ? "program" : "function",
      bindingKey: bindingKeyOfFunction(cfg, table),
      nodeId: parentNodeIdOf(cfg, program, functionByNode),
      loc: cfg.node?.loc ?? null,
    };
  });

  // 先收集原始调用，再按 (cfgId, nodeId, 发现顺序) 排序以保证确定性。
  const rawCalls = [];
  let sequence = 0;

  for (const cfg of cfgs) {
    const references = referencesById.get(cfg.id);

    for (const call of references.calls) {
      rawCalls.push({ cfg, call, sequence: sequence++ });
    }
  }

  rawCalls.sort(
    (left, right) =>
      left.cfg.id - right.cfg.id ||
      left.call.nodeId - right.call.nodeId ||
      left.sequence - right.sequence
  );

  const truncated = rawCalls.length > maxCalls;
  const selected = truncated ? rawCalls.slice(0, maxCalls) : rawCalls;

  const context = { functionByNode, functionIdByCfgId };
  const calls = [];
  const edges = [];
  const callsByCaller = new Map();

  for (let index = 0; index < selected.length; index++) {
    const { cfg, call } = selected[index];
    const callId = `c${index}`;
    const caller = functionIdByCfgId.get(cfg.id);
    const outcome = resolveCallee(call, context);

    const callRecord = {
      id: callId,
      caller,
      nodeId: call.nodeId,
      cfgId: cfg.id,
      name: call.name ?? null,
      accessPath: call.accessPath ?? null,
      resolved: outcome.resolved,
      resolution: outcome.resolution,
      reason: outcome.reason,
      argumentAccessPaths: [...(call.argumentAccessPaths ?? [])],
      loc: call.loc ?? null,
    };

    calls.push(callRecord);

    if (outcome.resolved.length === 0) {
      edges.push({ caller, callee: null, callId, kind: "unresolved" });
    } else {
      for (const callee of outcome.resolved) {
        edges.push({ caller, callee, callId, kind: outcome.resolution });
      }
    }

    let list = callsByCaller.get(caller);

    if (!list) {
      list = [];
      callsByCaller.set(caller, list);
    }

    list.push(callRecord);
  }

  const unresolvedCalls = calls.filter(
    (call) => call.resolution === "unresolved" || call.resolution === "dynamic"
  );

  const summaries = buildSummaries(
    cfgs,
    referencesById,
    functionIdByCfgId,
    callsByCaller
  );

  const limitations = [];
  const taint = collectGlobalTaint(program.path);

  if (taint.hasDirectEval) {
    limitations.push("direct-eval");
  }

  if (taint.hasWith) {
    limitations.push("with-statement");
  }

  if (truncated) {
    limitations.push("call-budget");
  }

  return {
    functions,
    calls,
    edges,
    unresolvedCalls,
    summaries,
    limitations,
    complete: limitations.length === 0,
    stats: {
      functions: functions.length,
      calls: calls.length,
      edges: edges.length,
      resolved: calls.filter((call) => call.resolved.length > 0).length,
      unresolved: unresolvedCalls.length,
    },
  };
}

/**
 * 按 id 去除重复并保证 Program 在最前，其余保持传入顺序。
 *
 * @param {import("./cfg.js").FunctionCFG} program
 * @param {import("./cfg.js").FunctionCFG[]} listed
 * @returns {import("./cfg.js").FunctionCFG[]}
 */
function orderedCFGs(program, listed) {
  const result = [];
  const seen = new Set();

  const push = (cfg) => {
    if (!cfg || seen.has(cfg.id)) {
      return;
    }

    seen.add(cfg.id);
    result.push(cfg);
  };

  push(program);

  for (const cfg of listed) {
    push(cfg);
  }

  return result;
}

/**
 * 计算函数名在共享绑定表中的 key；无法确定时返回 null。
 *
 * @param {import("./cfg.js").FunctionCFG} cfg
 * @param {ReturnType<typeof createBindingTable>} table
 * @returns {string | null}
 */
function bindingKeyOfFunction(cfg, table) {
  if (cfg.kind !== "function" || !cfg.path) {
    return null;
  }

  const parent = cfg.path.parentPath;

  if (parent?.isVariableDeclarator?.() && parent.node.init === cfg.node) {
    const idPath = parent.get("id");

    if (idPath?.isIdentifier?.()) {
      const { name } = idPath.node;
      const binding = idPath.scope.getBinding(name);

      if (binding) {
        return table.keyOf(binding, name);
      }
    }

    return null;
  }

  const name = cfg.node?.id?.name;

  if (!name) {
    return null;
  }

  const binding =
    cfg.path.parentPath?.scope?.getBinding?.(name) ??
    cfg.path.scope?.getBinding?.(name) ??
    null;

  return binding ? table.keyOf(binding, name) : null;
}

/**
 * 取函数在父图（最近的函数 / Program CFG）中对应的节点 id；没有直接节点时为 null。
 *
 * @param {import("./cfg.js").FunctionCFG} cfg
 * @param {import("./cfg.js").FunctionCFG} program
 * @param {WeakMap<object, import("./cfg.js").FunctionCFG>} functionByNode
 * @returns {number | null}
 */
function parentNodeIdOf(cfg, program, functionByNode) {
  if (cfg.kind === "program") {
    return null;
  }

  const parentCfg = parentCFGOf(cfg, program, functionByNode);

  if (!parentCfg) {
    return null;
  }

  const node = parentCfg.nodes.find((candidate) => candidate.node === cfg.node);

  return node ? node.id : null;
}

/**
 * @param {import("./cfg.js").FunctionCFG} cfg
 * @param {import("./cfg.js").FunctionCFG} program
 * @param {WeakMap<object, import("./cfg.js").FunctionCFG>} functionByNode
 * @returns {import("./cfg.js").FunctionCFG | null}
 */
function parentCFGOf(cfg, program, functionByNode) {
  let path = cfg.path?.parentPath ?? null;

  while (path) {
    if (path.isProgram?.()) {
      return program;
    }

    if (isFunctionNode(path.node)) {
      return functionByNode.get(path.node) ?? null;
    }

    path = path.parentPath;
  }

  return null;
}

/**
 * 解析一个调用点的目标函数。
 *
 * @param {object} call `extractReferences()` 产出的调用记录。
 * @param {{ functionByNode: WeakMap<object, object>, functionIdByCfgId: Map<number, string> }} context
 * @returns {{ resolution: "direct" | "iife" | "method" | "unresolved" | "dynamic", resolved: string[], reason: string | null }}
 */
function resolveCallee(call, context) {
  const callPath = call?.path;

  if (!callPath?.node) {
    return unresolved("missing-call-path");
  }

  const { node } = callPath;

  if (node.type === "OptionalCallExpression" || node.optional === true) {
    return dynamic("optional-chaining");
  }

  const callee = callPath.get("callee");

  if (!callee?.node) {
    return unresolved("missing-callee");
  }

  if (callee.node.type === "OptionalMemberExpression") {
    return dynamic("optional-chaining");
  }

  if (isExpressionFunction(callee.node)) {
    return resolvedAs("iife", [callee.node], context);
  }

  if (callee.isIdentifier?.()) {
    return resolveIdentifierCallee(callee, context);
  }

  if (callee.isMemberExpression?.()) {
    return resolveMethodCallee(callee, context);
  }

  return unresolved("unsupported-callee");
}

/**
 * @param {import("@babel/traverse").NodePath} callee
 * @param {{ functionByNode: WeakMap<object, object> }} context
 */
function resolveIdentifierCallee(callee, context) {
  const { name } = callee.node;
  let binding = null;

  try {
    binding = callee.scope.getBinding(name);
  } catch {
    binding = null;
  }

  if (!binding) {
    return unresolved("unbound-identifier");
  }

  const target = functionNodeOfBinding(binding);

  if (target) {
    return resolvedAs("direct", [target], context);
  }

  return unresolved(describeNonFunctionBinding(binding));
}

/**
 * 标识符绑定是否直接指向一个函数节点。
 *
 * @param {{ path?: import("@babel/traverse").NodePath }} binding
 * @returns {object | null}
 */
function functionNodeOfBinding(binding) {
  const bindingPath = binding?.path;

  if (!bindingPath?.node) {
    return null;
  }

  // 被重新赋值的绑定不再是稳定的直接调用目标（`var h=f1; h=f2; h()`）。
  if (binding.constant === false) {
    return null;
  }

  if (isFunctionNode(bindingPath.node)) {
    return bindingPath.node;
  }

  const declarator = declaratorOfBinding(binding);

  if (declarator) {
    const init = declarator.get("init");

    if (init?.node && isExpressionFunction(init.node)) {
      return init.node;
    }

    return null;
  }

  if (bindingPath.isIdentifier?.()) {
    const parent = bindingPath.parentPath;

    if (
      parent?.node &&
      isFunctionNode(parent.node) &&
      parent.node.id === bindingPath.node
    ) {
      return parent.node;
    }
  }

  return null;
}

/**
 * @param {{ path?: import("@babel/traverse").NodePath }} binding
 * @returns {import("@babel/traverse").NodePath | null}
 */
function declaratorOfBinding(binding) {
  const bindingPath = binding?.path;

  if (bindingPath?.isVariableDeclarator?.()) {
    return bindingPath;
  }

  const parent = bindingPath?.parentPath;

  if (bindingPath?.isIdentifier?.() && parent?.isVariableDeclarator?.()) {
    return parent;
  }

  return null;
}

/**
 * @param {{ path?: import("@babel/traverse").NodePath }} binding
 * @returns {string}
 */
function describeNonFunctionBinding(binding) {
  const bindingPath = binding?.path;

  if (!bindingPath?.node) {
    return "binding-without-path";
  }

  if (declaratorOfBinding(binding)) {
    return "non-function-initializer";
  }

  if (bindingPath.isIdentifier?.()) {
    return "parameter-or-local-binding";
  }

  return "non-function-binding";
}

/**
 * 解析成员调用：`o.m()`，其中 `o` 可静态追溯到对象字面量。
 *
 * @param {import("@babel/traverse").NodePath} callee
 * @param {{ functionByNode: WeakMap<object, object> }} context
 */
function resolveMethodCallee(callee, context) {
  const property = staticPropertyName(callee.node);

  if (property == null) {
    return dynamic("computed-property");
  }

  const objectPath = callee.get("object");
  const objectExpression = objectExpressionOf(objectPath);

  if (!objectExpression) {
    return unresolved(
      objectPath?.isThisExpression?.() ? "this-member" : "non-literal-object"
    );
  }

  const properties = objectExpression.get("properties");
  let matched = null;
  let shadowed = false;

  for (const propertyPath of properties) {
    const propertyNode = propertyPath.node;

    if (propertyNode.type === "SpreadElement") {
      if (matched) {
        shadowed = true;
      }

      continue;
    }

    const key = staticPropertyKey(propertyNode);

    if (key == null) {
      // 动态计算键可能覆盖任意属性。
      if (matched) {
        shadowed = true;
      }

      continue;
    }

    if (key === property) {
      matched = propertyPath;
    }
  }

  if (!matched) {
    return unresolved("property-not-found");
  }

  if (shadowed) {
    return unresolved("dynamic-object-shape");
  }

  const matchedNode = matched.node;

  if (matchedNode.type === "ObjectMethod") {
    if (matchedNode.kind === "get" || matchedNode.kind === "set") {
      return unresolved("accessor-property");
    }

    return resolvedAs("method", [matchedNode], context);
  }

  if (matchedNode.type === "ObjectProperty") {
    const valuePath = matched.get("value");

    if (valuePath?.node && isExpressionFunction(valuePath.node)) {
      return resolvedAs("method", [valuePath.node], context);
    }

    return unresolved("non-function-property");
  }

  return unresolved("unsupported-property");
}

/**
 * 把对象路径规约为对象字面量（直接字面量或 `const o = {...}` 绑定）。
 *
 * @param {import("@babel/traverse").NodePath | null | undefined} objectPath
 * @returns {import("@babel/traverse").NodePath | null}
 */
function objectExpressionOf(objectPath) {
  if (!objectPath?.node) {
    return null;
  }

  if (objectPath.isObjectExpression?.()) {
    return objectPath;
  }

  if (!objectPath.isIdentifier?.()) {
    return null;
  }

  const { name } = objectPath.node;
  let binding = null;

  try {
    binding = objectPath.scope.getBinding(name);
  } catch {
    binding = null;
  }

  if (!binding || binding.constant === false) {
    return null;
  }

  if (hasMemberMutation(binding)) {
    return null;
  }

  const declarator = declaratorOfBinding(binding);

  if (!declarator) {
    return null;
  }

  const init = declarator.get("init");

  return init?.isObjectExpression?.() ? init : null;
}

/**
 * 对象字面量在调用前是否可能被成员写入 / 反射改写。
 * 命中时不把方法解析为确定边（降级为 unresolved，由 taint 失败关闭）。
 */
function hasMemberMutation(binding) {
  for (const reference of binding?.referencePaths ?? []) {
    const parent = reference.parentPath;

    if (
      !parent?.isMemberExpression?.() ||
      parent.node.object !== reference.node
    ) {
      continue;
    }

    const grand = parent.parentPath;

    if (grand?.isAssignmentExpression?.() && grand.node.left === parent.node) {
      return true;
    }

    if (grand?.isUpdateExpression?.()) {
      return true;
    }

    if (grand?.isUnaryExpression?.({ operator: "delete" })) {
      return true;
    }

    if (grand?.isCallExpression?.() && isReflectiveMutator(grand.node)) {
      return true;
    }
  }

  return false;
}

function isReflectiveMutator(node) {
  const callee = node?.callee;

  if (callee?.type !== "MemberExpression" || callee.computed) {
    return false;
  }

  if (
    callee.object?.type !== "Identifier" ||
    callee.property?.type !== "Identifier"
  ) {
    return false;
  }

  const object = callee.object.name;
  const method = callee.property.name;

  if (object === "Object") {
    return [
      "assign",
      "defineProperty",
      "defineProperties",
      "setPrototypeOf",
    ].includes(method);
  }

  if (object === "Reflect") {
    return ["set", "defineProperty", "setPrototypeOf"].includes(method);
  }

  return false;
}

/**
 * 把已解析的目标节点转换为稳定的函数 id。
 *
 * @param {"direct" | "iife" | "method"} kind
 * @param {object[]} targets
 * @param {{ functionByNode: WeakMap<object, object>, functionIdByCfgId: Map<number, string> }} context
 * @returns {{ resolution: "direct" | "iife" | "method" | "unresolved", resolved: string[], reason: string | null }}
 */
function resolvedAs(kind, targets, context) {
  const resolved = [];

  for (const target of targets) {
    const cfg = context.functionByNode.get(target);

    if (!cfg) {
      continue;
    }

    const id = context.functionIdByCfgId.get(cfg.id);

    if (id && !resolved.includes(id)) {
      resolved.push(id);
    }
  }

  if (resolved.length === 0) {
    return unresolved("unregistered-function");
  }

  return { resolution: kind, resolved, reason: null };
}

/**
 * @param {string} reason
 * @returns {{ resolution: "unresolved", resolved: string[], reason: string }}
 */
function unresolved(reason) {
  return { resolution: "unresolved", resolved: [], reason };
}

/**
 * @param {string} reason
 * @returns {{ resolution: "dynamic", resolved: string[], reason: string }}
 */
function dynamic(reason) {
  return { resolution: "dynamic", resolved: [], reason };
}

/**
 * @param {object[]} cfgs
 * @param {Map<number, object>} referencesById
 * @param {Map<number, string>} functionIdByCfgId
 * @param {Map<string, object[]>} callsByCaller
 * @returns {Map<string, CallGraphSummary>}
 */
function buildSummaries(
  cfgs,
  referencesById,
  functionIdByCfgId,
  callsByCaller
) {
  const summaries = new Map();

  for (const cfg of cfgs) {
    const id = functionIdByCfgId.get(cfg.id);
    const references = referencesById.get(cfg.id);
    const ownCalls = callsByCaller.get(id) ?? [];

    summaries.set(id, {
      id,
      name: cfg.name ?? null,
      parameterKeys: uniqueStrings(
        references.entryDefs
          .filter((def) => def.defKind === "param")
          .map((def) => def.bindingKey)
      ),
      returnExpressions: cfg.nodes.filter((node) => node.kind === "return")
        .length,
      calls: ownCalls.map((call) => call.id),
      writes: uniqueStrings(references.writes.map((write) => write.accessPath)),
      mayThrow: cfg.nodes.some((node) => node.kind === "throw"),
    });
  }

  return summaries;
}

/**
 * @param {Array<string | null>} values
 * @returns {string[]}
 */
function uniqueStrings(values) {
  const result = [];

  for (const value of values) {
    if (value != null && !result.includes(value)) {
      result.push(value);
    }
  }

  return result;
}

/**
 * 读取静态属性名；动态计算键返回 null。
 *
 * @param {object} node MemberExpression
 * @returns {string | null}
 */
function staticPropertyName(node) {
  const property = node?.property;

  if (!property) {
    return null;
  }

  if (!node.computed && t.isIdentifier(property)) {
    return property.name;
  }

  if (!node.computed && t.isPrivateName?.(property)) {
    return `#${property.id.name}`;
  }

  if (node.computed && t.isStringLiteral(property)) {
    return property.value;
  }

  if (node.computed && t.isNumericLiteral(property)) {
    return String(property.value);
  }

  return null;
}

/**
 * 读取对象字面量属性的静态键（用于方法匹配）。
 *
 * @param {object} node ObjectMethod | ObjectProperty
 * @returns {string | null}
 */
function staticPropertyKey(node) {
  const key = node?.key;

  if (!key) {
    return null;
  }

  if (!node.computed && t.isIdentifier(key)) {
    return key.name;
  }

  if (!node.computed && t.isPrivateName?.(key)) {
    return `#${key.id.name}`;
  }

  if (t.isStringLiteral(key)) {
    return key.value;
  }

  if (t.isNumericLiteral(key)) {
    return String(key.value);
  }

  return null;
}

function isFunctionNode(node) {
  return FUNCTION_TYPES.has(node?.type);
}

function isExpressionFunction(node) {
  return (
    node?.type === "FunctionExpression" ||
    node?.type === "ArrowFunctionExpression"
  );
}
