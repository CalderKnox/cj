import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
} from "@cj/core/utils/globals.js";
import type { GlobalTaint } from "@cj/core/utils/globals.js";

import { isScriptGlobalAliasWritten } from "../analysis/indirect-shared.js";
import { evaluateConstant } from "../expression/evaluator.js";
import {
  getStaticPropertyKey,
  isReadUse,
} from "../expression/literal-lookup.js";
import { isPureSmallFunction } from "./expression-purity.js";

/** `resolveInlineFunction` / `resolvePoolMethod` 的统一解析结果。 */
export interface ResolvedFunction {
  readonly binding: Binding | null;
  readonly containerBinding?: Binding;
  readonly functionNode: t.Function;
  readonly functionPath: NodePath<t.Function>;
  readonly params: t.Identifier[];
}

interface InlineOptions {
  readonly allowSelfMutation?: boolean;
}

const taintCache = new WeakMap<t.Node, GlobalTaint>();
const memberWritesCache = new WeakMap<t.Node, Set<string>>();

/**
 * 判断一个 callee Identifier 是否指向一个可以尝试内联的本地函数。
 *
 * 返回 `{ binding, functionNode, functionPath, params }` 或 null。
 *
 * 只接受：
 * - FunctionDeclaration；
 * - const/let/var 绑定到 FunctionExpression / ArrowFunctionExpression；
 * - 非 async / generator；
 * - 参数全部是简单 Identifier（无默认值 / rest / 解构）。
 *
 * `options.allowSelfMutation` 仅供沙箱解码路径使用：允许函数在**自身函数体
 * 内**把自己重赋值为一个新的函数表达式（常见的惰性记忆化 `fn = function...`
 * 形态）。函数体外的任何重赋值仍然拒绝。
 */
export function resolveInlineFunction(
  calleePath: NodePath<t.Identifier>,
  options: InlineOptions = {}
) {
  if (!calleePath.isIdentifier()) {
    return null;
  }

  const binding = calleePath.scope.getBinding(calleePath.node.name);

  if (!binding) {
    return null;
  }

  const programPath = calleePath.scope.getProgramParent().path;
  const taint = programTaint(programPath);

  if (taint.hasDirectEval || taint.hasDynamicCode || taint.hasWith) {
    return null;
  }

  if (isScriptGlobalAliasWritten(binding, programMemberWrites(programPath))) {
    return null;
  }

  if (!binding.constant && !isSelfMemoizing(binding, options)) {
    return null;
  }

  if (binding.path.isFunctionDeclaration()) {
    const functionPath = binding.path;
    const params = identifierParams(functionPath.node);

    if (!params) {
      return null;
    }

    const resolution: ResolvedFunction = {
      binding,
      functionNode: functionPath.node,
      functionPath,
      params,
    };

    return resolution;
  }

  if (binding.path.isVariableDeclarator()) {
    if (!declaratorBindsIdentifier(binding)) {
      return null;
    }

    const initPath = binding.path.get("init");

    if (!initPath.node) {
      return null;
    }

    if (
      !initPath.isFunctionExpression() &&
      !initPath.isArrowFunctionExpression()
    ) {
      return null;
    }

    const params = identifierParams(initPath.node);

    if (!params) {
      return null;
    }

    const resolution: ResolvedFunction = {
      binding,
      functionNode: initPath.node,
      functionPath: initPath,
      params,
    };

    return resolution;
  }

  return null;
}

/** 非 async / generator 且参数全部是互不重复的简单 Identifier 时返回参数列表。 */
function identifierParams(node: t.Function) {
  if (node.async || node.generator) {
    return null;
  }

  const params: t.Identifier[] = [];
  const names = new Set<string>();

  for (const param of node.params) {
    if (!t.isIdentifier(param) || names.has(param.name)) {
      return null;
    }

    names.add(param.name);
    params.push(param);
  }

  return params;
}

/**
 * 解析常量池上的方法调用：`POOL.key(args)`。
 *
 * POOL 必须是“只读常量池”：绑定未重赋值，所有引用都是成员读取
 * （动态键读取允许；写入 / 逃逸 / 解构都拒绝），且目标键是普通数据属性
 * 上的函数表达式 / 箭头函数。
 */
export function resolvePoolMethod(calleePath: NodePath) {
  if (!calleePath.isMemberExpression()) {
    return null;
  }

  const memberNode: t.MemberExpression & { optional?: boolean } =
    calleePath.node;

  if (memberNode.optional) {
    return null;
  }

  const key = getStaticPropertyKey(memberNode);

  if (key == null || key === "__proto__") {
    return null;
  }

  const objectPath = calleePath.get("object");

  if (!objectPath.isIdentifier()) {
    return null;
  }

  const programPath = calleePath.scope.getProgramParent().path;
  const taint = programTaint(programPath);

  if (taint.hasDirectEval || taint.hasDynamicCode || taint.hasWith) {
    return null;
  }

  const binding = objectPath.scope.getBinding(objectPath.node.name);

  if (!binding || !binding.constant) {
    return null;
  }

  if (isScriptGlobalAliasWritten(binding, programMemberWrites(programPath))) {
    return null;
  }

  const declarator = findDeclarator(binding);

  if (!declarator) {
    return null;
  }

  const initPath = declarator.get("init");

  if (!initPath?.isObjectExpression()) {
    return null;
  }

  if (!isReadOnlyPool(binding, initPath)) {
    return null;
  }

  const valuePath = lastPropertyValue(initPath, key);

  if (
    !valuePath ||
    (!valuePath.isFunctionExpression() &&
      !valuePath.isArrowFunctionExpression())
  ) {
    return null;
  }

  const params = identifierParams(valuePath.node);

  if (!params) {
    return null;
  }

  const resolution: ResolvedFunction = {
    binding: null,
    containerBinding: binding,
    functionNode: valuePath.node,
    functionPath: valuePath,
    params,
  };

  return resolution;
}

function programTaint(programPath: NodePath) {
  let taint = taintCache.get(programPath.node);

  if (!taint) {
    // SAFETY: Scope#getProgramParent().path always resolves to the Program path.
    taint = collectGlobalTaint(programPath as NodePath<t.Program>);
    taintCache.set(programPath.node, taint);
  }

  return taint;
}

function programMemberWrites(programPath: NodePath) {
  let writes = memberWritesCache.get(programPath.node);

  if (!writes) {
    // SAFETY: Scope#getProgramParent().path always resolves to the Program path.
    writes = collectGlobalMemberWrites(programPath as NodePath<t.Program>);
    memberWritesCache.set(programPath.node, writes);
  }

  return writes;
}

function isReadOnlyPool(
  binding: Binding,
  initPath: NodePath<t.ObjectExpression>
) {
  for (const reference of binding.referencePaths) {
    if (!reference.node) {
      return false;
    }

    const memberPath = reference.parentPath;

    if (
      !memberPath?.isMemberExpression() ||
      memberPath.node.object !== reference.node ||
      !isReadUse(memberPath)
    ) {
      return false;
    }

    const parent = memberPath.parentPath;

    // `pool.m.call(...)` / `pool.m.bind(...)`：方法逃逸，可能以不同 this 调用。
    if (
      (parent?.isMemberExpression() &&
        parent.node.object === memberPath.node) ||
      (parent?.isOptionalMemberExpression() &&
        parent.node.object === memberPath.node)
    ) {
      return false;
    }

    // 方法值（返回 / 存储 / 比较 / 作为实参等）会逃逸，可能被外部以池
    // 作为 this 调用并改写池；只有原始常量数据属性的只读引用保持允许。
    const key = getStaticPropertyKey(memberPath.node);
    const valuePath = key == null ? null : lastPropertyValue(initPath, key);
    const directCall =
      parent &&
      (parent.isCallExpression() ||
        parent.isNewExpression() ||
        parent.isOptionalCallExpression()) &&
      parent.node.callee === memberPath.node;

    if (!directCall) {
      if (
        parent &&
        (parent.isCallExpression() ||
          parent.isNewExpression() ||
          parent.isOptionalCallExpression() ||
          parent.isTaggedTemplateExpression())
      ) {
        return false;
      }

      if (!isPrimitivePoolDataValue(valuePath)) {
        return false;
      }

      continue;
    }

    if (!isPurePoolMethodValue(valuePath)) {
      return false;
    }

    // 纯方法调用的返回值继续被调用 / 访问成员（例如 `.call(globalThis.P)`）
    // 可能把返回的函数以池为 this 调用，从而改写池。
    if (callResultEscapes(parent)) {
      return false;
    }
  }

  return true;
}

/** 非调用的池成员读取只允许原始常量数据属性（无 getter / 方法逃逸）。 */
function isPrimitivePoolDataValue(
  valuePath: NodePath<t.Expression | t.PatternLike> | null
) {
  if (
    !valuePath ||
    valuePath.isFunctionExpression() ||
    valuePath.isArrowFunctionExpression()
  ) {
    return false;
  }

  return evaluateConstant(valuePath.node).ok;
}

/** 被调调用的结果是否立即作为被调 / 成员对象 / tag 继续使用。 */
function callResultEscapes(callPath: NodePath) {
  const parent = callPath.parentPath;

  if (!parent?.node || !callPath.node) {
    return false;
  }

  const callNode = callPath.node;
  const parentNode = parent.node;

  if (
    t.isMemberExpression(parentNode) ||
    t.isOptionalMemberExpression(parentNode)
  ) {
    return parentNode.object === callNode;
  }

  if (
    t.isCallExpression(parentNode) ||
    t.isOptionalCallExpression(parentNode) ||
    t.isNewExpression(parentNode)
  ) {
    return parentNode.callee === callNode;
  }

  if (t.isTaggedTemplateExpression(parentNode)) {
    return parentNode.tag === callNode;
  }

  return false;
}

/** 被调用的池方法必须只有一条纯表达式 return；`this` / 调用 / 写入都拒绝。
 *  恒等 call-through 方法（`return f(v);`）**不**在此放宽：它会把调用点
 *  实参重新发射成被调，回调可通过闭包/别名改写池，因此池整体只能按
 *  普通非纯方法处理（即拒绝该池）。默认参数 / rest / 解构形参也可能在
 *  调用时执行副作用，因此要求只有互不重复的简单 Identifier 形参。 */
function isPurePoolMethodValue(
  valuePath: NodePath<t.Expression | t.PatternLike> | null
) {
  if (
    !valuePath ||
    (!valuePath.isFunctionExpression() &&
      !valuePath.isArrowFunctionExpression())
  ) {
    return false;
  }

  return isPureSmallFunction(valuePath, valuePath.node);
}

/** 取对象字面量中最后一个静态键的数据属性值；getter/setter/spread 直接拒绝。 */
function lastPropertyValue(
  initPath: NodePath<t.ObjectExpression>,
  key: string
) {
  let found: NodePath<t.Expression | t.PatternLike> | null = null;

  for (const propertyPath of initPath.get("properties")) {
    if (
      !propertyPath.isObjectProperty() ||
      propertyPath.node.computed ||
      propertyPath.node.shorthand
    ) {
      return null;
    }

    const propertyKey = staticKey(propertyPath.node.key);

    if (propertyKey == null || propertyKey === "__proto__") {
      return null;
    }

    if (propertyKey === key) {
      found = propertyPath.get("value");
    }
  }

  return found;
}

function staticKey(key: t.Node) {
  if (t.isIdentifier(key)) {
    return key.name;
  }

  if (t.isStringLiteral(key)) {
    return key.value;
  }

  if (t.isNumericLiteral(key)) {
    return String(key.value);
  }

  return null;
}

function findDeclarator(binding: Binding) {
  const name = binding.identifier?.name;

  if (!name) {
    return null;
  }

  if (binding.path.isVariableDeclarator()) {
    const { id } = binding.path.node;

    return t.isIdentifier(id) && id.name === name ? binding.path : null;
  }

  if (binding.path.isVariableDeclaration()) {
    for (const candidate of binding.path.get("declarations")) {
      const { id } = candidate.node;

      if (t.isIdentifier(id) && id.name === name) {
        return candidate;
      }
    }
  }

  return null;
}

/**
 * 所有重赋值都必须是“在自身函数体内把绑定重新赋值为函数表达式”。
 * 这是惰性记忆化实现的常见形态；函数体外的重赋值仍然拒绝。
 */
function isSelfMemoizing(binding: Binding, options: InlineOptions) {
  return options.allowSelfMutation === true && isSelfMemoizingBinding(binding);
}

/**
 * 绑定的所有重赋值是否都是“在自身函数体内把自己重赋值为函数表达式”。
 *
 * 导出给重放规划器使用：这类绑定可以出现在依赖闭包里，但只允许沙箱内
 * 的写入（运行的是副本）。
 */
export function isSelfMemoizingBinding(binding: Binding) {
  const functionNode = functionNodeOf(binding);
  const violations = binding.constantViolations ?? [];

  if (!functionNode || violations.length === 0) {
    return false;
  }

  return violations.every((violation) => {
    if (
      !violation.isAssignmentExpression() ||
      violation.node.operator !== "="
    ) {
      return false;
    }

    const { left, right } = violation.node;

    return (
      t.isIdentifier(left, { name: binding.identifier.name }) &&
      (t.isFunctionExpression(right) || t.isArrowFunctionExpression(right)) &&
      !right.async &&
      !right.generator &&
      isInsideNode(violation.node, functionNode)
    );
  });
}

function functionNodeOf(binding: Binding) {
  if (binding.path.isFunctionDeclaration()) {
    return binding.path.node;
  }

  if (
    binding.path.isVariableDeclarator() &&
    declaratorBindsIdentifier(binding)
  ) {
    const { init } = binding.path.node;

    if (t.isFunctionExpression(init) || t.isArrowFunctionExpression(init)) {
      return init;
    }
  }

  return null;
}

/** VariableDeclarator 必须用简单 Identifier 绑定当前 binding（非解构）。 */
function declaratorBindsIdentifier(binding: Binding) {
  const bindingPath = binding.path;

  if (!bindingPath.isVariableDeclarator()) {
    return false;
  }

  const { id } = bindingPath.node;
  const name = binding.identifier?.name;

  return Boolean(name && t.isIdentifier(id) && id.name === name);
}

function isInsideNode(node: t.Node, ancestor: t.Node) {
  return (
    typeof node.start === "number" &&
    typeof ancestor.start === "number" &&
    typeof node.end === "number" &&
    typeof ancestor.end === "number" &&
    node.start >= ancestor.start &&
    node.end <= ancestor.end
  );
}
