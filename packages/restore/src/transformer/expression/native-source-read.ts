import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { generate } from "@cj/core/utils/babel.js";

/** 原生源码读取所依赖的动态作用域 / 原型污染事实。 */
export interface NativeSourceTaint {
  readonly tainted: ReadonlySet<string>;
  readonly prototypeTainted: ReadonlySet<string>;
  readonly hasDirectEval: boolean;
  readonly hasDynamicCode?: boolean;
  readonly hasWith?: boolean;
}

/** 可在独立 VM 重放的原生源码字符读取候选。 */
export interface NativeSourceReadCandidate {
  readonly nodePath: NodePath<t.MemberExpression>;
  readonly source: string;
  readonly kind: "direct";
}

/**
 * 收集“原生函数源码字符”读取候选。
 *
 * JSFuck 一类混淆器不存储字符串，而是从内建函数的源码文本里逐字符取出
 * 内容：
 *
 *     ([].fill + [])[3]        // "function fill() {...}" 的第 3 个字符
 *     ("".constructor + [])[0] // String 源码的首字符
 *
 * 这些读取依赖 `Function.prototype.toString` 对原生内建的实现定义输出，
 * 因此纯静态值模型按设计拒绝它们（`evaluator.js` 只求自有数据属性）。
 * 本模块只负责**识别**候选并生成一段可在封闭 QuickJS 中求值的独立源码；
 * 求值与替换由 `execute-decoder.js` 的沙箱 pass 完成。
 *
 * 安全边界：
 * - 表达式只允许字面量、空数组 / 空字符串、括号、`+` / `!` / `+` / `-` /
 *   `~` / `void`、逻辑 / 条件表达式，以及这些值上的成员读取；
 * - 任何原型写入（`prototypeTainted` 非空）或 `eval` / `with` 都会整体拒绝，
 *   因为封闭沙箱看不到宿主程序里的原型改写，折叠会与真实行为分叉；
 * - 只接受“读取”位置（赋值目标、`delete`、update 表达式、`for-in/of` 左侧
 *   全部跳过）。
 *
 * 证明由外层 `clean --sandbox` 的封闭运行时等价验证闭环：折叠结果若改变
 * 可观测行为，整个预处理会被回退。
 */

/** 空数组字面量：`[]`。 */
function isEmptyArray(
  node: t.Node | null | undefined
): node is t.ArrayExpression {
  return t.isArrayExpression(node) && node.elements.length === 0;
}

/** 空字符串字面量：`""`。 */
function isEmptyString(
  node: t.Node | null | undefined
): node is t.StringLiteral {
  return t.isStringLiteral(node) && node.value === "";
}

/** 可被原生源码读取的成员名 / 下标。 */
function isMemberKey(node: t.MemberExpression) {
  if (!node.computed) {
    return t.isIdentifier(node.property);
  }

  return (
    t.isNumericLiteral(node.property) ||
    t.isStringLiteral(node.property) ||
    isNativeSourceNode(node.property)
  );
}

/** 空数组 / 空字符串上的成员读取，例如 `[].fill` 或 `""["constructor"]`。 */
function isLiteralMemberRead(
  node: t.Node | null | undefined
): node is t.MemberExpression {
  if (!t.isMemberExpression(node)) {
    return false;
  }

  if (!isEmptyArray(node.object) && !isEmptyString(node.object)) {
    return false;
  }

  return isMemberKey(node);
}

/**
 * 表达式是否只由字面量、空数组 / 空字符串与其上的成员读取组成。
 *
 * 这是“可在独立 VM 中安全重放”的语法判据：没有调用、赋值、标识符引用
 * （成员属性名除外）、`this`、正则或对象字面量。
 *
 */
export function isNativeSourceNode(node: t.Node | null | undefined): boolean {
  if (!node) {
    return false;
  }

  if (
    t.isNumericLiteral(node) ||
    t.isStringLiteral(node) ||
    t.isBooleanLiteral(node) ||
    t.isNullLiteral(node)
  ) {
    return true;
  }

  if (isEmptyArray(node)) {
    return true;
  }

  if (
    t.isUnaryExpression(node) &&
    ["!", "+", "-", "~", "void"].includes(node.operator)
  ) {
    return isNativeSourceNode(node.argument);
  }

  if (t.isBinaryExpression(node) && node.operator === "+") {
    return isNativeSourceNode(node.left) && isNativeSourceNode(node.right);
  }

  if (t.isLogicalExpression(node)) {
    return isNativeSourceNode(node.left) && isNativeSourceNode(node.right);
  }

  if (t.isConditionalExpression(node)) {
    return (
      isNativeSourceNode(node.test) &&
      isNativeSourceNode(node.consequent) &&
      isNativeSourceNode(node.alternate)
    );
  }

  if (t.isMemberExpression(node)) {
    return isNativeSourceNode(node.object) && isMemberKey(node);
  }

  if (t.isParenthesizedExpression(node)) {
    return isNativeSourceNode(node.expression);
  }

  return false;
}

/**
 * 单个候选项：`(<字面量或成员读取> + [])[<数字下标>]`。
 *
 * 只看“索引进用 `+ []` 拼出的字符串”这一形状，避免把任意成员读取都送进
 * 沙箱。更深层的字符读取会由同一个表达式在沙箱内一次算出，因此候选按
 * 最外层去重。
 *
 */
export function analyzeNativeSourceRead(
  path: NodePath<t.MemberExpression> | null | undefined,
  taint: NativeSourceTaint,
  maxSourceLength: number
) {
  if (!path?.node || path.removed) {
    return null;
  }

  // 动态代码（间接 eval / Function 构造器）可以在运行时改写原型，沙箱
  // 干净 realm 看不到这些改写。
  if (taint?.hasDirectEval || taint?.hasDynamicCode || taint?.hasWith) {
    return null;
  }

  // 沙箱是干净 realm；宿主任何原型改写都无法被看到，折叠会误导。
  if ((taint?.prototypeTainted?.size ?? 0) > 0) {
    return null;
  }

  const { node } = path;

  if (!t.isMemberExpression(node) || !node.computed) {
    return null;
  }

  if (!t.isNumericLiteral(node.property)) {
    return null;
  }

  // 写入位置不能被替换成字面量。`isReferenced()` 只覆盖普通赋值目标，
  // 下面几种形态在 Babel 里仍被判为 referenced，但替换后的 AST 非法。
  const parent = path.parentPath;

  // `delete` 的参数不是普通读取：删除一个引用与删除一个字面量在严格模式 /
  // 访问器语义下可能不同，因此整体拒绝（`isReferenced()` 不覆盖这一形态）。
  if (parent?.isUnaryExpression({ operator: "delete" })) {
    return null;
  }

  // `([].fill + [])[3]++` / `++([].fill + [])[3]` 是读 + 写；折叠成
  // `"c"++` 会产生非法更新表达式。
  if (parent?.isUpdateExpression()) {
    return null;
  }

  // `for (([].fill + [])[3] in obj)` / `... of arr` 的左侧是写入位置；
  // Babel 的 `isReferenced()` 对它返回 true，替换成字面量会让左侧不再是
  // 合法的 MemberExpression。
  if (
    (parent?.isForInStatement() || parent?.isForOfStatement()) &&
    parent.node.left === node
  ) {
    return null;
  }

  // 只接受“读取”位置：普通赋值目标与解构目标会被 `isReferenced()` 拒绝。
  if (!path.isReferenced()) {
    return null;
  }

  if (!t.isBinaryExpression(node.object, { operator: "+" })) {
    return null;
  }

  const { object } = node;

  if (!isEmptyArray(object.right)) {
    return null;
  }

  const { left } = object;

  if (
    !isEmptyArray(left) &&
    !isEmptyString(left) &&
    !isLiteralMemberRead(left)
  ) {
    return null;
  }

  if (!isNativeSourceNode(node)) {
    return null;
  }

  const source = `"use strict";\n(${generate(node)});`;

  if (source.length > maxSourceLength) {
    return null;
  }

  const candidate: NativeSourceReadCandidate = {
    nodePath: path,
    source,
    kind: "direct",
  };

  return candidate;
}

/**
 * 收集程序里所有最外层原生源码读取候选。
 *
 * 嵌套候选由外层表达式的求值一并覆盖；只保留最外层可以避免替换一个
 * 祖先节点后让后代的路径失效。
 *
 */
export function collectNativeSourceReads(
  programPath: NodePath<t.Program> | null | undefined,
  taint: NativeSourceTaint,
  maxSourceLength: number
) {
  if (!programPath?.node) {
    return [];
  }

  const found: NativeSourceReadCandidate[] = [];

  programPath.traverse({
    MemberExpression(path) {
      const candidate = analyzeNativeSourceRead(path, taint, maxSourceLength);

      if (candidate) {
        found.push(candidate);
      }
    },
  });

  if (found.length <= 1) {
    return found;
  }

  const nodes = new Set<t.Node>(found.map((entry) => entry.nodePath.node));

  return found.filter((entry) => {
    let parent: NodePath<t.Node | null> | null = entry.nodePath.parentPath;

    while (parent) {
      if (parent.node && nodes.has(parent.node)) {
        return false;
      }

      parent = parent.parentPath;
    }

    return true;
  });
}
