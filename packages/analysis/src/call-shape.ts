import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import { mayBeObject, staticKeyOf } from "./op-ast.js";
import { accessPathOf } from "./op-symbol.js";
import type { BindingTable } from "./op-symbol.js";

/** 可表示调用的 Babel 节点。 */
export type CallNode =
  | t.CallExpression
  | t.NewExpression
  | t.OptionalCallExpression;

const CALL_TYPES = new Set([
  "CallExpression",
  "NewExpression",
  "OptionalCallExpression",
]);

type IsCallNode = (node: t.Node | null | undefined) => node is CallNode;

// SAFETY: the set contains exactly the three Babel call-node discriminants.
const isCallNode = ((node: t.Node | null | undefined) =>
  Boolean(node && CALL_TYPES.has(node.type))) as IsCallNode;

/** callee 的形态分类。 */
export type CalleeKind =
  | "identifier"
  | "member"
  | "optional-member"
  | "super"
  | "expression";

/** 实参的形态分类。 */
export type ArgumentKind = "spread" | "value";

/** 调用点投影出的被调身份。 */
export interface CalleeIdentity {
  form: "call" | "new" | "optional-call";
  computed: boolean;
  optional: boolean;
  optionalMember: boolean;
  receiverPath: string | null;
  keyMayBeObject: boolean;
  argumentPaths: (string | null)[];
  argumentKinds: ArgumentKind[];
  calleeKind: CalleeKind;
  name: string | null;
  patternName: string | null;
  bindingKey: string | null;
  accessPath: string | null;
  property: string | null;
  targetName: string | null;
}

/** 唯一的调用节点判定。 */
export { isCallNode };

type TargetNameOf = (callee: t.Node | null | undefined) => string | null;

/** 静态 callee 名，仅用于观测 / 报告，不解析绑定。 */
export const targetNameOf: TargetNameOf = (callee) => {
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
};

/** 把调用点投影成被调身份。 */
export function calleeIdentityOf(
  node: CallNode,
  path: NodePath<CallNode> | null,
  table: BindingTable
) {
  const callee = node.callee;
  const calleePath = path?.get("callee") ?? null;
  const argumentPaths = path?.get("arguments") ?? [];
  const argumentNodes = node.arguments;

  const form =
    node.type === "NewExpression"
      ? "new"
      : node.type === "OptionalCallExpression"
        ? "optional-call"
        : "call";
  const common: Omit<
    CalleeIdentity,
    | "calleeKind"
    | "name"
    | "patternName"
    | "bindingKey"
    | "accessPath"
    | "property"
    | "targetName"
  > = {
    form,
    computed: false,
    optional: node.type === "OptionalCallExpression",
    optionalMember: false,
    receiverPath: null,
    keyMayBeObject: false,
    argumentPaths: argumentNodes.map((argument, index) => {
      const argumentPath = argumentPaths[index] ?? null;

      if (argument?.type === "SpreadElement") {
        return accessPathOf(argumentPath?.get("argument") ?? null, table);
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
      calleeKind: "identifier" as const,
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
        ? ("optional-member" as const)
        : ("member" as const),
      computed: Boolean(callee.computed),
      optional:
        node.type === "OptionalCallExpression" ||
        t.isOptionalMemberExpression(callee),
      optionalMember: t.isOptionalMemberExpression(callee),
      name: property,
      patternName: staticKeyOf(callee.property, callee.computed, "pattern"),
      bindingKey: null,
      accessPath: accessPathOf(calleePath, table),
      receiverPath: accessPathOf(calleePath?.get("object") ?? null, table),
      property,
      keyMayBeObject: Boolean(callee.computed) && mayBeObject(callee.property),
      targetName: targetNameOf(callee),
    };
  }

  if (t.isSuper(callee)) {
    return {
      ...common,
      calleeKind: "super" as const,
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
    calleeKind: "expression" as const,
    name: null,
    patternName: null,
    bindingKey: null,
    accessPath: null,
    property: null,
    targetName: targetNameOf(callee),
  };
}

/** 生成与 references 调用记录逐字段一致的 call site。 */
export function callSiteOf(
  path: NodePath<CallNode>,
  table: BindingTable,
  nodeId: number
) {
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
