import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import { isCjsExportTarget, isGlobalMemberTarget } from "./contract-targets.js";
import type { ContractExportCallTarget } from "./contract-targets.js";
import type {
  InternalBindingPermission,
  InternalBindingSafety,
} from "./contract-types.js";

type SafetyFlag = keyof InternalBindingSafety;

/** 写目标 / 导出调用分析使用的标记回调集合。 */
export interface ExportCallMarks {
  markExportedExpression: (nodePath: NodePath | null | undefined) => void;
  markReferencesExported: (nodePath: NodePath | null | undefined) => void;
  markReferences: (
    nodePath: NodePath | null | undefined,
    flag: SafetyFlag
  ) => void;
}

/** 调用实参 NodePath 列表。 */
export type ExportCallArguments = readonly (NodePath | null | undefined)[];

/** 收集计划中新增（且非删除）的内部绑定名。 */
export function addedInternalBindingNames(
  plan: Map<string, InternalBindingPermission> | null
) {
  const added = new Set<string>();
  for (const [name, permission] of plan ?? []) {
    if (permission.added && !permission.removed) {
      added.add(name);
    }
  }
  return added;
}

/** 局部绑定是否只别名到计划新增的内部绑定（避免把生成的模块别名误判为导出）。 */
export function isLocalAddedAlias(
  binding: Binding,
  aliasNames: readonly string[],
  addedNames: ReadonlySet<string>
) {
  return (
    !binding.scope.path.isProgram() &&
    aliasNames.length > 0 &&
    aliasNames.every((aliasName) => addedNames.has(aliasName))
  );
}

/** 提取 `.call` / `.apply` 包装调用的实际参数；无法静态展开时返回 null。 */
export function wrappedCallArguments(
  method: string | null,
  args: ExportCallArguments
) {
  if (method === "call") {
    return args.slice(1);
  }
  if (method !== "apply") {
    return null;
  }
  const list = args[1];
  if (!list?.isArrayExpression()) {
    return null;
  }
  const elements = list.get("elements");
  if (elements.some((element) => !element || element.isSpreadElement())) {
    return null;
  }
  // SAFETY: the guard above rejects null and spread elements.
  return elements as ExportCallArguments;
}

/** 按导出 / 宿主观察两侧标记调用值参数与键参数。 */
export function markExportCallSides(
  values: ExportCallArguments,
  keys: ExportCallArguments,
  exported: boolean,
  hostObserved: boolean,
  marks: ExportCallMarks
) {
  for (const valuePath of values) {
    if (exported) {
      marks.markExportedExpression(valuePath);
    }
    if (hostObserved) {
      marks.markReferences(valuePath, "hostObserved");
    }
  }
  for (const keyPath of keys) {
    if (exported) {
      marks.markReferencesExported(keyPath);
    }
    if (hostObserved) {
      marks.markReferences(keyPath, "hostObserved");
    }
  }
}

function markResolvedObjectExportCall(
  method: string,
  args: ExportCallArguments,
  cjsTarget: boolean,
  globalTarget: boolean,
  marks: ExportCallMarks
) {
  if (method === "defineProperty" || method === "defineProperties") {
    markExportCallSides(
      [args[method === "defineProperty" ? 2 : 1]],
      [args[1]],
      cjsTarget,
      globalTarget,
      marks
    );
  } else if (method === "assign") {
    markExportCallSides(args.slice(1), [], cjsTarget, globalTarget, marks);
  }
}

/** 标记经反射方法别名解析出的导出 / 宿主观察调用。 */
export function markResolvedExportCalls(
  targets: readonly ContractExportCallTarget[],
  args: ExportCallArguments,
  cjsTarget: boolean,
  globalTarget: boolean,
  marks: ExportCallMarks
) {
  for (const target of targets) {
    if (target.property === null) {
      markExportCallSides(args, [], cjsTarget, globalTarget, marks);
    } else if (target.object === "Object") {
      markResolvedObjectExportCall(
        target.property,
        args,
        cjsTarget,
        globalTarget,
        marks
      );
    } else if (
      target.property === "set" ||
      target.property === "defineProperty"
    ) {
      markExportCallSides([args[2]], [args[1]], cjsTarget, globalTarget, marks);
    }
  }
}

function assignmentTargetExpressions(node: t.Node, out: t.Node[] = []) {
  if (t.isVariableDeclaration(node)) {
    return out;
  }
  if (t.isAssignmentPattern(node)) {
    return assignmentTargetExpressions(node.left, out);
  }
  if (t.isRestElement(node)) {
    return assignmentTargetExpressions(node.argument, out);
  }
  if (t.isArrayPattern(node)) {
    for (const element of node.elements) {
      if (element) {
        assignmentTargetExpressions(element, out);
      }
    }
    return out;
  }
  if (t.isObjectPattern(node)) {
    for (const property of node.properties) {
      if (t.isRestElement(property)) {
        assignmentTargetExpressions(property.argument, out);
      } else if (t.isObjectProperty(property)) {
        assignmentTargetExpressions(property.value, out);
      }
    }
    return out;
  }
  out.push(node);
  return out;
}

/** 标记赋值 / 循环写入目标触及导出或全局成员时传递的值引用。 */
export function markWriteTargets(
  targetPath: NodePath,
  valuePaths: readonly (NodePath | null | undefined)[],
  contextPath: NodePath,
  marks: ExportCallMarks
) {
  const targetNode = targetPath.node;
  if (!targetNode || t.isVariableDeclaration(targetNode)) {
    return;
  }
  const leaves = assignmentTargetExpressions(targetNode);
  const exported = leaves.some((leaf) =>
    isCjsExportTarget(leaf, contextPath.scope)
  );
  const hostObserved = leaves.some((leaf) =>
    isGlobalMemberTarget(leaf, contextPath)
  );
  if (!exported && !hostObserved) {
    return;
  }
  for (const valuePath of valuePaths) {
    if (exported) {
      marks.markExportedExpression(valuePath);
    }
    if (hostObserved) {
      marks.markReferences(valuePath, "hostObserved");
    }
  }
  if (!targetPath.isIdentifier()) {
    if (exported) {
      marks.markReferencesExported(targetPath);
    }
    if (hostObserved) {
      marks.markReferences(targetPath, "hostObserved");
    }
  }
}

/** 标记赋值表达式左右两侧的导出 / 宿主观察风险。 */
export function markAssignmentSafety(
  path: NodePath<t.AssignmentExpression>,
  marks: ExportCallMarks
) {
  // 把导出对象赋给本地别名并不导出该别名自身；只有通过成员写入
  // （如 `e.x = secret`）才让别名引用的内部绑定变为宿主可观察。
  markWriteTargets(path.get("left"), [path.get("right")], path, marks);
}
