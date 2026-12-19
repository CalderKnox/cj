import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { isAlive } from "@cj/core/utils/path.js";

import {
  isInitializedBeforeRead,
  isBindingInitializedBeforeUse,
} from "../../inline/binding-initialization.js";
import { collectInlineDynamicScope } from "../../inline/program-facts.js";
import { isStatementListParent } from "../../statement/statement.js";
import {
  CODE_ANALYSIS_THREW,
  CODE_APPLY_THREW,
  GUARD_ANALYSIS,
  KIND_VAR,
  applySafely,
  candidateFromPath,
  fail,
  isPathInside,
  recordVerdict,
} from "./shared.js";
import type { Es6Context } from "./shared.js";

/**
 * (a) `var → let/const`。
 *
 * 只允许函数局部、无 TDZ、无循环闭包、无重声明的绑定。Program 顶层（含
 * 顶层块内 var）硬拒绝：顶层 var 创建全局自有属性，顶层 let/const 不创建。
 */

/** `let` / `const` 不能使用的绑定名。`let` 连非严格模式也禁止作为词法名。 */
const RESTRICTED_BINDING_NAMES = new Set(["arguments", "eval", "let"]);

/** 对函数局部 `var` 声明执行 var → let/const 恢复并记录裁决。 */
export function runVarDeclarations(context: Es6Context) {
  const candidates: NodePath<t.VariableDeclaration>[] = [];
  const dynamic = collectInlineDynamicScope(context.programPath);
  const dynamicScope = dynamic.hasDirectEval || dynamic.hasWith;
  // sloppy 模式下块级函数声明（Annex B）与同名 var 共享函数级绑定；`var`
  // 改成 `let/const` 会切断提升覆盖，必须先记录每个 var 作用域内的块级函数名。
  const blockFunctionNames = collectBlockFunctionNames(context.programPath);

  context.programPath.traverse({
    VariableDeclaration(path) {
      if (path.node.kind === "var") {
        candidates.push(path);
      }
    },
  });

  for (const path of candidates) {
    if (!isAlive(path)) {
      continue;
    }

    const candidate = candidateFromPath(path);
    let result: ReturnType<typeof analyzeVarDeclaration>;

    try {
      result = analyzeVarDeclaration(path, dynamicScope, blockFunctionNames);
    } catch {
      result = fail(GUARD_ANALYSIS, CODE_ANALYSIS_THREW);
    }

    if (!result.ok) {
      recordVerdict(context, candidate, {
        kind: KIND_VAR,
        verdict: "reject",
        check: result.check,
        code: result.code,
      });
      continue;
    }

    if (
      !applySafely(() => {
        path.node.kind = result.kind;
      })
    ) {
      recordVerdict(context, candidate, {
        kind: KIND_VAR,
        verdict: "reject",
        check: GUARD_ANALYSIS,
        code: CODE_APPLY_THREW,
      });
      continue;
    }

    recordVerdict(context, candidate, {
      kind: KIND_VAR,
      verdict: "accept",
      check: "function-local-binding",
      code: result.kind,
      evidence: { bindings: result.bindings },
    });
  }
}

function analyzeVarDeclaration(
  path: NodePath<t.VariableDeclaration>,
  dynamicScope: boolean,
  blockFunctionNames: BlockFunctionNames
) {
  const declaration = path.node;

  if (!declaration.declarations || declaration.declarations.length === 0) {
    return fail("supported-shape", "empty-declaration");
  }

  const parent = path.parentPath;

  if (!parent?.node) {
    return fail("supported-shape", "unsupported-position");
  }

  // 循环头里的 `var` 变成 `let` 会引入每迭代绑定。只有静态证明
  // 「没有闭包捕获、没有循环外引用、没有 TDZ 读取」时才允许。
  const loopHead = forHeadPathOf(parent, declaration);

  if (loopHead) {
    return analyzeForHeadDeclaration(
      path,
      loopHead,
      dynamicScope,
      blockFunctionNames
    );
  }

  const positionFailure = validateDeclarationParent(parent);

  if (positionFailure) {
    return positionFailure;
  }

  const collected = collectVarBindings(path, declaration, blockFunctionNames);

  if (!collected.ok) {
    return collected;
  }

  const loop = findEnclosingLoop(path);
  const bindingFailure = validateVarBindings(
    collected.bindings,
    parent.node,
    loop
  );

  if (bindingFailure) {
    return bindingFailure;
  }

  const loopInitializationFailure = validateLoopUninitializedBindings(
    collected.bindings,
    loop
  );

  if (loopInitializationFailure) {
    return loopInitializationFailure;
  }

  return {
    ok: true as const,
    kind: selectDeclarationKind(declaration, collected.bindings),
    bindings: collected.bindings.map(({ name }) => name),
  };
}

const forHeadPathOf: (
  parent: NodePath,
  declaration: t.VariableDeclaration
) => LoopHeadPath | null = (parent, declaration) => {
  if (parent.isForStatement() && parent.node.init === declaration) {
    return parent;
  }

  if (
    (parent.isForInStatement() || parent.isForOfStatement()) &&
    parent.node.left === declaration
  ) {
    return parent;
  }

  return null;
};

function validateDeclarationParent(parent: NodePath) {
  if (
    parent.isForStatement() ||
    parent.isForInStatement() ||
    parent.isForOfStatement()
  ) {
    return fail("supported-shape", "unsupported-position");
  }

  if (!isStatementListParent(parent)) {
    return fail("supported-shape", "unsupported-position");
  }

  return null;
}

function collectVarBindings(
  path: NodePath<t.VariableDeclaration>,
  declaration: t.VariableDeclaration,
  blockFunctionNames: BlockFunctionNames
) {
  const bindings: { readonly name: string; readonly binding: Binding }[] = [];

  for (const declarator of declaration.declarations) {
    const identifiers = t.getBindingIdentifiers(declarator.id);

    for (const name of Object.keys(identifiers)) {
      const binding = path.scope.getBinding(name);

      if (!binding) {
        return fail("supported-shape", "missing-binding");
      }

      const bindingFailure = validateVarBindingEligibility(
        binding,
        declarator,
        name,
        blockFunctionNames
      );

      if (bindingFailure) {
        return bindingFailure;
      }

      bindings.push({ name, binding });
    }
  }

  if (bindings.length === 0) {
    return fail("supported-shape", "empty-declaration");
  }

  return { ok: true as const, bindings };
}

function validateVarBindingEligibility(
  binding: Binding,
  declarator: t.VariableDeclarator,
  name: string,
  blockFunctionNames: BlockFunctionNames
) {
  // 顶层 var 创建全局自有属性；顶层 let/const 不创建。O1 会观察到
  // `added` 差异，因此 Program（含顶层块内的 var）一律拒绝。
  if (binding.scope.path.isProgram()) {
    return fail("top-level-scope", "program-scope");
  }

  if (!binding.scope.path.isFunction()) {
    return fail("hoisting", "unsupported-scope");
  }

  // 同名参数 / 函数声明 / 重复 var 声明会让 `let` 非法或改变提升语义。
  if (binding.kind !== "var") {
    return fail("hoisting", "redeclaration");
  }

  if (binding.path?.node !== declarator) {
    return fail("hoisting", "redeclaration");
  }

  if (RESTRICTED_BINDING_NAMES.has(name)) {
    return fail("hoisting", "restricted-name");
  }

  if (hasBlockFunctionConflict(binding, name, blockFunctionNames)) {
    return fail("hoisting", "annex-b-function");
  }

  return null;
}

/**
 * 循环体内无初始化器的 `var` 声明：`var x;` 不重置已有绑定，而 `let` /
 * `const` 每次进入循环体都会重新初始化为 undefined。跨迭代读取先前迭代
 * 写入的值时会观察到差异，因此存在引用时保守拒绝（与循环闭包同族）。
 */
function validateLoopUninitializedBindings(
  bindings: readonly { readonly binding: Binding }[],
  loop: NodePath | null
) {
  if (!loop) {
    return null;
  }

  for (const { binding } of bindings) {
    const declarator = binding.path;

    if (!declarator?.isVariableDeclarator() || declarator.node.init) {
      continue;
    }

    if (binding.referencePaths.some((reference) => isAlive(reference))) {
      return fail("loop-binding", "loop-closure");
    }
  }

  return null;
}

function validateVarBindings(
  bindings: readonly { readonly name: string; readonly binding: Binding }[],
  parentNode: t.Node,
  loop: NodePath | null
) {
  for (const { binding } of bindings) {
    const referenceFailure = validateBindingReferences(
      binding,
      parentNode,
      loop
    );

    if (referenceFailure) {
      return referenceFailure;
    }

    const violationFailure = validateBindingViolations(
      binding,
      parentNode,
      loop
    );

    if (violationFailure) {
      return violationFailure;
    }
  }

  return null;
}

function validateBindingReferences(
  binding: Binding,
  parentNode: t.Node,
  loop: NodePath | null
) {
  for (const reference of binding.referencePaths) {
    if (!isAlive(reference)) {
      continue;
    }

    // `var` 提升 ⇒ 早读得到 undefined；`let/const` ⇒ TDZ 抛错。
    // 包括 `typeof` / 自引用初始化器，因此不做特例。
    if (!isInitializedBeforeRead(binding, reference)) {
      return fail("tdz", "use-before-declaration");
    }

    // `var` 是函数作用域；`let/const` 是块作用域。块外引用会换绑。
    if (!isPathInside(reference, parentNode)) {
      return fail("block-scope", "block-reference");
    }

    // 循环体内 `var` 变 `let` 会产生每迭代绑定；被闭包捕获时可观察。
    if (loop && isCapturedInsideLoop(reference, loop)) {
      return fail("loop-binding", "loop-closure");
    }
  }

  return null;
}

function validateBindingViolations(
  binding: Binding,
  parentNode: t.Node,
  loop: NodePath | null
) {
  for (const violation of binding.constantViolations) {
    if (!isAlive(violation)) {
      continue;
    }

    // 重复 `var` / 同名函数声明会被 Babel 记成 constantViolation；改成
    // `let` 会造成重复声明语法错误，必须显式拒绝。
    if (violation.isVariableDeclarator() || violation.isFunctionDeclaration()) {
      return fail("hoisting", "redeclaration");
    }

    if (!isInitializedBeforeRead(binding, violation)) {
      return fail("tdz", "write-before-declaration");
    }

    // 写入点同样受块作用域与循环每迭代绑定约束（`var` 写入在块外仍可解析，
    // `let` 会变成块外未解析赋值或 TDZ / ReferenceError）。
    if (!isPathInside(violation, parentNode)) {
      return fail("block-scope", "block-reference");
    }

    if (loop && isCapturedInsideLoop(violation, loop)) {
      return fail("loop-binding", "loop-closure");
    }
  }

  return null;
}

function selectDeclarationKind(
  declaration: t.VariableDeclaration,
  bindings: readonly { readonly name: string; readonly binding: Binding }[]
) {
  // 无写入且每个声明符都有初始化器 ⇒ const；否则 let。
  const allConstant = bindings.every(({ binding }) => binding.constant);
  const allInitialized = declaration.declarations.every(
    (declarator) => declarator.init != null
  );

  return allConstant && allInitialized ? ("const" as const) : ("let" as const);
}

function findEnclosingLoop(path: NodePath) {
  let current: NodePath | null = path.parentPath;

  while (current?.node) {
    if (current.isFunction() || current.isProgram()) {
      return null;
    }

    if (current.isLoop()) {
      return current;
    }

    current = current.parentPath;
  }

  return null;
}

/**
 * 引用是否位于循环体内的嵌套函数中（每迭代绑定差异可观察）。
 *
 * 类的实例字段初始化器与嵌套函数一样延迟到实例构造时求值，因此也视为
 * 捕获边界；静态字段 / 计算键 / 静态块在类定义时立即求值，不在此列。
 */
function isCapturedInsideLoop(reference: NodePath, loopPath: NodePath) {
  let current: NodePath | null = reference;

  while (current?.node) {
    if (current.node === loopPath.node) {
      return false;
    }

    if (current.isFunction()) {
      return isPathInside(current, loopPath.node);
    }

    if (isDeferredClassFieldValue(current, reference)) {
      return isPathInside(current, loopPath.node);
    }

    current = current.parentPath;
  }

  return false;
}

/** 当前节点是否为非静态类字段的值（初始化器延迟到实例化时执行）。 */
function isDeferredClassFieldValue(nodePath: NodePath, reference: NodePath) {
  const node = nodePath.node;

  if (!node) {
    return false;
  }

  if (
    node.type !== "ClassProperty" &&
    node.type !== "ClassPrivateProperty" &&
    node.type !== "ClassAccessorProperty"
  ) {
    return false;
  }

  // SAFETY: the node type check above selected class field nodes with these keys.
  const field = node as t.Node & {
    readonly static?: boolean;
    readonly value?: t.Node | null;
  };

  if (field.static === true || !field.value) {
    return false;
  }

  return isPathInside(reference, field.value);
}

type LoopHeadPath = NodePath<
  t.ForStatement | t.ForInStatement | t.ForOfStatement
>;

type BlockFunctionNames = Map<t.Node, Set<string>>;

/** 收集每个 var 作用域内的块级函数声明名（Annex B 提升目标）。 */
function collectBlockFunctionNames(programPath: NodePath<t.Program>) {
  const names: BlockFunctionNames = new Map();

  programPath.traverse({
    FunctionDeclaration(path) {
      const name = path.node.id?.name;

      if (!name || isDirectFunctionBody(path)) {
        return;
      }

      const container = enclosingVarScopeContainer(path.parentPath);

      if (!container) {
        return;
      }

      let set = names.get(container);

      if (!set) {
        set = new Set<string>();
        names.set(container, set);
      }

      set.add(name);
    },
  });

  return names;
}

function isDirectFunctionBody(path: NodePath<t.FunctionDeclaration>) {
  const parent = path.parentPath;

  if (!parent) {
    return false;
  }

  if (parent.isProgram()) {
    return true;
  }

  if (!parent.isBlockStatement()) {
    return false;
  }

  const host = parent.parentPath;

  if (!host?.isFunction()) {
    return false;
  }

  return Reflect.get(host.node, "body") === parent.node;
}

function enclosingVarScopeContainer(start: NodePath | null | undefined) {
  let current = start;

  while (current?.node) {
    if (
      current.isFunction() ||
      current.isStaticBlock() ||
      current.isProgram()
    ) {
      return current.node;
    }

    current = current.parentPath;
  }

  return null;
}

function hasBlockFunctionConflict(
  binding: Binding,
  name: string,
  blockFunctionNames: BlockFunctionNames
) {
  const container = binding.scope?.path?.node;

  if (!container) {
    return false;
  }

  return blockFunctionNames.get(container)?.has(name) === true;
}

/**
 * 循环头 `var` → `let` 的安全证明。
 *
 * `var` 是函数作用域，`let` 是循环块作用域且每迭代重新绑定。因此只有同时
 * 满足以下条件才接受：
 *
 * - 绑定不是 Program 顶层（顶层 `var` 创建全局属性，`let` 不创建）；
 * - 没有循环外引用（循环外仍能读到 `var` 的最后一个值）；
 * - 没有被循环体内的嵌套函数捕获（每迭代绑定会改变闭包观察值）；
 * - 没有 TDZ 读取（`for (var i = i;;)` 在 `let` 下抛 ReferenceError）；
 * - 没有重复 `var` / 同名函数声明（`let` 重复声明是语法错误）；
 * - 循环不在 `with` 内，且同一函数内没有直接 `eval`（动态名称解析）。
 */
function analyzeForHeadDeclaration(
  path: NodePath<t.VariableDeclaration>,
  loop: LoopHeadPath,
  dynamicScope: boolean,
  blockFunctionNames: BlockFunctionNames
) {
  const declaration = path.node;
  const bindings: { readonly name: string; readonly binding: Binding }[] = [];

  for (const declarator of declaration.declarations) {
    const identifiers = t.getBindingIdentifiers(declarator.id);

    for (const name of Object.keys(identifiers)) {
      const binding = path.scope.getBinding(name);

      if (!binding) {
        return fail("supported-shape", "missing-binding");
      }

      if (binding.scope.path.isProgram()) {
        return fail("top-level-scope", "program-scope");
      }

      if (!binding.scope.path.isFunction()) {
        return fail("hoisting", "unsupported-scope");
      }

      if (binding.kind !== "var") {
        return fail("hoisting", "redeclaration");
      }

      if (binding.path?.node !== declarator) {
        return fail("hoisting", "redeclaration");
      }

      if (RESTRICTED_BINDING_NAMES.has(name)) {
        return fail("hoisting", "restricted-name");
      }

      if (hasBlockFunctionConflict(binding, name, blockFunctionNames)) {
        return fail("hoisting", "annex-b-function");
      }

      bindings.push({ name, binding });
    }
  }

  if (bindings.length === 0) {
    return fail("supported-shape", "empty-declaration");
  }

  if (dynamicScope) {
    return fail("dynamic-scope", "dynamic-scope-clean");
  }

  for (const { binding } of bindings) {
    for (const reference of binding.referencePaths) {
      if (!isAlive(reference)) {
        continue;
      }

      if (!isPathInside(reference, loop.node)) {
        return fail("block-scope", "block-reference");
      }

      if (isCapturedInsideLoop(reference, loop)) {
        return fail("loop-binding", "loop-closure");
      }

      if (!isForHeadReferenceInitialized(binding, reference, loop)) {
        return fail("tdz", "use-before-declaration");
      }
    }

    for (const violation of binding.constantViolations) {
      if (!isAlive(violation)) {
        continue;
      }

      // Babel 会把 for-in / for-of 的声明自身记成 constantViolation；
      // 它不是重复声明。
      if (violation.node === binding.path?.node) {
        continue;
      }

      if (
        violation.isVariableDeclarator() ||
        violation.isFunctionDeclaration()
      ) {
        return fail("hoisting", "redeclaration");
      }

      if (!isPathInside(violation, loop.node)) {
        return fail("block-scope", "block-reference");
      }

      if (isCapturedInsideLoop(violation, loop)) {
        return fail("loop-binding", "loop-closure");
      }

      if (!isForHeadReferenceInitialized(binding, violation, loop)) {
        return fail("tdz", "write-before-declaration");
      }
    }
  }

  return {
    ok: true as const,
    kind: "let" as const,
    bindings: bindings.map(({ name }) => name),
  };
}

/**
 * 循环头中的引用是否一定发生在绑定初始化之后。
 *
 * - `for (var i = 0; ...)`：test / update / body 在初始化器之后求值；
 *   初始化器自身（`for (var i = i + 1;;)`）先读到未初始化绑定，拒绝。
 * - `for (var k in expr)` / `for (var v of expr)`：右侧表达式先于每迭代
 *   绑定求值；右侧读取同名绑定会从 `undefined` 变成 TDZ，拒绝。
 */
function isForHeadReferenceInitialized(
  binding: Binding,
  reference: NodePath,
  loop: LoopHeadPath
) {
  if (loop.isForStatement()) {
    return isBindingInitializedBeforeUse(binding, reference);
  }

  // 右侧先于每迭代绑定求值；左侧计算键 / 默认值仍可能读到未初始化绑定。
  return !(
    isPathInside(reference, loop.node.right) ||
    isPathInside(reference, loop.node.left)
  );
}
