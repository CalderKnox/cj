/* oxlint-disable anti-slop/no-reflect-apply -- captured host builtins are invoked with their runtime receiver; the receiver and argument shapes are checked above, so a static typed call would be less faithful */
import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { isPrimitiveConstant } from "@cj/core/shared/constant-eval.js";
import type { PrimitiveConstant } from "@cj/core/shared/constant-eval.js";
import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
  GLOBAL_MEMBER_WILDCARD,
} from "@cj/core/utils/globals.js";

import { evaluateConstant } from "../expression/evaluator.js";
import {
  getObjectPropertyKey,
  getStaticPropertyKey,
  isReadUse,
} from "../expression/literal-lookup.js";
import { toLiteralNode } from "../expression/literal-node.js";
import { isInitializedBeforeRead } from "../inline/binding-initialization.js";
import { collectInlineDynamicScope } from "../inline/program-facts.js";
import { canReplaceWithStringLiteral } from "../statement/directive.js";
import { analyzeSafeLiteralTable } from "./table-analysis.js";
import type { TableResult } from "./table-analysis.js";

interface LiteralTableGuard {
  readonly memberWrites: Set<string>;
  readonly prototypeTainted: ReadonlySet<string>;
}

interface Replacement {
  readonly memberPath: NodePath;
  readonly replacement: t.Expression;
}

type ArrayElementNode = t.ArrayExpression["elements"][number];

/**
 * 捕获宿主内置方法，避免工具进程内其它模块改写原型后影响折叠结果。
 * 被折叠的是**输入程序**里的字面量数组；输入从未执行，因此这里的宿主
 * 内置只负责计算规范语义。
 */
const ARRAY_JOIN = Array.prototype.join;
const ARRAY_AT = Array.prototype.at;
const ARRAY_INDEX_OF = Array.prototype.indexOf;
const ARRAY_LAST_INDEX_OF = Array.prototype.lastIndexOf;
const ARRAY_INCLUDES = Array.prototype.includes;

/** 直接返回原始值的只读数组方法（结果不是数组，无身份问题）。 */
const PRIMITIVE_ARRAY_METHODS = new Set([
  "join",
  "at",
  "indexOf",
  "lastIndexOf",
  "includes",
]);

/**
 * 字面量查表还原（字符串数组 / 对象常量池）。
 *
 *     var table = ["alpha", "beta"];     table[0]     → "alpha"
 *     const pool = {a: 1, b: "x"};       pool.a       → 1
 *
 * 安全分析见 `table-analysis.js`。任何函数调用 / mutation / 逃逸都会让
 * 整个表保持原样。声明本身不会被删除，因此副作用与全局绑定语义都保持
 * 不变。
 */
export function resolveLiteralTables() {
  return {
    name: "resolve-literal-tables",
    visitor: {
      Program: {
        exit(programPath: NodePath<t.Program>) {
          const taint = collectGlobalTaint(programPath);
          const dynamicScope = collectInlineDynamicScope(programPath);

          // 直接 / 间接 eval、Function 构造器或 with 都可以按名改写绑定，
          // 整趟跳过（动态作用域按当前 AST 现算，hasDynamicCode 覆盖未绑定
          // 的 eval / Function 参考）。
          if (
            dynamicScope.hasDirectEval ||
            dynamicScope.hasDynamicCode ||
            dynamicScope.hasWith
          ) {
            return;
          }

          const guard: LiteralTableGuard = {
            memberWrites: collectGlobalMemberWrites(programPath),
            prototypeTainted: taint.prototypeTainted,
          };
          const candidates: Replacement[][] = [];

          programPath.traverse({
            VariableDeclarator(declaratorPath) {
              const candidate = analyze(declaratorPath, guard);

              if (candidate) {
                candidates.push(candidate);
              }
            },
          });

          for (const candidate of candidates) {
            apply(candidate);
          }
        },
      },
    },
  };
}

function analyze(
  declaratorPath: NodePath<t.VariableDeclarator>,
  guard: LiteralTableGuard
) {
  const declarator = declaratorPath.node;

  if (!t.isIdentifier(declarator.id)) {
    return null;
  }

  const binding = declaratorPath.scope.getBinding(declarator.id.name);

  if (!binding || binding.identifier !== declarator.id) {
    return null;
  }

  const table = analyzeSafeLiteralTable(declaratorPath);

  if (!table) {
    return null;
  }

  // 顶层绑定可能被 globalThis.X 写入、间接 eval 或 Function 构造器改写。
  // 别名链上的每个绑定都要检查：根表被全局改写时，别名读取同样会变。
  for (const chainBinding of table.bindings ?? new Set([binding])) {
    if (hasGlobalMutationRisk(chainBinding, guard)) {
      return null;
    }
  }

  const references = binding.referencePaths;

  if (references.length === 0) {
    return null;
  }

  // 读取原型上可能被改写为 accessor 的成员名会执行用户代码，可能经 this /
  // 闭包改写表内容；此时整张表（含别名链）保持原样。
  if (hasPrototypeTaintReference(table.bindings ?? new Set([binding]), guard)) {
    return null;
  }

  const replacements: Replacement[] = [];
  const sliceHandled = new Set<NodePath>();

  // 只读数组方法投影：slice / join / at / indexOf / lastIndexOf / includes。
  // 元素必须是原始常量，终点必须是原始值；结果数组整体暴露时不折。
  for (const reference of references) {
    const slice = resolveMethodReference(reference, binding, table, guard);

    if (slice) {
      replacements.push(slice);
      sliceHandled.add(reference);
    }
  }

  // 嵌套成员链 → 原始值的保守计划：只有整张表（除已处理的 slice 引用）
  // 的每个引用都是静态链且终点为原始值时才成立。
  const nested = resolveNestedReferences(binding, table, sliceHandled);

  if (nested) {
    return [...replacements, ...nested];
  }

  for (const reference of references) {
    if (sliceHandled.has(reference)) {
      continue;
    }

    if (!reference.node) {
      return null;
    }

    const memberPath = reference.parentPath;

    if (!memberPath || !memberPath.isMemberExpression()) {
      // `analyzeSafeLiteralTable` 已证明非成员引用只能是安全的常量别名
      // 初始化（`const U = T`）；别名自身的读取由它自己的候选处理。
      continue;
    }

    // 读取必须可证明发生在表初始化之后：`read(); const T = [...]` 里的
    // `T.x` 会抛 TDZ（或读到 var 的 undefined），不能折成表里的值。
    // 该引用不可证明时只跳过它；同一张表的其它静态键读取仍然安全。
    if (!isInitializedBeforeRead(binding, memberPath)) {
      continue;
    }

    // 动态键读取不参与折叠，但也不影响其它静态键读取（表本身仍只读）。
    const key = getStaticPropertyKey(memberPath.node);

    if (key == null) {
      continue;
    }

    // 整表含函数值 / 嵌套对象 / 访问器 / spread / 动态键时，所有键都无法
    // 字面量化（整表保持原样）；动态键、缺失键、未初始化读取只跳过当前引用。
    const replacement = table.resolve(key);

    if (!replacement || !canReplaceWithStringLiteral(memberPath, replacement)) {
      continue;
    }

    replacements.push({ memberPath, replacement });
  }

  return replacements.length > 0 ? replacements : null;
}

function apply(replacements: Replacement[]) {
  for (const { memberPath, replacement } of replacements) {
    if (!memberPath.node || memberPath.removed) {
      continue;
    }

    memberPath.replaceWith(replacement);
  }
}

function hasPrototypeTaintReference(
  bindings: ReadonlySet<Binding>,
  guard: LiteralTableGuard
) {
  if (guard.prototypeTainted.size === 0) {
    return false;
  }

  for (const chainBinding of bindings) {
    if (bindingHasPrototypeTaintReference(chainBinding, guard)) {
      return true;
    }
  }

  return false;
}

function bindingHasPrototypeTaintReference(
  binding: Binding,
  guard: LiteralTableGuard
) {
  for (const reference of binding.referencePaths) {
    let current = reference.parentPath;
    const first = current?.node;

    if (
      !reference.node ||
      !current ||
      (!t.isMemberExpression(first) && !t.isOptionalMemberExpression(first)) ||
      first.object !== reference.node
    ) {
      continue;
    }

    while (current) {
      const node = current.node;

      if (!t.isMemberExpression(node) && !t.isOptionalMemberExpression(node)) {
        break;
      }

      const key = getStaticPropertyKey(node);

      if (
        key == null ||
        guard.prototypeTainted.has(key) ||
        guard.prototypeTainted.has(GLOBAL_MEMBER_WILDCARD)
      ) {
        return true;
      }

      const parent = current.parentPath;

      if (
        parent &&
        (parent.isMemberExpression() || parent.isOptionalMemberExpression()) &&
        parent.node.object === node
      ) {
        current = parent;
        continue;
      }

      break;
    }
  }

  return false;
}

/**
 * 只读数组方法投影：`T.slice(a,b)[i]` / `.length`，以及直接返回原始值的
 * `join` / `at` / `indexOf` / `lastIndexOf` / `includes`。
 *
 * 只接受：直接调用本地字面量数组的只读方法，实参是常量；元素全部是
 * 原始常量（对象/数组元素在投影后仍与源表共享引用）；`slice` 的结果数组
 * 必须被进一步索引 / 读 length，且终点是原始值；其它方法直接返回原始值。
 * 原型方法被改写或结果数组整体暴露时拒绝。
 */
function resolveMethodReference(
  reference: NodePath,
  binding: Binding,
  table: TableResult,
  guard: LiteralTableGuard
) {
  if (!reference.node) {
    return null;
  }

  const memberPath = reference.parentPath;

  if (
    !memberPath?.isMemberExpression() ||
    memberPath.node.object !== reference.node
  ) {
    return null;
  }

  const method = getStaticPropertyKey(memberPath.node);

  if (
    method === null ||
    (method !== "slice" && !PRIMITIVE_ARRAY_METHODS.has(method))
  ) {
    return null;
  }

  const callPath = memberPath.parentPath;

  if (
    !callPath?.isCallExpression() ||
    callPath.node.callee !== memberPath.node
  ) {
    return null;
  }

  if (
    guard.prototypeTainted?.has(method) ||
    guard.prototypeTainted?.has(GLOBAL_MEMBER_WILDCARD)
  ) {
    return null;
  }

  if (!t.isArrayExpression(table.init)) {
    return null;
  }

  const elements = table.init.elements;

  if (
    elements.length === 0 ||
    !elements.every((element) => isPrimitiveElement(element))
  ) {
    return null;
  }

  const values: PrimitiveConstant[] = [];

  for (const argument of callPath.node.arguments) {
    if (t.isSpreadElement(argument)) {
      return null;
    }

    const result = evaluateConstant(argument);

    if (!result.ok) {
      return null;
    }

    values.push(result.value);
  }

  if (method === "slice") {
    return resolveSlice(binding, table, callPath, values);
  }

  const elementValues: PrimitiveConstant[] = [];

  for (const element of elements) {
    if (!element || t.isSpreadElement(element)) {
      return null;
    }

    const result = evaluateConstant(element);

    if (!result.ok) {
      return null;
    }

    elementValues.push(result.value);
  }

  const outcome = evaluatePrimitiveArrayMethod(method, elementValues, values);

  if (!outcome) {
    return null;
  }

  const replacement = toLiteralNode(outcome.value);

  if (!replacement) {
    return null;
  }

  if (
    !isInitializedBeforeRead(binding, callPath) ||
    !canReplaceWithStringLiteral(callPath, replacement)
  ) {
    return null;
  }

  return { memberPath: callPath, replacement };
}

/** `slice` 返回新数组：只有继续索引 / 读 length 到原始值时才折。 */
function resolveSlice(
  binding: Binding,
  table: TableResult,
  callPath: NodePath<t.CallExpression>,
  values: PrimitiveConstant[]
) {
  const numericValues: number[] = [];

  for (const value of values) {
    if (typeof value !== "number") {
      return null;
    }

    numericValues.push(value);
  }

  if (!t.isArrayExpression(table.init)) {
    return null;
  }

  const elements = table.init.elements;
  const sliced = sliceElements(elements, numericValues);
  let current: NodePath = callPath;
  let outermost: NodePath = callPath;
  const keys: string[] = [];

  while (true) {
    const parent: NodePath | null = current.parentPath;

    if (parent?.isMemberExpression() && parent.node.object === current.node) {
      const key = getStaticPropertyKey(parent.node);

      if (key == null) {
        return null;
      }

      keys.push(key);
      current = parent;
      outermost = parent;
      continue;
    }

    break;
  }

  // 结果数组整体暴露：数组身份可观测，不折。
  if (
    keys.length === 0 ||
    !isReadUse(outermost) ||
    !isInitializedBeforeRead(binding, outermost)
  ) {
    return null;
  }

  const replacement = resolveChain(t.arrayExpression(sliced), keys);

  if (!replacement || !canReplaceWithStringLiteral(outermost, replacement)) {
    return null;
  }

  return { memberPath: outermost, replacement };
}

/**
 * 用捕获的宿主内置计算只读数组方法。实参类型不满足规范形态时返回 null；
 * 返回值用 `{ value }` 包装，避免与合法的 false / 0 / undefined 混淆。
 */
function evaluatePrimitiveArrayMethod(
  method: string,
  elements: PrimitiveConstant[],
  args: PrimitiveConstant[]
) {
  switch (method) {
    case "join": {
      if (args.length > 1) {
        return null;
      }

      const value: unknown = Reflect.apply(ARRAY_JOIN, elements, [args[0]]);

      return isPrimitiveConstant(value) ? { value } : null;
    }

    case "at": {
      if (
        typeof ARRAY_AT !== "function" ||
        args.length !== 1 ||
        typeof args[0] !== "number"
      ) {
        return null;
      }

      const value: unknown = Reflect.apply(ARRAY_AT, elements, [args[0]]);

      return isPrimitiveConstant(value) ? { value } : null;
    }

    case "indexOf": {
      const fromIndex = primitiveFromIndex(args);

      if (!fromIndex) {
        return null;
      }

      const value: unknown = fromIndex.present
        ? Reflect.apply(ARRAY_INDEX_OF, elements, [args[0], fromIndex.value])
        : Reflect.apply(ARRAY_INDEX_OF, elements, [args[0]]);

      return isPrimitiveConstant(value) ? { value } : null;
    }

    case "lastIndexOf": {
      const fromIndex = primitiveFromIndex(args);

      if (!fromIndex) {
        return null;
      }

      const value: unknown = fromIndex.present
        ? Reflect.apply(ARRAY_LAST_INDEX_OF, elements, [
            args[0],
            fromIndex.value,
          ])
        : Reflect.apply(ARRAY_LAST_INDEX_OF, elements, [args[0]]);

      return isPrimitiveConstant(value) ? { value } : null;
    }

    case "includes": {
      const fromIndex = primitiveFromIndex(args);

      if (!fromIndex) {
        return null;
      }

      const value: unknown = fromIndex.present
        ? Reflect.apply(ARRAY_INCLUDES, elements, [args[0], fromIndex.value])
        : Reflect.apply(ARRAY_INCLUDES, elements, [args[0]]);

      return isPrimitiveConstant(value) ? { value } : null;
    }

    default: {
      return null;
    }
  }
}

/** `indexOf` / `lastIndexOf` / `includes` 的 (search, fromIndex) 实参形态。 */
function primitiveFromIndex(args: PrimitiveConstant[]) {
  if (args.length < 1 || args.length > 2) {
    return null;
  }

  if (args.length === 1) {
    // 显式 `undefined` 与省略实参语义不同（尤其 lastIndexOf），必须区分。
    return { present: false, value: undefined };
  }

  return typeof args[1] === "number" ? { present: true, value: args[1] } : null;
}

function isPrimitiveElement(node: t.Node | null | undefined) {
  if (!node || t.isSpreadElement(node)) {
    return false;
  }

  return evaluateConstant(node).ok;
}

function sliceElements(elements: ArrayElementNode[], values: number[]) {
  const { length } = elements;
  const start = normalizeSliceIndex(values[0] ?? 0, length);
  const end =
    values.length > 1 ? normalizeSliceIndex(values[1] ?? 0, length) : length;

  return elements.slice(start, Math.max(start, end));
}

/** ECMAScript `Array.prototype.slice` 的 ToIntegerOrInfinity + 负索引。 */
function normalizeSliceIndex(value: number, length: number) {
  if (Number.isNaN(value)) {
    return 0;
  }

  if (!Number.isFinite(value)) {
    return value > 0 ? length : 0;
  }

  let index = Math.trunc(value);

  if (index < 0) {
    index = Math.max(length + index, 0);
  } else {
    index = Math.min(index, length);
  }

  return index;
}

/**
 * 嵌套链计划：对整张表的每个引用都要求“静态成员链 → 原始值”。
 *
 * 任一引用暴露中间对象、动态键、写入或非原始终点，返回 null，调用方
 * 回退到“只折叠直接原始值读取”的旧路径。这样中间对象的身份始终不可
 * 观测，替换终点原始值不会改变语义。
 */
function resolveNestedReferences(
  binding: Binding,
  table: TableResult,
  skip = new Set<NodePath>()
) {
  const replacements: Replacement[] = [];

  for (const reference of binding.referencePaths) {
    if (skip.has(reference)) {
      continue;
    }

    if (!reference.node) {
      return null;
    }

    const chain = collectMemberChain(reference);

    if (!chain || !isReadUse(chain.outermost)) {
      return null;
    }

    const replacement = resolveChain(table.init, chain.keys);

    if (!replacement) {
      return null;
    }

    if (!isInitializedBeforeRead(binding, chain.outermost)) {
      continue;
    }

    if (!canReplaceWithStringLiteral(chain.outermost, replacement)) {
      continue;
    }

    replacements.push({ memberPath: chain.outermost, replacement });
  }

  return replacements.length > 0 ? replacements : null;
}

/** 从根绑定引用向上收集静态成员链；动态键返回 null。 */
function collectMemberChain(reference: NodePath) {
  const memberPath = reference.parentPath;

  if (
    !memberPath?.isMemberExpression() ||
    memberPath.node.object !== reference.node
  ) {
    return null;
  }

  let current: NodePath<t.MemberExpression> = memberPath;

  const keys: string[] = [];
  let outermost: NodePath<t.MemberExpression> = current;

  while (true) {
    const key = getStaticPropertyKey(current.node);

    if (key == null) {
      return null;
    }

    keys.push(key);

    const parent: NodePath | null = current.parentPath;

    if (parent?.isMemberExpression() && parent.node.object === current.node) {
      current = parent;
      outermost = parent;
      continue;
    }

    return { outermost, keys };
  }
}

/** 逐级解析链；只有终点是原始值时才返回字面量。 */
function resolveChain(init: t.Node, keys: string[]) {
  let current = init;

  for (let index = 0; index < keys.length; index++) {
    const next = stepInto(current, keys[index] ?? "");

    if (!next) {
      return null;
    }

    current = next;

    if (index === keys.length - 1) {
      return primitiveLiteral(current);
    }

    if (
      !t.isArrayExpression(current) &&
      !t.isObjectExpression(current) &&
      !t.isStringLiteral(current)
    ) {
      return null;
    }
  }

  return null;
}

function stepInto(node: t.Node, key: string) {
  if (t.isArrayExpression(node)) {
    return stepIntoArray(node, key);
  }

  if (t.isObjectExpression(node)) {
    return findObjectProperty(node, key);
  }

  if (t.isStringLiteral(node)) {
    return stepIntoString(node, key);
  }

  return null;
}

function stepIntoArray(node: t.ArrayExpression, key: string) {
  if (
    node.elements.some((element) => t.isSpreadElement(element)) ||
    !node.elements.every(
      (element) => element == null || isPureLiteralData(element)
    )
  ) {
    return null;
  }

  if (key === "length") {
    return t.numericLiteral(node.elements.length);
  }

  const index = arrayIndex(key);

  if (index == null || index >= node.elements.length) {
    return null;
  }

  return node.elements[index] ?? null;
}

function stepIntoString(node: t.StringLiteral, key: string) {
  if (key === "length") {
    return t.numericLiteral(node.value.length);
  }

  const index = arrayIndex(key);

  if (index == null || index >= node.value.length) {
    return null;
  }

  const character = node.value[index];

  return character === undefined ? null : t.stringLiteral(character);
}

function findObjectProperty(node: t.ObjectExpression, key: string) {
  let value: t.Node | null = null;
  let found = false;

  for (const property of node.properties) {
    if (!t.isObjectProperty(property)) {
      return null;
    }

    const propertyKey = getObjectPropertyKey(property);

    if (
      propertyKey == null ||
      propertyKey === "__proto__" ||
      !isPureLiteralData(property.value)
    ) {
      return null;
    }

    if (propertyKey === key) {
      value = property.value;
      found = true;
    }
  }

  return found ? value : null;
}

const isPureLiteralData: (node: t.Node | null | undefined) => boolean = (
  node
) => {
  if (!node) {
    return false;
  }

  if (
    t.isStringLiteral(node) ||
    t.isNumericLiteral(node) ||
    t.isBooleanLiteral(node) ||
    t.isNullLiteral(node) ||
    t.isBigIntLiteral(node)
  ) {
    return true;
  }

  if (
    t.isUnaryExpression(node) &&
    ["!", "+", "-", "~", "void"].includes(node.operator)
  ) {
    return isPureLiteralData(node.argument);
  }

  if (t.isArrayExpression(node)) {
    return node.elements.every(
      (element) =>
        element == null ||
        (!t.isSpreadElement(element) && isPureLiteralData(element))
    );
  }

  if (t.isObjectExpression(node)) {
    return node.properties.every((property) => {
      if (!t.isObjectProperty(property)) {
        return false;
      }

      const key = getObjectPropertyKey(property);

      return (
        key != null && key !== "__proto__" && isPureLiteralData(property.value)
      );
    });
  }

  return false;
};

function primitiveLiteral(node: t.Node) {
  const result = evaluateConstant(node);

  return result.ok ? toLiteralNode(result.value) : null;
}

function arrayIndex(key: string) {
  if (!/^(0|[1-9]\d*)$/.test(key)) {
    return null;
  }

  const index = Number(key);

  return Number.isSafeInteger(index) ? index : null;
}

/**
 * 顶层绑定是否可能被全局对象成员写改写。
 *
 * 脚本顶层的 `var` / 函数声明是全局对象属性，`globalThis.name = ...`、
 * `Object.defineProperty(globalThis, "name", ...)` 或动态键写入都会直接
 * 改掉它；函数局部表与模块绑定不受影响。间接 eval / Function 构造器已由
 * 按当前 AST 现算的动态作用域检查统一关闭本 pass。
 */
function hasGlobalMutationRisk(
  binding: Binding | null | undefined,
  guard: LiteralTableGuard
) {
  const scopePath = binding?.scope?.path;

  if (
    !binding ||
    !scopePath?.isProgram?.() ||
    scopePath.node.sourceType === "module"
  ) {
    return false;
  }

  if (binding.kind !== "var" && binding.kind !== "hoisted") {
    return false;
  }

  const name = binding.identifier?.name;

  return Boolean(
    name &&
    (guard.memberWrites.has(name) ||
      guard.memberWrites.has(GLOBAL_MEMBER_WILDCARD))
  );
}
