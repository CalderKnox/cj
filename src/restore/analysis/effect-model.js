import * as t from "@babel/types";

import { evaluateConstant } from "../transformer/expression/evaluator.js";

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
export const EFFECT_CATEGORIES = Object.freeze([
  "none",
  "read",
  "bind",
  "module",
  "call",
  "env",
  "write",
  "async",
  "control",
  "meta",
]);

const SEVERITY = new Map(
  EFFECT_CATEGORIES.map((category, index) => [category, index])
);

const ENV_CALLEES = new Set([
  "setTimeout",
  "setInterval",
  "setImmediate",
  "clearTimeout",
  "clearInterval",
  "queueMicrotask",
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "Worker",
  "requestAnimationFrame",
  "alert",
  "confirm",
  "prompt",
  "print",
  "require",
]);

const ENV_MEMBERS = new Map([
  ["console", null],
  ["performance", null],
  ["crypto", null],
  ["process", null],
  ["Math", new Set(["random"])],
  ["Date", new Set(["now"])],
]);

/** 单个表达式 / 语句命中的全部效果类别（按严重度升序）。 */
export function classifyExpressionEffects(node) {
  const found = new Set();

  if (node) {
    walkExpression(node, found);
  }

  if (found.size === 0) {
    found.add("none");
  }

  return EFFECT_CATEGORIES.filter((category) => found.has(category));
}

/**
 * 把表达式归入唯一效果类别：取命中的最高严重度。
 * @param {import("@babel/types").Node} node
 * @returns {typeof EFFECT_CATEGORIES[number]}
 */
export function classifyExpression(node) {
  return highest(classifyExpressionEffects(node));
}

/**
 * 把语句归入唯一效果类别。
 * @param {import("@babel/types").Node} node
 */
export function classifyStatement(node) {
  const found = new Set();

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
 *
 * @param {import("@babel/types").Node} node
 * @param {import("@babel/traverse").NodePath | null} [path]
 * @returns {boolean}
 */
export function isPureExpression(node, path = null) {
  if (!node) {
    return false;
  }

  if (evaluateConstant(node).ok) {
    return true;
  }

  switch (node.type) {
    case "FunctionExpression":
    case "ArrowFunctionExpression": {
      return true;
    }

    case "ParenthesizedExpression": {
      return isPureExpression(node.expression, path);
    }

    case "SequenceExpression": {
      return node.expressions.every((expression) =>
        isPureExpression(expression, path)
      );
    }

    case "ArrayExpression": {
      return node.elements.every(
        (element) =>
          element == null ||
          (element.type !== "SpreadElement" && isPureExpression(element, path))
      );
    }

    case "ObjectExpression": {
      return node.properties.every((property) =>
        isPureProperty(property, path)
      );
    }

    case "UnaryExpression": {
      return node.operator === "typeof" && isPureTypeof(node.argument, path);
    }

    default: {
      return false;
    }
  }
}

function isPureProperty(property, path) {
  if (property.type === "SpreadElement") {
    return false;
  }

  if (property.computed) {
    return false;
  }

  if (property.type === "ObjectMethod") {
    return true;
  }

  if (property.type === "ObjectProperty") {
    return isPureExpression(property.value, path);
  }

  return false;
}

function isPureTypeof(argument, path) {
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

function highest(categories) {
  let best = "none";

  for (const category of categories) {
    if ((SEVERITY.get(category) ?? 0) > (SEVERITY.get(best) ?? 0)) {
      best = category;
    }
  }

  return best;
}

function add(found, category) {
  found.add(category);
}

const LITERAL_TYPES = new Set([
  "StringLiteral",
  "NumericLiteral",
  "BooleanLiteral",
  "NullLiteral",
  "BigIntLiteral",
  "RegExpLiteral",
  "DecimalLiteral",
]);

const FUNCTION_TYPES = new Set([
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

const READ_TYPES = new Set(["Identifier", "ThisExpression", "Super"]);

const CALL_TYPES = new Set([
  "CallExpression",
  "NewExpression",
  "OptionalCallExpression",
]);

const MEMBER_TYPES = new Set(["MemberExpression", "OptionalMemberExpression"]);
const ASYNC_TYPES = new Set(["AwaitExpression", "YieldExpression"]);

/** 求值可能得到对象（从而在强制转换时调用 valueOf / toString / @@toPrimitive）。 */
function mayBeObject(node) {
  if (!node) {
    return false;
  }

  switch (node.type) {
    case "ObjectExpression":
    case "ArrayExpression":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
    case "RegExpLiteral":
    case "ClassExpression": {
      return true;
    }

    case "ParenthesizedExpression": {
      return mayBeObject(node.expression);
    }

    case "SequenceExpression": {
      return mayBeObject(node.expressions.at(-1));
    }

    case "ConditionalExpression": {
      return mayBeObject(node.consequent) || mayBeObject(node.alternate);
    }

    case "LogicalExpression": {
      return mayBeObject(node.left) || mayBeObject(node.right);
    }

    default: {
      // 标识符 / 调用等已经由 read / call 覆盖，不会落入 `none`。
      return false;
    }
  }
}

function walkExpression(node, found) {
  if (!node) {
    return;
  }

  const { type } = node;

  // 字面量与函数创建：求值不执行用户代码。
  if (LITERAL_TYPES.has(type) || FUNCTION_TYPES.has(type)) {
    return;
  }

  if (READ_TYPES.has(type)) {
    add(found, "read");

    return;
  }

  if (CALL_TYPES.has(type)) {
    return walkCall(node, found);
  }

  if (MEMBER_TYPES.has(type)) {
    return walkMember(node, found);
  }

  if (type === "LogicalExpression") {
    return walkPair(node, found);
  }

  if (type === "BinaryExpression") {
    return walkBinary(node, found);
  }

  if (ASYNC_TYPES.has(type)) {
    return walkAsync(node, found);
  }

  switch (type) {
    case "MetaProperty": {
      add(found, "meta");

      return;
    }

    case "ClassExpression": {
      walkClass(node, found);

      return;
    }

    case "TemplateLiteral": {
      // 未标记模板会对每个插值执行 ToString：对象插值可能调用 toString / valueOf。
      if (node.expressions.some((expression) => mayBeObject(expression))) {
        add(found, "call");
      }
      walkAll(node.expressions, found);

      return;
    }

    case "TaggedTemplateExpression": {
      add(found, "call");
      walkExpression(node.tag, found);
      walkAll(node.quasi.expressions, found);

      return;
    }

    case "ArrayExpression": {
      walkArray(node, found);

      return;
    }

    case "ObjectExpression": {
      for (const property of node.properties) {
        walkProperty(property, found);
      }
      return;
    }

    case "SpreadElement": {
      add(found, "call");
      walkExpression(node.argument, found);

      return;
    }

    case "UnaryExpression": {
      walkUnary(node, found);

      return;
    }

    case "UpdateExpression": {
      add(found, "write");
      walkExpression(node.argument, found);

      return;
    }

    case "AssignmentExpression": {
      add(found, "write");
      walkWriteTarget(node.left, found);
      walkExpression(node.right, found);

      return;
    }

    case "ConditionalExpression": {
      walkExpression(node.test, found);
      walkExpression(node.consequent, found);
      walkExpression(node.alternate, found);

      return;
    }

    case "SequenceExpression": {
      walkAll(node.expressions, found);

      return;
    }

    case "ImportExpression": {
      add(found, "async");
      add(found, "module");
      walkExpression(node.source, found);

      return;
    }

    case "ParenthesizedExpression": {
      walkExpression(node.expression, found);

      return;
    }

    default: {
      // 未知节点无法证明安全：归入最高的 meta。
      add(found, "meta");
    }
  }
}

function walkAll(nodes, found) {
  for (const node of nodes ?? []) {
    walkExpression(node, found);
  }
}

function walkPair(node, found) {
  walkExpression(node.left, found);
  walkExpression(node.right, found);
}

function walkBinary(node, found) {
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

function walkUnary(node, found) {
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

/** 计算属性键会执行 ToPropertyKey：对象键可能调用 toString / valueOf。 */
function walkComputedKey(node, found) {
  if (!node) {
    return;
  }

  if (mayBeObject(node)) {
    add(found, "call");
  }

  walkExpression(node, found);
}

function walkCall(node, found) {
  add(found, "call");

  if (isMetaCallee(node.callee)) {
    add(found, "meta");
  }

  if (isEnvCallee(node.callee)) {
    add(found, "env");
  }

  walkExpression(node.callee, found);
  walkAll(node.arguments, found);
}

function walkMember(node, found) {
  add(found, "read");
  walkExpression(node.object, found);

  if (node.computed) {
    walkComputedKey(node.property, found);
  }
}

function walkAsync(node, found) {
  add(found, "async");

  if (node.argument) {
    walkExpression(node.argument, found);
  }
}

function walkArray(node, found) {
  for (const element of node.elements) {
    if (!element) {
      continue;
    }

    if (element.type === "SpreadElement") {
      add(found, "call");
      walkExpression(element.argument, found);
    } else {
      walkExpression(element, found);
    }
  }
}

function walkWriteTarget(node, found) {
  if (!node) {
    return;
  }

  if (node.type === "Identifier") {
    return;
  } // 写入目标本身不是读取

  if (
    node.type === "MemberExpression" ||
    node.type === "OptionalMemberExpression"
  ) {
    walkExpression(node.object, found);

    if (node.computed) {
      walkExpression(node.property, found);
    }

    return;
  }

  if (node.type === "ObjectPattern") {
    for (const property of node.properties) {
      if (property.type === "RestElement") {
        walkWriteTarget(property.argument, found);
      } else {
        walkWriteTarget(property.value, found);
      }

      if (property.computed) {
        walkComputedKey(property.key, found);
      }
    }

    return;
  }

  if (node.type === "ArrayPattern") {
    for (const element of node.elements) {
      walkWriteTarget(element, found);
    }

    return;
  }

  if (node.type === "AssignmentPattern") {
    walkWriteTarget(node.left, found);
    walkExpression(node.right, found);

    return;
  }

  if (node.type === "RestElement") {
    walkWriteTarget(node.argument, found);

    return;
  }

  walkExpression(node, found);
}

function walkProperty(property, found) {
  if (property.type === "SpreadElement") {
    add(found, "call");
    walkExpression(property.argument, found);

    return;
  }

  if (property.computed) {
    walkComputedKey(property.key, found);
  }

  if (property.type === "ObjectProperty") {
    walkExpression(property.value, found);
  }
  // ObjectMethod 的 body / params 在创建时不执行；默认参数只在调用时求值。
}

function walkClass(node, found) {
  add(found, "bind");

  if (node.superClass) {
    walkExpression(node.superClass, found);
  }

  for (const element of node.body.body) {
    if (element.computed) {
      walkComputedKey(element.key, found);
    }

    if (element.type === "StaticBlock") {
      for (const statement of element.body) {
        walkStatement(statement, found);
      }
    } else if (element.static && element.value) {
      walkExpression(element.value, found);
    }
  }
}

function walkStatement(node, found) {
  switch (node.type) {
    case "ExpressionStatement": {
      walkExpression(node.expression, found);

      return;
    }

    case "VariableDeclaration": {
      add(found, "bind");

      for (const declaration of node.declarations) {
        if (declaration.init) {
          walkExpression(declaration.init, found);
        }
      }

      return;
    }

    case "FunctionDeclaration": {
      add(found, "bind");

      return;
    }

    case "ClassDeclaration": {
      walkClass(node, found);

      return;
    }

    case "ImportDeclaration":
    case "ExportNamedDeclaration":
    case "ExportAllDeclaration": {
      add(found, "module");

      if (node.declaration) {
        walkStatement(node.declaration, found);
      }
      if (node.source) {
        walkExpression(node.source, found);
      }
      return;
    }

    case "ExportDefaultDeclaration": {
      add(found, "module");

      if (node.declaration) {
        // 默认导出可以是表达式（`export default f()`），不是语句。
        if (t.isExpression(node.declaration)) {
          walkExpression(node.declaration, found);
        } else {
          walkStatement(node.declaration, found);
        }
      }

      return;
    }

    case "IfStatement": {
      add(found, "control");
      walkExpression(node.test, found);
      walkStatement(node.consequent, found);

      if (node.alternate) {
        walkStatement(node.alternate, found);
      }
      return;
    }

    case "WhileStatement":
    case "DoWhileStatement": {
      add(found, "control");
      walkExpression(node.test, found);
      walkStatement(node.body, found);

      return;
    }

    case "ForStatement": {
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

      return;
    }

    case "ForInStatement":
    case "ForOfStatement": {
      add(found, "control");

      if (t.isVariableDeclaration(node.left)) {
        walkStatement(node.left, found);
      } else {
        walkWriteTarget(node.left, found);
      }
      walkExpression(node.right, found);
      walkStatement(node.body, found);

      return;
    }

    case "SwitchStatement": {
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

      return;
    }

    case "TryStatement": {
      add(found, "control");
      walkStatement(node.block, found);

      if (node.handler) {
        for (const statement of node.handler.body.body) {
          walkStatement(statement, found);
        }
      }

      if (node.finalizer) {
        walkStatement(node.finalizer, found);
      }
      return;
    }

    case "ThrowStatement":
    case "ReturnStatement":
    case "BreakStatement":
    case "ContinueStatement": {
      add(found, "control");

      if (node.argument) {
        walkExpression(node.argument, found);
      }
      return;
    }

    case "LabeledStatement": {
      walkStatement(node.body, found);

      return;
    }

    case "BlockStatement": {
      for (const statement of node.body) {
        walkStatement(statement, found);
      }
      return;
    }

    case "WithStatement": {
      add(found, "meta");
      walkExpression(node.object, found);
      walkStatement(node.body, found);

      return;
    }

    case "DebuggerStatement": {
      add(found, "meta");

      return;
    }

    case "EmptyStatement": {
      return;
    }

    default: {
      add(found, "meta");
    }
  }
}

function isMetaCallee(callee) {
  if (t.isIdentifier(callee, { name: "eval" })) {
    return true;
  }

  if (t.isIdentifier(callee, { name: "Function" })) {
    return true;
  }

  return (
    t.isMemberExpression(callee) &&
    t.isIdentifier(callee.object, { name: "Function" }) &&
    !callee.computed &&
    t.isIdentifier(callee.property) &&
    (callee.property.name === "prototype" ||
      callee.property.name === "constructor")
  );
}

function isEnvCallee(callee) {
  if (t.isIdentifier(callee)) {
    return ENV_CALLEES.has(callee.name);
  }

  if (!t.isMemberExpression(callee) && !t.isOptionalMemberExpression(callee)) {
    return false;
  }

  if (callee.computed || !t.isIdentifier(callee.object)) {
    return false;
  }

  const members = ENV_MEMBERS.get(callee.object.name);

  if (members === undefined) {
    return false;
  }

  if (!t.isIdentifier(callee.property)) {
    return false;
  }

  return members === null || members.has(callee.property.name);
}
