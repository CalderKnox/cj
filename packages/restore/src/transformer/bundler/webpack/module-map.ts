import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { isWritePosition } from "@cj/core/shared/ast-predicates.js";

import { factoryRefusal, staticMemberName } from "../factory-graph.js";
import { CACHE_NAMES, MODULE_MAP_NAME } from "./constants.js";
import { isDescendantPath, isFunctionNode } from "./guards.js";

/** Located static module map plus its owning binding. */
export interface ModuleMapResult {
  readonly ok: true;
  readonly mapPath: NodePath<t.ObjectExpression>;
  readonly mapBinding: Binding;
  readonly mapName: string;
  readonly statementNode: t.Statement | null;
}

/** Located module cache object plus its owning binding. */
export interface CacheResult {
  readonly ok: true;
  readonly cacheBinding: Binding;
  readonly statementNode: t.Statement;
}

interface ObjectRecord {
  readonly path: NodePath<t.ObjectExpression>;
  readonly binding: Binding;
  readonly name: string;
  readonly inRequire: boolean;
  readonly hasFactory: boolean;
  readonly statementNode: t.Statement;
}

interface ValidationSuccess {
  readonly ok: true;
}

/**
 * 定位模块表：Form A 是 wrapper 的唯一参数（实参对象字面量）；
 * Form B 是 wrapper 体内被 require 引用、且值含函数属性的对象字面量。
 */
export function resolveModuleMap({
  wrapperPath,
  callPath,
  requirePath,
}: {
  readonly wrapperPath: NodePath<t.Function>;
  readonly callPath: NodePath<t.CallExpression>;
  readonly requirePath: NodePath;
}) {
  const params = wrapperPath.node.params;

  if (params.length === 1) {
    const parameter = params[0];

    if (!parameter || !t.isIdentifier(parameter)) {
      return refusal(
        "unsupported-runtime",
        "module-map-binding",
        "wrapper 模块表参数绑定无法解析"
      );
    }

    const argumentPaths = callPath.get("arguments");
    const mapPath = argumentPaths[0];

    if (!mapPath?.isObjectExpression()) {
      return refusal(
        "host-module",
        "wrapper-host-argument",
        "wrapper 实参不是静态模块表对象字面量"
      );
    }

    const mapBinding = wrapperPath.scope.getBinding(parameter.name);

    if (!mapBinding) {
      return refusal(
        "unsupported-runtime",
        "module-map-binding",
        "wrapper 模块表参数绑定无法解析"
      );
    }

    const validation = validateMapReferences(
      mapBinding,
      parameter.name,
      requirePath
    );

    if (!validation.ok) {
      return validation;
    }

    const result: ModuleMapResult = {
      ok: true,
      mapPath,
      mapBinding,
      mapName: parameter.name,
      statementNode: null,
    };

    return result;
  }

  const records = collectObjectRecords(
    wrapperBodyPaths(wrapperPath),
    requirePath
  );
  const mapRecords = records.filter(
    (record) => record.inRequire && record.hasFactory
  );
  let mapRecord = mapRecords.find((record) => record.name === MODULE_MAP_NAME);

  if (!mapRecord && mapRecords.length === 1) {
    mapRecord = mapRecords[0];
  }

  if (!mapRecord) {
    return refusal(
      "unsupported-runtime",
      mapRecords.length === 0 ? "module-map-missing" : "module-map-ambiguous",
      "无法唯一定位静态模块表"
    );
  }

  const validation = validateMapReferences(
    mapRecord.binding,
    mapRecord.name,
    requirePath
  );

  if (!validation.ok) {
    return validation;
  }

  const result: ModuleMapResult = {
    ok: true,
    mapPath: mapRecord.path,
    mapBinding: mapRecord.binding,
    mapName: mapRecord.name,
    statementNode: mapRecord.statementNode,
  };

  return result;
}

/** 定位缓存对象：被 require 引用、不含函数 factory 的对象字面量。 */
export function resolveCache({
  wrapperPath,
  requirePath,
  mapPath,
}: {
  readonly wrapperPath: NodePath<t.Function>;
  readonly requirePath: NodePath;
  readonly mapPath: NodePath<t.ObjectExpression>;
}) {
  const records = collectObjectRecords(
    wrapperBodyPaths(wrapperPath),
    requirePath
  );
  const cacheRecords = records.filter(
    (record) =>
      record.inRequire &&
      !record.hasFactory &&
      record.path.node !== mapPath.node
  );
  let cacheRecord = cacheRecords.find((record) => CACHE_NAMES.has(record.name));

  if (!cacheRecord) {
    cacheRecord = cacheRecords.find(
      (record) => record.path.node.properties.length === 0
    );
  }

  if (!cacheRecord) {
    return refusal(
      "unsupported-runtime",
      "runtime-cache",
      "未找到 webpack module cache"
    );
  }

  const result: CacheResult = {
    ok: true,
    cacheBinding: cacheRecord.binding,
    statementNode: cacheRecord.statementNode,
  };

  return result;
}

function collectObjectRecords(
  bodyPaths: readonly NodePath[],
  requirePath: NodePath
) {
  const records: ObjectRecord[] = [];

  for (const statementPath of bodyPaths) {
    if (!statementPath.isVariableDeclaration()) {
      continue;
    }

    // 多声明符可能夹带未证明的副作用 declarator；整条语句会被解包丢弃，
    // 因此只接受单一 declarator 的对象声明。
    if (statementPath.node.declarations.length !== 1) {
      continue;
    }

    for (const declaratorPath of statementPath.get("declarations")) {
      const initPath = declaratorPath.get("init");

      if (!initPath?.isObjectExpression()) {
        continue;
      }

      if (!t.isIdentifier(declaratorPath.node.id)) {
        continue;
      }

      const name = declaratorPath.node.id.name;
      const binding = declaratorPath.scope.getBinding(name);

      if (!binding) {
        continue;
      }

      const inRequire = binding.referencePaths.some((reference) =>
        isDescendantPath(reference, requirePath)
      );
      const hasFactory = initPath.node.properties.some(
        (property) =>
          t.isObjectProperty(property) && isFunctionNode(property.value)
      );

      records.push({
        path: initPath,
        binding,
        name,
        inRequire,
        hasFactory,
        statementNode: statementPath.node,
      });
    }
  }

  return records;
}

/** 模块表只能被 require 作为成员对象读取；任何写入 / 别名 / 逃逸都拒绝。 */
function validateMapReferences(
  binding: Binding,
  mapName: string,
  requirePath: NodePath
) {
  if (!binding.constant) {
    return refusal(
      "module-table-mutation",
      "table-reassigned",
      `模块表 ${mapName} 被重新赋值`
    );
  }

  for (const reference of binding.referencePaths) {
    const memberPath = reference.parentPath;

    if (
      memberPath?.isMemberExpression() &&
      memberPath.node.object === reference.node
    ) {
      if (isWritePosition(outermostMember(memberPath))) {
        return refusal(
          "module-table-mutation",
          "table-write",
          `模块表 ${mapName} 被运行时改写`
        );
      }

      if (!isDescendantPath(reference, requirePath)) {
        return refusal(
          "module-table-mutation",
          "table-escaped",
          `模块表 ${mapName} 在 require 之外被访问`
        );
      }

      continue;
    }

    if (isDefinePropertyTarget(reference)) {
      return refusal(
        "module-table-mutation",
        "table-define-property",
        `模块表 ${mapName} 被 Object.defineProperty 改写`
      );
    }

    return refusal(
      "module-table-mutation",
      "table-alias",
      `模块表 ${mapName} 被别名或作为值逃逸`
    );
  }

  const result: ValidationSuccess = { ok: true };

  return result;
}

function outermostMember(path: NodePath<t.MemberExpression>) {
  let current = path;

  while (
    current.parentPath?.isMemberExpression() &&
    current.parentPath.node.object === current.node
  ) {
    current = current.parentPath;
  }

  return current;
}

function isDefinePropertyTarget(reference: NodePath) {
  const callPath = reference.parentPath;

  if (!callPath?.isCallExpression()) {
    return false;
  }

  if (
    !callPath.node.arguments.some((argument) => argument === reference.node)
  ) {
    return false;
  }

  const { callee } = callPath.node;

  return Boolean(
    t.isMemberExpression(callee) &&
    staticMemberName(callee) === "defineProperty" &&
    t.isIdentifier(callee.object, { name: "Object" }) &&
    !callPath.scope.getBinding("Object")
  );
}

function refusal(...args: Parameters<typeof factoryRefusal>) {
  return factoryRefusal(...args);
}

function wrapperBodyPaths(wrapperPath: NodePath<t.Function>) {
  // SAFETY: webpack wrappers are function expressions with BlockStatement bodies.
  return wrapperPath.get("body.body") as NodePath[];
}
