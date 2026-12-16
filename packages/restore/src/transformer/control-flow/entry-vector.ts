import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import {
  GLOBAL_MEMBER_WILDCARD,
  isGlobalObjectExpression,
  staticMemberName,
} from "@cj/core/utils/globals-dynamic-code.js";
import { findDeclarator, functionPathOfBinding } from "@cj/core/utils/scope.js";

import { resolveConstantArray } from "../expression/constant-array.js";
import { isInitializedBeforeRead } from "../inline/binding-initialization.js";
import { safeLiteralTableForBinding } from "../reference/table-analysis.js";
import {
  isReassignedConstBinding,
  isScriptGlobalVarBinding,
} from "./state-usage.js";

const MAX_VALIDATION_DEPTH = 16;

/** 入口向量解析需要的全局写入事实与读取位置。 */
export interface EntryVectorGuard {
  memberWrites?: ReadonlySet<string> | null;
  readPath: NodePath;
}

/**
 * 带安全校验的 `resolveConstantArray`。
 *
 * `resolveConstantArray` 会沿 `slice` 表 / helper 追踪绑定，但只检查
 * `safeLiteralTableForBinding`；脚本全局绑定可通过全局对象被写入、或初始化
 * 晚于调用点，因此这里在解析前按同一结构先校验所有会被跟随的绑定。
 */
export function resolveGuardedConstantArray(
  path: NodePath<t.Node | null> | null | undefined,
  guard: EntryVectorGuard
) {
  if (!path?.node) {
    return null;
  }

  try {
    const programPath = guard.readPath.findParent((candidate) =>
      candidate.isProgram()
    );

    if (!programPath?.isProgram()) {
      return null;
    }

    const stack = new Set<Binding>();
    const valid = validateConstantArray(path, guard, programPath, stack, 0);

    return valid ? resolveConstantArray(path) : null;
  } catch {
    // `resolveConstantArray` 可基于静态字面量调用宿主 `slice`；参数有副作用
    // 或类型非法（如 BigInt）时可能抛错，必须 fail-closed 返回 null。
    return null;
  }
}

type ValidateConstantArray = (
  path: NodePath<t.Node | null>,
  guard: EntryVectorGuard,
  programPath: NodePath<t.Program>,
  stack: Set<Binding>,
  depth: number
) => boolean;

const validateConstantArray: ValidateConstantArray = (
  path,
  guard,
  programPath,
  stack,
  depth
) => {
  if (!path?.node || depth > MAX_VALIDATION_DEPTH) {
    return false;
  }

  if (path.isArrayExpression()) {
    return validateArrayElements(path, guard, programPath, stack, depth);
  }

  if (path.isIdentifier()) {
    return validateIdentifierArray(path, guard, programPath, stack, depth);
  }

  return false;
};

function validateArrayElements(
  path: NodePath<t.ArrayExpression>,
  guard: EntryVectorGuard,
  programPath: NodePath<t.Program>,
  stack: Set<Binding>,
  depth: number
) {
  for (const elementPath of path.get("elements")) {
    if (!elementPath?.node) {
      return false;
    }

    if (elementPath.isSpreadElement()) {
      if (
        !validateSpreadElement(
          elementPath.get("argument"),
          guard,
          programPath,
          stack,
          depth
        )
      ) {
        return false;
      }
    } else if (
      elementPath.isArrayExpression() &&
      !validateConstantArray(elementPath, guard, programPath, stack, depth + 1)
    ) {
      return false;
    }
  }

  return true;
}

function validateSpreadElement(
  path: NodePath<t.Node | null>,
  guard: EntryVectorGuard,
  programPath: NodePath<t.Program>,
  stack: Set<Binding>,
  depth: number
) {
  if (!path?.node) {
    return false;
  }

  if (path.isArrayExpression()) {
    return validateConstantArray(path, guard, programPath, stack, depth + 1);
  }

  if (path.isIdentifier()) {
    return validateIdentifierArray(path, guard, programPath, stack, depth);
  }

  if (path.isCallExpression()) {
    return validateSliceCall(path, guard, programPath, stack, depth);
  }

  return false;
}

type ValidateIdentifierArray = (
  path: NodePath<t.Identifier>,
  guard: EntryVectorGuard,
  programPath: NodePath<t.Program>,
  stack: Set<Binding>,
  depth: number
) => boolean;

const validateIdentifierArray: ValidateIdentifierArray = (
  path,
  guard,
  programPath,
  stack,
  depth
) => {
  const binding = path.scope.getBinding(path.node.name);

  if (!binding || !binding.constant || stack.has(binding)) {
    return false;
  }

  const declarator = findDeclarator(binding);

  if (!declarator) {
    return false;
  }

  const initPath = declarator.get("init");

  if (!initPath?.isArrayExpression()) {
    return false;
  }

  const safe = safeLiteralTableForBinding(binding);

  if (!safe) {
    return false;
  }

  stack.add(binding);

  try {
    return (
      validateTableBindings(binding, safe.bindings, guard, programPath) &&
      validateConstantArray(initPath, guard, programPath, stack, depth + 1)
    );
  } finally {
    stack.delete(binding);
  }
};

function validateTableBindings(
  root: Binding,
  chain: ReadonlySet<Binding>,
  guard: EntryVectorGuard,
  programPath: NodePath<t.Program>
) {
  const bindings = new Set<Binding>(chain);
  bindings.add(root);

  for (const binding of bindings) {
    if (!binding.constant || isReassignedConstBinding(binding)) {
      return false;
    }

    if (!isInitializedBeforeRead(binding, guard.readPath)) {
      return false;
    }

    const name = binding.identifier?.name;

    if (!name) {
      return false;
    }

    if (
      isScriptGlobalVarBinding(binding) &&
      (isGloballyWritten(name, guard.memberWrites) ||
        hasGlobalObjectMemberReference(programPath, name))
    ) {
      return false;
    }
  }

  return true;
}

function validateSliceCall(
  callPath: NodePath<t.CallExpression>,
  guard: EntryVectorGuard,
  programPath: NodePath<t.Program>,
  stack: Set<Binding>,
  depth: number
) {
  const calleePath = callPath.get("callee");

  if (!calleePath?.node) {
    return false;
  }

  if (calleePath.isMemberExpression()) {
    if (!isSliceMember(calleePath)) {
      return false;
    }

    return validateConstantArray(
      calleePath.get("object"),
      guard,
      programPath,
      stack,
      depth + 1
    );
  }

  if (!calleePath.isIdentifier()) {
    return false;
  }

  const binding = callPath.scope.getBinding(calleePath.node.name);

  if (!binding || !binding.constant || stack.has(binding)) {
    return false;
  }

  const functionPath = functionPathOfBinding(binding);

  if (!functionPath) {
    return false;
  }

  const { node } = functionPath;

  if (
    node.async ||
    node.generator ||
    !validateHelperBinding(binding, guard, programPath)
  ) {
    return false;
  }

  const returnPath = singleReturnCallPath(functionPath);

  if (!returnPath) {
    return false;
  }

  const returnCalleePath = returnPath.get("callee");

  if (
    !returnCalleePath.isMemberExpression() ||
    !isSliceMember(returnCalleePath)
  ) {
    return false;
  }

  stack.add(binding);

  try {
    return validateConstantArray(
      returnCalleePath.get("object"),
      guard,
      programPath,
      stack,
      depth + 1
    );
  } finally {
    stack.delete(binding);
  }
}

function singleReturnCallPath(functionPath: NodePath<t.Function>) {
  const { body } = functionPath.node;

  if (!t.isBlockStatement(body) || body.body.length !== 1) {
    return null;
  }

  const [statement] = body.body;

  if (!t.isReturnStatement(statement)) {
    return null;
  }

  const returnPath = functionPath.get("body.body.0.argument");

  return returnPath?.isCallExpression() ? returnPath : null;
}

function validateHelperBinding(
  binding: Binding,
  guard: EntryVectorGuard,
  programPath: NodePath<t.Program>
) {
  if (!binding.constant || isReassignedConstBinding(binding)) {
    return false;
  }

  const name = binding.identifier?.name;

  if (!name) {
    return false;
  }

  if (isScriptGlobalVarBinding(binding)) {
    // 与 checksum 的 sum helper 对齐：脚本全局 hoisted 函数声明允许，但
    // 通过全局对象改写 / 非 hoisted var 绑定都会绕过 binding 常量性。
    if (
      binding.kind !== "hoisted" ||
      isGloballyWritten(name, guard.memberWrites) ||
      hasGlobalObjectMemberReference(programPath, name)
    ) {
      return false;
    }
  }

  return isInitializedBeforeRead(binding, guard.readPath);
}

function isSliceMember(memberPath: NodePath<t.MemberExpression>) {
  const { node } = memberPath;

  if (node.computed) {
    return t.isStringLiteral(node.property) && node.property.value === "slice";
  }

  return t.isIdentifier(node.property, { name: "slice" });
}

function isGloballyWritten(
  name: string,
  memberWrites: ReadonlySet<string> | null | undefined
) {
  return Boolean(
    memberWrites &&
    (memberWrites.has(name) || memberWrites.has(GLOBAL_MEMBER_WILDCARD))
  );
}

/**
 * 脚本全局 `var` / 函数声明同时是全局对象属性；任何经全局对象别名（含
 * `window` / `self` / 局部别名）对该名字的属性访问或未知键访问都视为风险。
 */
export function hasGlobalObjectMemberReference(
  programPath: NodePath<t.Program>,
  name: string
) {
  let risky = false;

  programPath.traverse({
    "MemberExpression|OptionalMemberExpression"(path) {
      if (risky) {
        path.stop();

        return;
      }

      if (!isGlobalObjectExpression(path.node.object, path.scope)) {
        return;
      }

      const property = staticMemberName(path.node);

      if (property == null || property === name) {
        risky = true;
      }
    },
  });

  return risky;
}
