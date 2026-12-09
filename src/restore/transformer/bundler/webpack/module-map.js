import * as t from "@babel/types";

import { isWritePosition } from "../../../../shared/ast-predicates.js";
import { factoryRefusal, staticMemberName } from "../factory-graph.js";
import { CACHE_NAMES, MODULE_MAP_NAME } from "./constants.js";
import { isDescendantPath, isFunctionNode } from "./guards.js";

/**
 * 定位模块表：Form A 是 wrapper 的唯一参数（实参对象字面量）；
 * Form B 是 wrapper 体内被 require 引用、且值含函数属性的对象字面量。
 */
export function resolveModuleMap({ wrapperPath, callPath, requirePath }) {
  const params = wrapperPath.node.params;

  if (params.length === 1) {
    const argumentPaths = callPath.get("arguments");
    const mapPath = argumentPaths[0];

    if (!mapPath?.isObjectExpression()) {
      return factoryRefusal(
        "host-module",
        "wrapper-host-argument",
        "wrapper 实参不是静态模块表对象字面量"
      );
    }

    const mapBinding = wrapperPath.scope.getBinding(params[0].name);

    if (!mapBinding) {
      return factoryRefusal(
        "unsupported-runtime",
        "module-map-binding",
        "wrapper 模块表参数绑定无法解析"
      );
    }

    const validation = validateMapReferences(
      mapBinding,
      params[0].name,
      requirePath
    );

    if (!validation.ok) {
      return validation;
    }

    return {
      ok: true,
      mapPath,
      mapBinding,
      mapName: params[0].name,
      statementNode: null,
    };
  }

  const records = collectObjectRecords(
    wrapperPath.get("body.body"),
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
    return factoryRefusal(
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

  return {
    ok: true,
    mapPath: mapRecord.path,
    mapBinding: mapRecord.binding,
    mapName: mapRecord.name,
    statementNode: mapRecord.statementNode,
  };
}

/** 定位缓存对象：被 require 引用、不含函数 factory 的对象字面量。 */
export function resolveCache({ wrapperPath, requirePath, mapPath }) {
  const records = collectObjectRecords(
    wrapperPath.get("body.body"),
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
    return factoryRefusal(
      "unsupported-runtime",
      "runtime-cache",
      "未找到 webpack module cache"
    );
  }

  return {
    ok: true,
    cacheBinding: cacheRecord.binding,
    statementNode: cacheRecord.statementNode,
  };
}

function collectObjectRecords(bodyPaths, requirePath) {
  const records = [];

  for (const statementPath of bodyPaths) {
    if (!statementPath.isVariableDeclaration()) {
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
function validateMapReferences(binding, mapName, requirePath) {
  if (!binding.constant) {
    return factoryRefusal(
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
      if (isWritePosition(memberPath)) {
        return factoryRefusal(
          "module-table-mutation",
          "table-write",
          `模块表 ${mapName} 被运行时改写`
        );
      }

      if (!isDescendantPath(reference, requirePath)) {
        return factoryRefusal(
          "module-table-mutation",
          "table-escaped",
          `模块表 ${mapName} 在 require 之外被访问`
        );
      }

      continue;
    }

    if (isDefinePropertyTarget(reference)) {
      return factoryRefusal(
        "module-table-mutation",
        "table-define-property",
        `模块表 ${mapName} 被 Object.defineProperty 改写`
      );
    }

    return factoryRefusal(
      "module-table-mutation",
      "table-alias",
      `模块表 ${mapName} 被别名或作为值逃逸`
    );
  }

  return { ok: true };
}

function isDefinePropertyTarget(reference) {
  const callPath = reference.parentPath;

  if (!callPath?.isCallExpression()) {
    return false;
  }

  if (!callPath.node.arguments.includes(reference.node)) {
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
