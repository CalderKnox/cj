import type { Binding } from "@babel/traverse";
import * as t from "@babel/types";
import { evaluateConstant } from "@cj/core/shared/constant-eval.js";

import { intrinsicCallEffects, taggedTemplateEffects } from "./call-op.js";
import type { CallNode } from "./call-shape.js";
import { isCallNode } from "./call-shape.js";
import { EFFECT_CATEGORIES, highest } from "./eff.js";
import type { EffectCategory } from "./eff.js";
import { isExpressionFunction, mayBeObject } from "./op-ast.js";

export { EFFECT_CATEGORIES };

/**
 * 可观测效果分类（MECE）。
 *
 * 分区口径是“效果被观察到的机制”，每个节点 / 语句按最高严重度归入唯一
 * 类别（`classifyExpressionEffects` 同时返回全部命中项，便于审计）：
 *
 * | 类别      | 含义                                             | 典型节点                         |
 * | --------- | ------------------------------------------------ | -------------------------------- |
 * | `none`    | 求值不产生任何可观测效果，也不会抛异常           | 字面量、常量运算、函数创建       |
 * | `read`    | 可能抛异常或触发 getter / Proxy 的读取           | 标识符读、成员读、`this`         |
 * | `bind`    | 绑定 / 提升 / 全局属性创建                       | `var` / `let` / 函数 / 类声明    |
 * | `module`  | 模块链接与实时绑定                               | `import` / `export`              |
 * | `call`    | 调用用户代码（含 new / tagged template / 迭代）  | `f()`、`new C()`、`[...x]`       |
 * | `env`     | 调用宿主环境（时钟 / 随机 / 定时器 / IO / 日志） | `Math.random()`、`setTimeout`    |
 * | `write`   | 修改可达状态                                     | 赋值、自增、`delete`             |
 * | `async`   | 调度 / 微任务顺序                                | `await`、`yield`、`import()`     |
 * | `control` | 非局部控制流（中止、跳转、异常）                 | `throw` / `return` / 循环 / `try`|
 * | `meta`    | 观察或改变语言元层（源码 / 作用域 / 动态代码）   | `eval`、`with`、`Function`       |
 *
 * 对象操作数在 ToPrimitive / ToString / ToPropertyKey 中可能调用用户 valueOf /
 * toString，这类转换记为 `call`；常量操作数上仍会抛异常的运算符（如 `1n + 1`）
 * 记为 `control`；`in` / `instanceof` 可能抛异常或触发 Proxy trap /
 * @@hasInstance，至少记为 `read`。
 *
 * 数组顺序即严重度（后者覆盖前者）。`none` 是唯一允许被结构重建删除的类别。
 */

type EffectSet = Set<EffectCategory>;
type WalkNode = (node: t.Node | null | undefined, found: EffectSet) => void;
type PureExpression = (
  node: t.Node | null | undefined,
  path?: PureExpressionPath | null
) => boolean;

/** isPureExpression 所需的只读 NodePath 投影。 */
export interface PureExpressionPath {
  readonly node: t.Node | null;
  readonly scope: {
    readonly getBinding: (name: string) => Binding | null | undefined;
  };
  readonly findParent: (
    callback: (path: PureExpressionPath) => boolean
  ) => PureExpressionPath | null | undefined;
  readonly isWithStatement: () => boolean;
}

/** 单个表达式 / 语句命中的全部效果类别（按严重度升序）。 */
export function classifyExpressionEffects(node: t.Node | null | undefined) {
  const found: EffectSet = new Set();

  if (node) {
    walkExpression(node, found);
  }

  if (found.size === 0) {
    found.add("none");
  }

  return EFFECT_CATEGORIES.filter((category) => found.has(category));
}

/** 把表达式归入唯一效果类别：取命中的最高严重度。 */
export function classifyExpression(node: t.Node | null | undefined) {
  return highest(classifyExpressionEffects(node));
}

/** 把语句归入唯一效果类别。 */
export function classifyStatement(node: t.Node | null | undefined) {
  const found: EffectSet = new Set();

  if (node) {
    walkStatement(node, found);
  }

  if (found.size === 0) {
    found.add("none");
  }

  return highest(EFFECT_CATEGORIES.filter((category) => found.has(category)));
}

/**
 * 表达式是否**无副作用且不会抛异常**。
 *
 * 这是结构重建的唯一删除依据，因此判定必须保守：
 * - 复用 `evaluateConstant`，它只接受自包含字面量表达式；
 * - 函数 / 箭头函数创建不执行函数体；
 * - 数组 / 对象字面量只允许非计算键、非 spread、纯值；
 * - 唯一放宽的是 `typeof <已初始化 var 绑定>`：读取 var 不会抛异常。
 */
export const isPureExpression: PureExpression = (node, path = null) => {
  if (!node) {
    return false;
  }

  if (evaluateConstant(node).ok) {
    return true;
  }

  if (t.isFunctionExpression(node) || t.isArrowFunctionExpression(node)) {
    return true;
  }

  if (t.isParenthesizedExpression(node)) {
    return isPureExpression(node.expression, path);
  }

  if (t.isSequenceExpression(node)) {
    return node.expressions.every((expression) =>
      isPureExpression(expression, path)
    );
  }

  if (t.isArrayExpression(node)) {
    return node.elements.every(
      (element) =>
        element == null ||
        (!t.isSpreadElement(element) && isPureExpression(element, path))
    );
  }

  if (t.isObjectExpression(node)) {
    return node.properties.every((property) => isPureProperty(property, path));
  }

  if (t.isUnaryExpression(node)) {
    return node.operator === "typeof" && isPureTypeof(node.argument, path);
  }

  return false;
};

function isPureProperty(
  property: t.ObjectExpression["properties"][number],
  path: PureExpressionPath | null
) {
  if (t.isSpreadElement(property) || property.computed) {
    return false;
  }

  if (t.isObjectMethod(property)) {
    return true;
  }

  if (t.isObjectProperty(property)) {
    return isPureExpression(property.value, path);
  }

  return false;
}

function isPureTypeof(
  argument: t.Node | null | undefined,
  path: PureExpressionPath | null
) {
  if (!path || !t.isIdentifier(argument)) {
    return false;
  }

  if (path.findParent((parent) => parent.isWithStatement())) {
    return false;
  }

  const binding = path.scope.getBinding(argument.name);

  // 只有已初始化的 var / 参数 / 函数声明可以安全读取：它们在作用域入口
  // 即初始化，不存在 TDZ。let / const / class / import 仍可能抛。
  //
  // 未绑定标识符**不**安全：全局对象上的访问器属性会在
  // `Object.defineProperty(globalThis, "x", { get() { ... } })` 后由
  // `typeof x` 触发。静态分析无法证明不存在这样的访问器，因此 fail-closed。
  if (!binding) {
    return false;
  }

  return (
    binding.kind === "var" ||
    binding.kind === "param" ||
    binding.kind === "hoisted"
  );
}

function add(found: EffectSet, category: EffectCategory) {
  found.add(category);
}

const LITERAL_TYPES: ReadonlySet<string> = new Set([
  "StringLiteral",
  "NumericLiteral",
  "BooleanLiteral",
  "NullLiteral",
  "BigIntLiteral",
  "RegExpLiteral",
  "DecimalLiteral",
]);

const READ_TYPES: ReadonlySet<string> = new Set([
  "Identifier",
  "ThisExpression",
  "Super",
]);

const walkExpression: WalkNode = (node, found) => {
  if (!node) {
    return;
  }

  // 字面量与函数创建：求值不执行用户代码。
  if (LITERAL_TYPES.has(node.type) || isExpressionFunction(node)) {
    return;
  }

  if (READ_TYPES.has(node.type)) {
    add(found, "read");

    return;
  }

  if (isCallNode(node)) {
    walkCall(node, found);

    return;
  }

  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    walkMember(node, found);

    return;
  }

  if (t.isLogicalExpression(node)) {
    walkPair(node, found);

    return;
  }

  if (t.isBinaryExpression(node)) {
    walkBinary(node, found);

    return;
  }

  if (t.isAwaitExpression(node) || t.isYieldExpression(node)) {
    walkAsync(node, found);

    return;
  }

  if (t.isMetaProperty(node)) {
    add(found, "meta");

    return;
  }

  if (t.isClassExpression(node)) {
    walkClass(node, found);

    return;
  }

  if (t.isTemplateLiteral(node)) {
    // 未标记模板会对每个插值执行 ToString：对象插值可能调用 toString / valueOf。
    if (node.expressions.some((expression) => mayBeObject(expression))) {
      add(found, "call");
    }
    walkAll(node.expressions, found);

    return;
  }

  if (t.isTaggedTemplateExpression(node)) {
    for (const effect of taggedTemplateEffects(node)) {
      add(found, effect);
    }
    walkExpression(node.tag, found);
    walkAll(node.quasi.expressions, found);

    return;
  }

  if (t.isArrayExpression(node)) {
    walkArray(node, found);

    return;
  }

  if (t.isObjectExpression(node)) {
    for (const property of node.properties) {
      walkProperty(property, found);
    }

    return;
  }

  if (t.isSpreadElement(node)) {
    add(found, "call");
    walkExpression(node.argument, found);

    return;
  }

  if (t.isUnaryExpression(node)) {
    walkUnary(node, found);

    return;
  }

  if (t.isUpdateExpression(node)) {
    add(found, "write");
    walkExpression(node.argument, found);

    return;
  }

  if (t.isAssignmentExpression(node)) {
    add(found, "write");
    walkWriteTarget(node.left, found);
    walkExpression(node.right, found);

    return;
  }

  if (t.isConditionalExpression(node)) {
    walkExpression(node.test, found);
    walkExpression(node.consequent, found);
    walkExpression(node.alternate, found);

    return;
  }

  if (t.isSequenceExpression(node)) {
    walkAll(node.expressions, found);

    return;
  }

  if (t.isImportExpression(node)) {
    add(found, "async");
    add(found, "module");
    walkExpression(node.source, found);

    if (node.options) {
      walkExpression(node.options, found);
    }

    return;
  }

  if (t.isParenthesizedExpression(node)) {
    walkExpression(node.expression, found);

    return;
  }

  // 未知节点无法证明安全：归入最高的 meta。
  add(found, "meta");
};

function walkAll(
  nodes: readonly t.Node[] | null | undefined,
  found: EffectSet
) {
  for (const node of nodes ?? []) {
    walkExpression(node, found);
  }
}

function walkPair(
  node: t.LogicalExpression | t.BinaryExpression,
  found: EffectSet
) {
  walkExpression(node.left, found);
  walkExpression(node.right, found);
}

function walkBinary(node: t.BinaryExpression, found: EffectSet) {
  const { operator } = node;

  if (operator === "in" || operator === "instanceof") {
    // 两者都可能抛异常并触发 Proxy trap / @@hasInstance 读取。
    add(found, "read");
    const userCodeSide = operator === "in" ? node.left : node.right;

    if (mayBeObject(userCodeSide)) {
      add(found, "call");
    }
  } else if (
    operator !== "===" &&
    operator !== "!==" &&
    (mayBeObject(node.left) || mayBeObject(node.right))
  ) {
    // Arithmetic / relational / loose equality 会对对象操作数执行 ToPrimitive。
    add(found, "call");
  }

  // 常量操作数却无法求值：运算符本身在该类型组合上抛异常（如 `1n + 1`）。
  if (
    evaluateConstant(node.left).ok &&
    evaluateConstant(node.right).ok &&
    !evaluateConstant(node).ok
  ) {
    add(found, "control");
  }

  walkPair(node, found);
}

function walkUnary(node: t.UnaryExpression, found: EffectSet) {
  if (node.operator === "delete") {
    add(found, "write");
    walkExpression(node.argument, found);

    return;
  }

  // `+` / `-` / `~` 执行 ToNumber：对象操作数可能调用 valueOf / toString。
  if (
    (node.operator === "+" || node.operator === "-" || node.operator === "~") &&
    mayBeObject(node.argument)
  ) {
    add(found, "call");
  }

  // 常量操作数却无法求值：运算符在该类型上抛异常（如 `+1n`）。
  if (evaluateConstant(node.argument).ok && !evaluateConstant(node).ok) {
    add(found, "control");
  }

  walkExpression(node.argument, found);
}

/** 计算属性键会执行 ToPropertyKey：无法证明为原始值的键可能调用 toString / valueOf。 */
function walkComputedKey(node: t.Node | null | undefined, found: EffectSet) {
  if (!node) {
    return;
  }

  if (mayBeObject(node)) {
    add(found, "call");
  }

  walkExpression(node, found);
}

function walkCall(node: CallNode, found: EffectSet) {
  for (const category of intrinsicCallEffects(node)) {
    found.add(category);
  }

  walkExpression(node.callee, found);
  walkAll(node.arguments, found);
}

function walkMember(
  node: t.MemberExpression | t.OptionalMemberExpression,
  found: EffectSet
) {
  add(found, "read");
  walkExpression(node.object, found);

  if (node.computed) {
    walkComputedKey(node.property, found);
  }
}

function walkAsync(
  node: t.AwaitExpression | t.YieldExpression,
  found: EffectSet
) {
  add(found, "async");

  if (
    t.isAwaitExpression(node) ||
    (t.isYieldExpression(node) && node.delegate)
  ) {
    // await 读取 thenable.then；yield* 调用迭代器钩子，均可执行用户代码。
    add(found, "call");
  }

  if (node.argument) {
    walkExpression(node.argument, found);
  }
}

function walkArray(node: t.ArrayExpression, found: EffectSet) {
  for (const element of node.elements) {
    if (!element) {
      continue;
    }

    if (t.isSpreadElement(element)) {
      add(found, "call");
      walkExpression(element.argument, found);
    } else {
      walkExpression(element, found);
    }
  }
}

const walkWriteTarget: WalkNode = (node, found) => {
  if (!node) {
    return;
  }

  if (t.isIdentifier(node)) {
    return; // 写入目标本身不是读取
  }

  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    walkExpression(node.object, found);

    if (node.computed) {
      walkComputedKey(node.property, found);
    }

    return;
  }

  if (t.isObjectPattern(node)) {
    for (const property of node.properties) {
      if (t.isRestElement(property)) {
        walkWriteTarget(property.argument, found);
      } else {
        walkWriteTarget(property.value, found);

        if (property.computed) {
          walkComputedKey(property.key, found);
        }
      }
    }

    return;
  }

  if (t.isArrayPattern(node)) {
    for (const element of node.elements) {
      walkWriteTarget(element, found);
    }

    return;
  }

  if (t.isAssignmentPattern(node)) {
    walkWriteTarget(node.left, found);
    walkExpression(node.right, found);

    return;
  }

  if (t.isRestElement(node)) {
    walkWriteTarget(node.argument, found);

    return;
  }

  walkExpression(node, found);
};

function walkProperty(
  property: t.ObjectExpression["properties"][number],
  found: EffectSet
) {
  if (t.isSpreadElement(property)) {
    add(found, "call");
    walkExpression(property.argument, found);

    return;
  }

  if (property.computed) {
    walkComputedKey(property.key, found);
  }

  if (t.isObjectProperty(property)) {
    walkExpression(property.value, found);
  }
  // ObjectMethod 的 body / params 在创建时不执行；默认参数只在调用时求值。
}

const walkClass = (
  node: t.ClassDeclaration | t.ClassExpression,
  found: EffectSet
) => {
  add(found, "bind");
  walkDecorators(node, found);

  if (node.superClass) {
    walkExpression(node.superClass, found);
    // `extends` 读取父类 prototype，可能命中 Proxy / getter。
    const superValue = evaluateConstant(node.superClass);

    if (!(
      superValue.ok &&
      (superValue.value === null || superValue.value === undefined)
    )) {
      add(found, "call");
    }
  }

  for (const element of node.body.body) {
    walkDecorators(element, found);
    const computed: unknown = Reflect.get(element, "computed");

    if (computed) {
      const key: unknown = Reflect.get(element, "key");

      if (t.isNode(key)) {
        walkComputedKey(key, found);
      }
    }

    if (t.isStaticBlock(element)) {
      for (const statement of element.body) {
        walkStatement(statement, found);
      }
    } else {
      const isStatic: unknown = Reflect.get(element, "static");
      const value: unknown = Reflect.get(element, "value");

      if (isStatic && t.isNode(value)) {
        walkExpression(value, found);
      }
    }
  }
};

/** decorator 在类 / 成员定义时求值并作为函数被调用，必然运行用户代码。 */
function walkDecorators(node: t.Node, found: EffectSet) {
  const decorators: unknown = Reflect.get(node, "decorators");

  if (!Array.isArray(decorators)) {
    return;
  }

  for (const decorator of decorators) {
    add(found, "call");
    const expression: unknown =
      decorator && typeof decorator === "object"
        ? Reflect.get(decorator, "expression")
        : null;

    if (t.isNode(expression)) {
      walkExpression(expression, found);
    } else {
      add(found, "meta");
    }
  }
}

function walkDeclarationStatement(node: t.Node, found: EffectSet) {
  if (t.isVariableDeclaration(node)) {
    add(found, "bind");

    for (const declaration of node.declarations) {
      // 解构模式的计算键与默认值在声明时求值，可能包含用户调用。
      if (declaration.id) {
        walkWriteTarget(declaration.id, found);
      }
      if (declaration.init) {
        walkExpression(declaration.init, found);
      }
    }

    return true;
  }

  if (t.isFunctionDeclaration(node)) {
    add(found, "bind");

    return true;
  }

  if (t.isClassDeclaration(node)) {
    walkClass(node, found);

    return true;
  }

  if (t.isImportDeclaration(node)) {
    add(found, "module");

    if (node.source) {
      walkExpression(node.source, found);
    }

    return true;
  }

  if (t.isExportNamedDeclaration(node)) {
    add(found, "module");

    if (node.declaration) {
      walkStatement(node.declaration, found);
    }
    if (node.source) {
      walkExpression(node.source, found);
    }

    return true;
  }

  if (t.isExportAllDeclaration(node)) {
    add(found, "module");

    if (node.source) {
      walkExpression(node.source, found);
    }

    return true;
  }

  if (t.isExportDefaultDeclaration(node)) {
    add(found, "module");

    if (node.declaration) {
      // 默认导出可以是表达式（`export default f()`），不是语句。
      if (t.isExpression(node.declaration)) {
        walkExpression(node.declaration, found);
      } else {
        walkStatement(node.declaration, found);
      }
    }

    return true;
  }

  return false;
}

function walkBranchStatement(node: t.Node, found: EffectSet) {
  if (t.isIfStatement(node)) {
    add(found, "control");
    walkExpression(node.test, found);
    walkStatement(node.consequent, found);

    if (node.alternate) {
      walkStatement(node.alternate, found);
    }

    return true;
  }

  if (t.isWhileStatement(node) || t.isDoWhileStatement(node)) {
    add(found, "control");
    walkExpression(node.test, found);
    walkStatement(node.body, found);

    return true;
  }

  if (t.isForStatement(node)) {
    add(found, "control");

    if (node.init) {
      if (t.isVariableDeclaration(node.init)) {
        walkStatement(node.init, found);
      } else {
        walkExpression(node.init, found);
      }
    }

    if (node.test) {
      walkExpression(node.test, found);
    }
    if (node.update) {
      walkExpression(node.update, found);
    }
    walkStatement(node.body, found);

    return true;
  }

  if (t.isForInStatement(node) || t.isForOfStatement(node)) {
    add(found, "control");

    if (t.isVariableDeclaration(node.left)) {
      walkStatement(node.left, found);
    } else {
      walkWriteTarget(node.left, found);
    }
    walkExpression(node.right, found);
    walkStatement(node.body, found);

    return true;
  }

  if (t.isSwitchStatement(node)) {
    add(found, "control");
    walkExpression(node.discriminant, found);

    for (const branch of node.cases) {
      if (branch.test) {
        walkExpression(branch.test, found);
      }
      for (const statement of branch.consequent) {
        walkStatement(statement, found);
      }
    }

    return true;
  }

  if (t.isTryStatement(node)) {
    add(found, "control");
    walkStatement(node.block, found);

    if (node.handler) {
      if (node.handler.param) {
        walkWriteTarget(node.handler.param, found);
      }

      for (const statement of node.handler.body.body) {
        walkStatement(statement, found);
      }
    }

    if (node.finalizer) {
      walkStatement(node.finalizer, found);
    }

    return true;
  }

  return false;
}

function walkAbruptStatement(node: t.Node, found: EffectSet) {
  if (t.isThrowStatement(node) || t.isReturnStatement(node)) {
    add(found, "control");

    if (node.argument) {
      walkExpression(node.argument, found);
    }

    return true;
  }

  if (t.isBreakStatement(node) || t.isContinueStatement(node)) {
    add(found, "control");

    return true;
  }

  if (t.isLabeledStatement(node)) {
    walkStatement(node.body, found);

    return true;
  }

  if (t.isBlockStatement(node)) {
    for (const statement of node.body) {
      walkStatement(statement, found);
    }

    return true;
  }

  if (t.isWithStatement(node)) {
    add(found, "meta");
    walkExpression(node.object, found);
    walkStatement(node.body, found);

    return true;
  }

  return false;
}

const walkStatement: WalkNode = (node, found) => {
  if (!node) {
    return;
  }

  if (t.isExpressionStatement(node)) {
    walkExpression(node.expression, found);

    return;
  }

  if (
    walkDeclarationStatement(node, found) ||
    walkBranchStatement(node, found) ||
    walkAbruptStatement(node, found)
  ) {
    return;
  }

  if (t.isEmptyStatement(node)) {
    return;
  }

  add(found, "meta");
};
