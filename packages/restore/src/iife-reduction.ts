import traverseModule from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

const traverse = traverseModule;

const UNSAFE_IIFE_TYPES = new Set([
  "ReturnStatement",
  "ThisExpression",
  "Super",
  "MetaProperty",
  "AwaitExpression",
  "YieldExpression",
  "BreakStatement",
  "ContinueStatement",
  "FunctionDeclaration",
  "ClassDeclaration",
  "WithStatement",
]);

/** 分析无参 IIFE 时的可选守卫。 */
interface IifeOptions {
  allowTrailingReturn?: boolean;
  allowTopLevelVar?: boolean;
  allowVar?: boolean;
}

/** `buildHoistedBlock` 的写入策略。 */
interface HoistBlockOptions {
  assignUndefined?: boolean;
}

/** 已验证可解包的无参 IIFE 结构。 */
interface IifeAnalysis {
  callee: t.FunctionExpression | t.ArrowFunctionExpression;
  body: t.BlockStatement;
  params: t.Identifier[];
  args: t.Expression[];
  trailingReturn: t.ReturnStatement | null;
  convertVars: boolean;
}

/**
 * 无参 IIFE 的静态分析。
 *
 * - 返回 `{ body, trailingReturn }`；
 * - 尾部 `return` 只有在 `allowTrailingReturn` 时才有资格被转换成
 *   ExpressionStatement（调用的返回值在语句位置被丢弃）；
 * - 顶层 `var`、命名函数表达式、directive 与危险节点都会让候选失效。
 */
function analyzeIife(node: t.Node, options: IifeOptions = {}) {
  if (!t.isExpressionStatement(node)) {
    return null;
  }

  return analyzeIifeCall(node.expression, options);
}

function analyzeIifeCall(
  node: t.Node | null | undefined,
  options: IifeOptions = {}
) {
  if (!t.isCallExpression(node)) {
    return null;
  }

  const callee = node.callee;

  if (!t.isFunctionExpression(callee) && !t.isArrowFunctionExpression(callee)) {
    return null;
  }

  // 命名函数表达式的名字绑定只存在于函数内部；解包会丢失该绑定。
  if (
    (t.isFunctionExpression(callee) && callee.id) ||
    callee.async ||
    callee.generator
  ) {
    return null;
  }

  const body = callee.body;

  if (!t.isBlockStatement(body) || (body.directives ?? []).length > 0) {
    return null;
  }

  const resolvedParameters = resolveIifeParameters(
    callee,
    node.arguments,
    body
  );

  if (!resolvedParameters) {
    return null;
  }

  const { params, args } = resolvedParameters;

  let trailingReturn: t.ReturnStatement | null = null;
  let convertVars = false;
  const varNames = new Set<string>();
  const varDeclarators: t.VariableDeclarator[] = [];

  for (let index = 0; index < body.body.length; index++) {
    const statement = body.body[index];

    if (!statement) {
      continue;
    }

    if (t.isReturnStatement(statement)) {
      const isLast = index === body.body.length - 1;

      if (!options.allowTrailingReturn || !isLast) {
        return null;
      }

      trailingReturn = statement;

      if (
        statement.argument &&
        containsUnsafeNode(statement.argument, {
          ...options,
          allowVar: false,
        })
      ) {
        return null;
      }

      continue;
    }

    // 顶层 var 可以转换为块级 let；嵌套 var 仍然拒绝（提升目标不同）。
    if (t.isVariableDeclaration(statement) && statement.kind === "var") {
      if (!options.allowTopLevelVar) {
        return null;
      }

      convertVars = true;

      for (const declarator of statement.declarations) {
        if (
          !t.isIdentifier(declarator.id) ||
          varNames.has(declarator.id.name)
        ) {
          return null;
        }

        varNames.add(declarator.id.name);
        varDeclarators.push(declarator);

        if (
          declarator.init &&
          containsUnsafeNode(declarator.init, {
            ...options,
            allowVar: false,
          })
        ) {
          return null;
        }
      }

      continue;
    }

    if (containsUnsafeNode(statement, { ...options, allowVar: false })) {
      return null;
    }
  }

  // var → let 会把函数入口的 undefined 初始化推迟到声明处；声明之前的
  // 读取 / typeof / 写入 / 计算键会从“读到 undefined”变成 TDZ ReferenceError。
  if (convertVars && !varConversionPreservesTdz(body, varDeclarators)) {
    return null;
  }

  return {
    callee,
    body,
    params,
    args,
    trailingReturn,
    convertVars,
  };
}

function resolveIifeParameters(
  callee: t.FunctionExpression | t.ArrowFunctionExpression,
  rawArgs: readonly t.Node[],
  body: t.BlockStatement
) {
  const params = callee.params;
  const args = rawArgs;

  if (
    !allIdentifiers(params) ||
    args.some((argument) => t.isSpreadElement(argument)) ||
    params.length !== args.length ||
    !allExpressions(args)
  ) {
    return null;
  }

  // 重复参数在 sloppy 函数里合法（后者覆盖前者）；物化成 let 会产生重复
  // 声明语法错误，而 inline 替换 findIndex 会选错参数。
  if (!hasUniqueParameterNames(params)) {
    return null;
  }

  // 参数物化会在 block 开头绑定 `let param = arg;`。实参若引用同名参数
  // （外层变量被新 let 遮蔽成 TDZ）或含直接 eval（会看见新增的 block 绑定），
  // 求值结果就会改变。
  if (params.length > 0 && argumentsConflictWithParams(args, params)) {
    return null;
  }

  // 块内 `let param` 不能与 body 里同名的 var / function 声明共存。
  if (params.some((param) => bodyDeclaresName(body, param.name))) {
    return null;
  }

  return { params, args };
}

function hasUniqueParameterNames(params: readonly t.Identifier[]) {
  const names = new Set<string>();

  for (const param of params) {
    if (names.has(param.name)) {
      return false;
    }

    names.add(param.name);
  }

  return true;
}

function buildIifeBlock(analysis: IifeAnalysis) {
  const statements: t.Statement[] = [];

  if (analysis.params.length > 0) {
    statements.push(letParamsDeclaration(analysis));
  }

  statements.push(...cloneBodyStatements(analysis));

  if (analysis.trailingReturn?.argument) {
    statements.push(
      t.expressionStatement(t.cloneNode(analysis.trailingReturn.argument, true))
    );
  }

  return t.blockStatement(statements);
}

function cloneBodyStatements(analysis: IifeAnalysis) {
  return analysis.body.body
    .filter((statement) => statement !== analysis.trailingReturn)
    .map((statement) => {
      if (
        analysis.convertVars &&
        t.isVariableDeclaration(statement) &&
        statement.kind === "var"
      ) {
        return t.variableDeclaration(
          "let",
          statement.declarations.map((declarator) =>
            t.cloneNode(declarator, true)
          )
        );
      }

      return t.cloneNode(statement, true);
    });
}

function letParamsDeclaration(analysis: IifeAnalysis) {
  return t.variableDeclaration(
    "let",
    analysis.params.map((param, index) =>
      t.variableDeclarator(
        t.cloneNode(param, true),
        t.cloneNode(analysis.args[index], true) ?? null
      )
    )
  );
}

/**
 * 把 IIFE 的 body 提升到语句序列，并把 return 值写入 target。
 * `assignUndefined` 为 true 时，没有 return 的 IIFE 也要显式写入
 * `target = void 0`（赋值表达式需要模拟 `y = undefined`）。
 */
function buildHoistedBlock(
  analysis: IifeAnalysis,
  target: t.Identifier,
  options: HoistBlockOptions = {}
) {
  const statements: t.Statement[] = [];

  if (analysis.params.length > 0) {
    statements.push(letParamsDeclaration(analysis));
  }

  statements.push(...cloneBodyStatements(analysis));

  if (analysis.trailingReturn) {
    if (analysis.trailingReturn.argument) {
      statements.push(
        t.expressionStatement(
          t.assignmentExpression(
            "=",
            t.cloneNode(target, true),
            t.cloneNode(analysis.trailingReturn.argument, true)
          )
        )
      );
    } else if (options.assignUndefined) {
      statements.push(assignUndefined(target));
    }
  } else if (options.assignUndefined) {
    statements.push(assignUndefined(target));
  }

  return t.blockStatement(statements);
}

function assignUndefined(target: t.Identifier) {
  return t.expressionStatement(
    t.assignmentExpression(
      "=",
      t.cloneNode(target, true),
      t.unaryExpression("void", t.numericLiteral(0))
    )
  );
}

/**
 * body 内（不进入嵌套函数体）是否存在与 `name` 同名的 var / function 声明。
 * 参数在解包后会变成块级 `let`，同名 var/function 会造成语法冲突。
 */
function bodyDeclaresName(block: t.BlockStatement, name: string) {
  const stack: t.Node[] = [...block.body];

  while (stack.length > 0) {
    const current = stack.pop();

    if (!current || typeof current !== "object") {
      continue;
    }

    if (t.isVariableDeclaration(current)) {
      for (const declarator of current.declarations) {
        if (t.isIdentifier(declarator.id, { name })) {
          return true;
        }
      }
    }

    if (
      (t.isFunctionDeclaration(current) || t.isClassDeclaration(current)) &&
      current.id?.name === name
    ) {
      return true;
    }

    // 参数 / 局部绑定在嵌套函数作用域内，不与外层 block 的 let 冲突。
    if (t.isFunction(current)) {
      continue;
    }

    for (const key of t.VISITOR_KEYS[current.type] ?? []) {
      const child = Reflect.get(current, key);

      if (Array.isArray(child)) {
        for (const item of child) {
          if (isBabelNode(item)) {
            stack.push(item);
          }
        }
      } else if (isBabelNode(child)) {
        stack.push(child);
      }
    }
  }

  return false;
}

function iifeOverhead(node: t.Node, options: IifeOptions = {}) {
  const analysis = analyzeIife(node, options);

  if (!analysis) {
    return 0;
  }

  const start = node.start ?? 0;
  const end = node.end ?? 0;
  const bodyStart = analysis.body.start ?? 0;
  const bodyEnd = analysis.body.end ?? 0;

  return Math.max(0, end - start - (bodyEnd - bodyStart));
}

function containsUnsafeNode(node: t.Node, options: IifeOptions = {}) {
  const stack: t.Node[] = [node];

  while (stack.length > 0) {
    const current = stack.pop();

    if (!current || typeof current !== "object") {
      continue;
    }

    if (UNSAFE_IIFE_TYPES.has(current.type)) {
      return true;
    }

    if (
      current.type === "VariableDeclaration" &&
      current.kind === "var" &&
      !options.allowVar
    ) {
      return true;
    }

    if (
      current.type === "Identifier" &&
      (current.name === "arguments" || current.name === "eval")
    ) {
      return true;
    }

    for (const key of t.VISITOR_KEYS[current.type] ?? []) {
      const child = Reflect.get(current, key);

      if (Array.isArray(child)) {
        for (const item of child) {
          if (isBabelNode(item)) {
            stack.push(item);
          }
        }
      } else if (isBabelNode(child)) {
        stack.push(child);
      }
    }
  }

  return false;
}

/**
 * 单 return 的无参 IIFE 调用：`(function(){ return E; })()` → `E`。
 * 只处理表达式位置；多语句 body 走 `analyzeIife` 的 block 解包。
 */
function inlineIifeExpression(node: t.Node | null | undefined) {
  if (!t.isCallExpression(node)) {
    return null;
  }

  const callee = node.callee;

  if (!t.isFunctionExpression(callee) && !t.isArrowFunctionExpression(callee)) {
    return null;
  }

  if (
    (t.isFunctionExpression(callee) && callee.id) ||
    callee.async ||
    callee.generator
  ) {
    return null;
  }

  // 箭头函数表达式体：(() => E)() → E
  if (t.isArrowFunctionExpression(callee) && !t.isBlockStatement(callee.body)) {
    if (callee.params.length !== 0 || node.arguments.length !== 0) {
      return null;
    }

    if (containsUnsafeNode(callee.body, { allowVar: false })) {
      return null;
    }

    return callee.body;
  }

  if (!t.isBlockStatement(callee.body)) {
    return null;
  }

  const analysis = analyzeIifeCall(node, {
    allowVar: false,
    allowTrailingReturn: true,
  });

  if (
    !analysis ||
    !analysis.trailingReturn ||
    analysis.body.body.length !== 1
  ) {
    return null;
  }

  const argument = analysis.trailingReturn.argument;

  if (!argument || containsUnsafeNode(argument, { allowVar: false })) {
    return null;
  }

  if (analysis.params.length === 0) {
    return argument;
  }

  // 只有字面量实参才做替换：没有 getter / 求值顺序 / 捕获风险。
  if (!analysis.args.every((value) => isPrimitiveLiteral(value))) {
    return null;
  }

  return substituteParameters(argument, analysis.params, analysis.args);
}

function substituteParameters(
  expression: t.Expression,
  params: t.Identifier[],
  args: t.Expression[]
) {
  const file = t.file(
    t.program([t.expressionStatement(t.cloneNode(expression, true))])
  );

  if (!parametersSafeToSubstitute(file, params)) {
    return null;
  }

  traverse(file, {
    ReferencedIdentifier(path) {
      const index = params.findIndex((param) => param.name === path.node.name);

      if (index < 0) {
        return;
      }

      // 嵌套函数里的同名绑定不是 IIFE 参数，不能替换。
      if (path.scope.getBinding(path.node.name)) {
        return;
      }

      if (path.parentPath.isObjectProperty({ shorthand: true })) {
        path.parentPath.replaceWith(
          t.objectProperty(
            t.identifier(path.node.name),
            t.cloneNode(args[index], true) ?? t.identifier("undefined")
          )
        );

        return;
      }

      path.replaceWith(
        t.cloneNode(args[index], true) ?? t.identifier("undefined")
      );
    },
  });

  const [statement] = file.program.body;

  if (statement && t.isExpressionStatement(statement)) {
    return statement.expression;
  }

  return null;
}

function hoistableIifeInitializer(path: NodePath<t.VariableDeclarator>) {
  const declarationPath = path.parentPath;

  if (
    !declarationPath?.isVariableDeclaration() ||
    declarationPath.node.declarations.length !== 1
  ) {
    return null;
  }

  // 只处理 `var` 目标：`let` 目标的原程序在 IIFE body 执行期间仍处于 TDZ，
  // 先声明再执行 body 会把 TDZ ReferenceError 改成已初始化的 undefined
  // （直接引用或提前创建的闭包都能观察到），因此 fail-closed 拒绝。
  if (declarationPath.node.kind !== "var" || !t.isIdentifier(path.node.id)) {
    return null;
  }

  const parent = declarationPath.parentPath;

  if (!parent?.isProgram() && !parent?.isBlockStatement()) {
    return null;
  }

  const analysis = analyzeIifeCall(path.node.init, {
    allowVar: false,
    allowTopLevelVar: true,
    allowTrailingReturn: true,
  });

  if (!analysis) {
    return null;
  }

  // 单 return 的表达式位置优先走更小的 inline 候选。
  if (inlineIifeExpression(path.node.init)) {
    return null;
  }

  const target = path.node.id.name;

  if (
    analysis.params.some((param) => param.name === target) ||
    bodyDeclaresName(analysis.body, target)
  ) {
    return null;
  }

  return { analysis };
}

function hoistableIifeAssignment(node: t.Node | null | undefined) {
  if (
    !t.isAssignmentExpression(node) ||
    node.operator !== "=" ||
    !t.isIdentifier(node.left)
  ) {
    return null;
  }

  const analysis = analyzeIifeCall(node.right, {
    allowVar: false,
    allowTopLevelVar: true,
    allowTrailingReturn: true,
  });

  if (!analysis || inlineIifeExpression(node.right)) {
    return null;
  }

  const target = node.left.name;

  if (
    analysis.params.some((param) => param.name === target) ||
    bodyDeclaresName(analysis.body, target)
  ) {
    return null;
  }

  return { analysis, target: node.left };
}

function argumentsConflictWithParams(
  args: readonly t.Expression[],
  params: readonly t.Identifier[]
) {
  const names = new Set(params.map((param) => param.name));

  // 直接 eval 在新 block 词法环境里执行，会看到参数物化新增的绑定。
  names.add("eval");

  return args.some((argument) => expressionReferencesNames(argument, names));
}

/** 表达式里是否存在解析到外层（合成文件作用域之外）的指定标识符引用。 */
function expressionReferencesNames(
  expression: t.Expression,
  names: ReadonlySet<string>
) {
  const file = t.file(
    t.program([
      t.expressionStatement(t.arrayExpression([t.cloneNode(expression, true)])),
    ])
  );
  let found = false;

  traverse(file, {
    Identifier(path: NodePath<t.Identifier>) {
      if (found || !names.has(path.node.name)) {
        return;
      }

      if (isNonReferenceIdentifier(path)) {
        return;
      }

      if (path.scope.getBinding(path.node.name)) {
        return;
      }

      found = true;
      path.stop();
    },
  });

  return found;
}

/** 该标识符在当前表达式上下文里是否是纯读取（而非写入 / 删除等目标）。 */
function parametersSafeToSubstitute(
  file: t.File,
  params: readonly t.Identifier[]
) {
  const names = new Set(params.map((param) => param.name));
  let safe = true;

  traverse(file, {
    Identifier(path: NodePath<t.Identifier>) {
      if (!safe) {
        path.stop();
        return;
      }

      if (!names.has(path.node.name)) {
        return;
      }

      if (isNonReferenceIdentifier(path)) {
        return;
      }

      if (path.scope.getBinding(path.node.name)) {
        return;
      }

      if (isUnsafeParameterUse(path)) {
        safe = false;
        path.stop();
      }
    },
  });

  return safe;
}

function isUnsafeParameterUse(path: NodePath<t.Identifier>) {
  let childNode: t.Node = path.node;
  let parent: NodePath<t.Node> | null = path.parentPath;

  while (parent) {
    if (parent.isParenthesizedExpression()) {
      childNode = parent.node;
      parent = parent.parentPath;
      continue;
    }

    if (parent.isAssignmentExpression()) {
      return parent.node.left === childNode;
    }

    if (parent.isForInStatement() || parent.isForOfStatement()) {
      return parent.node.left === childNode;
    }

    if (parent.isUpdateExpression()) {
      return parent.node.argument === childNode;
    }

    if (parent.isUnaryExpression()) {
      return (
        parent.node.operator === "delete" && parent.node.argument === childNode
      );
    }

    if (
      (parent.isCallExpression() ||
        parent.isNewExpression() ||
        parent.isOptionalCallExpression()) &&
      parent.node.callee === childNode
    ) {
      return true;
    }

    if (parent.isTaggedTemplateExpression() && parent.node.tag === childNode) {
      return true;
    }

    if (isParameterPatternContainer(parent)) {
      childNode = parent.node;
      parent = parent.parentPath;
      continue;
    }

    return false;
  }

  return false;
}

function isParameterPatternContainer(parent: NodePath) {
  return (
    parent.isArrayPattern() ||
    parent.isObjectPattern() ||
    parent.isAssignmentPattern() ||
    parent.isRestElement() ||
    Boolean(parent.isObjectProperty() && parent.parentPath?.isObjectPattern())
  );
}

function isNonReferenceIdentifier(path: NodePath<t.Identifier>) {
  const parent = path.parentPath;

  if (!parent) {
    return true;
  }

  if (parent.isMetaProperty()) {
    return true;
  }

  if (parent.isLabeledStatement() && path.key === "label") {
    return true;
  }

  if (
    (parent.isBreakStatement() || parent.isContinueStatement()) &&
    path.key === "label"
  ) {
    return true;
  }

  if (parent.isMemberExpression() || parent.isOptionalMemberExpression()) {
    return path.key === "property" && !parent.node.computed;
  }

  const parentNode = parent.node;

  if (
    t.isObjectProperty(parentNode) ||
    t.isObjectMethod(parentNode) ||
    t.isClassMethod(parentNode) ||
    t.isClassPrivateMethod(parentNode) ||
    t.isClassProperty(parentNode) ||
    t.isClassPrivateProperty(parentNode) ||
    t.isClassAccessorProperty(parentNode)
  ) {
    return path.key === "key" && !Reflect.get(parentNode, "computed");
  }

  return false;
}

/**
 * 复制 AST 结构并保留源码位置：校验 TDZ 需要按源码顺序比较引用与声明位置，
 * 而 Babel 的 cloneNode 不携带 start / end。
 */
function cloneWithSourcePositions(node: t.BlockStatement) {
  const clone = t.cloneNode(node, true);
  const stack: [t.Node, t.Node][] = [[node, clone]];

  while (stack.length > 0) {
    const entry = stack.pop();

    if (!entry) {
      continue;
    }

    const [source, target] = entry;

    target.start = source.start;
    target.end = source.end;

    for (const key of t.VISITOR_KEYS[source.type] ?? []) {
      const sourceChild = Reflect.get(source, key);
      const targetChild = Reflect.get(target, key);

      if (Array.isArray(sourceChild) && Array.isArray(targetChild)) {
        for (let index = 0; index < sourceChild.length; index += 1) {
          const from = sourceChild[index];
          const to = targetChild[index];

          if (isBabelNode(from) && isBabelNode(to)) {
            stack.push([from, to]);
          }
        }
      } else if (isBabelNode(sourceChild) && isBabelNode(targetChild)) {
        stack.push([sourceChild, targetChild]);
      }
    }
  }

  return clone;
}

/** var → let 转换后，每个 var 绑定在其声明初始化前都不得被引用 / 写入。 */
function varConversionPreservesTdz(
  body: t.BlockStatement,
  declarators: readonly t.VariableDeclarator[]
) {
  const barriers = new Map<string, number>();

  for (const declarator of declarators) {
    if (!t.isIdentifier(declarator.id) || typeof declarator.end !== "number") {
      return false;
    }

    barriers.set(declarator.id.name, declarator.end);
  }

  if (barriers.size === 0) {
    return true;
  }

  const file = t.file(
    t.program([
      t.functionDeclaration(
        t.identifier("__cj_iife_scope"),
        [],
        cloneWithSourcePositions(body)
      ),
    ])
  );
  let safe = true;

  traverse(file, {
    Identifier(path: NodePath<t.Identifier>) {
      if (!safe) {
        path.stop();
        return;
      }

      const barrier = barriers.get(path.node.name);

      if (barrier === undefined || isNonReferenceIdentifier(path)) {
        return;
      }

      const binding = path.scope.getBinding(path.node.name);

      if (binding?.identifier === path.node) {
        return;
      }

      if (typeof path.node.start !== "number" || path.node.start < barrier) {
        safe = false;
        path.stop();
      }
    },
  });

  return safe;
}

function isPrimitiveLiteral(node: t.Node) {
  if (
    t.isNumericLiteral(node) ||
    t.isStringLiteral(node) ||
    t.isBooleanLiteral(node) ||
    t.isNullLiteral(node)
  ) {
    return true;
  }

  return (
    t.isUnaryExpression(node) &&
    (node.operator === "-" || node.operator === "+") &&
    t.isNumericLiteral(node.argument)
  );
}

function allIdentifiers(
  params: readonly t.FunctionParameter[]
): params is t.Identifier[] {
  return params.every((param) => t.isIdentifier(param));
}

function allExpressions(args: readonly t.Node[]): args is t.Expression[] {
  return args.every((argument) => t.isExpression(argument));
}

function isBabelNode(value: t.Node | null | undefined): value is t.Node {
  return (
    value !== null &&
    value !== undefined &&
    typeof value === "object" &&
    typeof Reflect.get(value, "type") === "string"
  );
}

export {
  analyzeIife,
  buildHoistedBlock,
  buildIifeBlock,
  hoistableIifeAssignment,
  hoistableIifeInitializer,
  iifeOverhead,
  inlineIifeExpression,
  isPrimitiveLiteral,
};
