import * as t from "@babel/types";

import { mayBeObject, staticKeyOf } from "./op-ast.js";
import { accessPathOf } from "./op-symbol.js";

const CALL_TYPES = new Set([
  "CallExpression",
  "NewExpression",
  "OptionalCallExpression",
]);

/** 调用形状的唯一读取者：调用类型、被调身份、目标名与参数路径。 */

/** 唯一的调用节点判定。 */
export function isCallNode(node) {
  return CALL_TYPES.has(node?.type);
}

/** 静态 callee 名，仅用于观测 / 报告，不解析绑定。 */
export function targetNameOf(callee) {
  if (!callee) {
    return null;
  }

  if (t.isIdentifier(callee)) {
    return callee.name;
  }

  if (t.isSuper(callee)) {
    return "super";
  }

  if (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) {
    const base = targetNameOf(callee.object);
    const property = staticKeyOf(callee.property, callee.computed, "reference");

    if (property == null) {
      return base;
    }

    return base ? `${base}.${property}` : property;
  }

  if (t.isCallExpression(callee) || t.isOptionalCallExpression(callee)) {
    return targetNameOf(callee.callee);
  }

  return null;
}

/** 把调用点投影成被调身份。 */
export function calleeIdentityOf(node, path, table) {
  const callee = node?.callee ?? null;
  const calleePath = path?.get?.("callee") ?? null;
  const argumentPaths = path?.get?.("arguments") ?? [];
  const argumentNodes = node?.arguments ?? [];

  const form =
    node?.type === "NewExpression"
      ? "new"
      : node?.type === "OptionalCallExpression" || node?.optional === true
        ? "optional-call"
        : "call";

  const common = {
    form,
    computed: false,
    optional:
      Boolean(node?.optional) || node?.type === "OptionalCallExpression",
    optionalMember: false,
    receiverPath: null,
    keyMayBeObject: false,
    argumentPaths: argumentNodes.map((argument, index) => {
      const argumentPath = argumentPaths[index] ?? null;

      if (argument?.type === "SpreadElement") {
        return accessPathOf(argumentPath?.get?.("argument") ?? null, table);
      }

      return accessPathOf(argumentPath, table);
    }),
    argumentKinds: argumentNodes.map((argument) =>
      argument?.type === "SpreadElement" ? "spread" : "value"
    ),
  };

  if (t.isIdentifier(callee)) {
    const binding = calleePath?.scope.getBinding(callee.name) ?? null;
    const bindingKey = table.keyOf(binding, callee.name);

    return {
      ...common,
      calleeKind: "identifier",
      name: callee.name,
      patternName: callee.name,
      bindingKey,
      accessPath: binding
        ? `${callee.name}#${bindingKey}`
        : `global:${callee.name}`,
      property: null,
      targetName: targetNameOf(callee),
    };
  }

  if (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) {
    const property = staticKeyOf(callee.property, callee.computed, "reference");

    return {
      ...common,
      calleeKind: t.isOptionalMemberExpression(callee)
        ? "optional-member"
        : "member",
      computed: Boolean(callee.computed),
      optional:
        Boolean(node?.optional) ||
        node?.type === "OptionalCallExpression" ||
        Boolean(callee.optional),
      optionalMember:
        Boolean(callee.optional) || t.isOptionalMemberExpression(callee),
      name: property,
      patternName: staticKeyOf(callee.property, callee.computed, "pattern"),
      bindingKey: null,
      accessPath: accessPathOf(calleePath, table),
      receiverPath: accessPathOf(calleePath?.get?.("object") ?? null, table),
      property,
      keyMayBeObject: Boolean(callee.computed) && mayBeObject(callee.property),
      targetName: targetNameOf(callee),
    };
  }

  if (t.isSuper(callee)) {
    return {
      ...common,
      calleeKind: "super",
      name: null,
      patternName: null,
      bindingKey: null,
      accessPath: null,
      property: null,
      targetName: "super",
    };
  }

  return {
    ...common,
    calleeKind: "expression",
    name: null,
    patternName: null,
    bindingKey: null,
    accessPath: null,
    property: null,
    targetName: targetNameOf(callee),
  };
}

/**
 * 生成与 references 调用记录逐字段一致的 call site。
 *
 * @param {import("@babel/traverse").NodePath} path CallExpression NodePath
 * @param {{ keyOf: (binding: object | null, name: string) => string }} table
 * @param {number} nodeId
 * @returns {object}
 */
export function callSiteOf(path, table, nodeId) {
  const { node } = path;
  const callee = calleeIdentityOf(node, path, table);

  return {
    nodeId,
    name: callee.name,
    bindingKey: callee.bindingKey,
    accessPath: callee.accessPath,
    argumentAccessPaths: callee.argumentPaths,
    node,
    path,
    loc: node.loc ?? null,
  };
}
