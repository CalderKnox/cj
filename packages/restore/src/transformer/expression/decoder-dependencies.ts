import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { generate } from "@cj/core/utils/babel.js";
import { GLOBAL_MEMBER_WILDCARD } from "@cj/core/utils/globals.js";
import {
  isNonWritableGlobalBinding,
  isScopeInside,
} from "@cj/core/utils/scope.js";

import { isBindingInitializedBeforeUse } from "../inline/binding-initialization.js";
import { safeLiteralTableForBinding } from "../reference/table-analysis.js";
import type { DecoderTaint } from "./decoder-safety-constants.js";

const MAX_DEPENDENCIES = 32;

/**
 * 收集“解码函数依赖闭包”。
 *
 * 许多混淆器的解码函数不是单函数自包含的，而是依赖同一文件里的：
 *
 *     function table() { return ["a", "b"]; } // 无参纯 helper
 *     const OFFSET = 0x10;                    // 只读字面量常量
 *     const KEYS = [3, 1, 4];                 // 只读字面量数组
 *     function dec(i) { return table()[i - OFFSET]; }
 *
 * 这些依赖对沙箱执行是安全的，只要满足：
 * - 绑定位于 Program 顶层，且从未被重新赋值；
 * - helper 是函数声明 / 函数表达式，自身也要通过同一套自包含检查；
 * - 数据依赖是字面量（数组 / 对象 / 原始值），且所有引用都是只读成员访问
 *   （复用 `analyzeSafeLiteralTable`，排除 push / sort / 反射写入 / 逃逸）；
 * - 不允许写入任何被包含的绑定：沙箱拿到的是副本，写入会与宿主状态分叉。
 *
 * 返回 `null` 表示存在无法证明安全的依赖，调用方保持原样。
 */
export function collectDecoderDependencies(
  functionPath: NodePath<t.Function>,
  candidateBinding: Binding | null | undefined,
  programPath: NodePath,
  callPath: NodePath,
  taint: DecoderTaint,
  memberWrites: ReadonlySet<string> | undefined
) {
  if (!functionPath?.node || !programPath?.node) {
    return null;
  }

  const bindings = new Set<Binding>();
  const functionPaths: NodePath<t.Function>[] = [];
  const declarations: string[] = [];
  const visiting = new Set<Binding>();
  const emitted = new Set<Binding>();
  let failed = false;

  const fail = () => {
    failed = true;
  };

  const declareBinding = (binding: Binding) => {
    const { path } = binding;
    const name = binding.identifier?.name;

    if (!name) {
      return null;
    }

    if (path.isFunctionDeclaration()) {
      return {
        declaration: generate(path.node),
        functionPath: path,
      };
    }

    if (!path.isVariableDeclarator() || !t.isIdentifier(path.node.id)) {
      return null;
    }

    const initPath = path.get("init");
    const initNode = initPath.node;

    if (!initNode) {
      return null;
    }

    if (
      initPath.isFunctionExpression() ||
      initPath.isArrowFunctionExpression()
    ) {
      return {
        declaration: `const ${name} = (${generate(initNode)});`,
        functionPath: initPath,
      };
    }

    if (!isLiteralData(initNode)) {
      return null;
    }

    // 数组 / 对象必须满足只读常量表契约；原始字面量天然不可变。
    if (
      (initPath.isArrayExpression() || initPath.isObjectExpression()) &&
      !safeLiteralTableForBinding(binding)
    ) {
      return null;
    }

    return {
      declaration: `const ${name} = ${generate(initNode)};`,
      functionPath: null,
    };
  };

  const addBinding = (binding: Binding) => {
    if (failed) {
      return;
    }

    // 解码函数自身 / 已包含的绑定：不重复声明。
    if (
      binding === candidateBinding ||
      emitted.has(binding) ||
      visiting.has(binding)
    ) {
      bindings.add(binding);
      return;
    }

    if (bindings.size >= MAX_DEPENDENCIES) {
      fail();
      return;
    }

    // 依赖必须是 Program 顶层绑定：嵌套函数的闭包无法在独立源码里重建。
    // `var NaN = ...` / `var undefined = ...` 不会覆盖不可写全局属性，复制成
    // const 依赖会改变解码器的实际读取值。
    if (
      binding.scope !== programPath.scope ||
      !binding.constant ||
      isNonWritableGlobalBinding(binding)
    ) {
      fail();
      return;
    }

    // 声明必须可证明先于调用点执行，否则独立源码会消除 TDZ / undefined 读取。
    if (!isReachableAfterInitialization(binding, callPath)) {
      fail();
      return;
    }

    // 顶层 var / 函数声明是全局对象属性，可能被 `globalThis.x = ...` 改写。
    // let / const 是脚本词法绑定，只能被同名赋值改写（binding.constant 已覆盖）。
    if (
      isGlobalPropertyBinding(binding) &&
      isNameRewritten(binding, taint, memberWrites)
    ) {
      fail();
      return;
    }

    bindings.add(binding);
    visiting.add(binding);

    const declared = declareBinding(binding);

    if (!declared) {
      visiting.delete(binding);
      fail();
      return;
    }

    if (declared.functionPath) {
      collectFunction(declared.functionPath);
    }

    visiting.delete(binding);

    if (!emitted.has(binding)) {
      emitted.add(binding);
      declarations.push(declared.declaration);

      if (declared.functionPath) {
        functionPaths.push(declared.functionPath);
      }
    }
  };

  const collectFunction = (path: NodePath<t.Function>) => {
    if (failed) {
      return;
    }

    path.traverse({
      ReferencedIdentifier(
        referencePath: NodePath<t.Identifier | t.JSXIdentifier>
      ) {
        if (failed) {
          return;
        }

        const { name } = referencePath.node;
        const binding = referencePath.scope.getBinding(name);

        // 未绑定标识符交给自包含门禁（安全全局白名单）判断。
        if (!binding) {
          return;
        }

        if (isScopeInside(binding.scope, path.scope)) {
          return;
        }

        addBinding(binding);
      },
    });
  };

  collectFunction(functionPath);

  return failed ? null : { bindings, functionPaths, declarations };
}

/**
 * 字面量数据：原始字面量、只含字面量的数组 / 对象 / 模板字符串，
 * 以及作用在字面量上的一元运算。
 */
const isLiteralData: (node: t.Node | null | undefined) => boolean = (node) => {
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

  if (t.isTemplateLiteral(node)) {
    return node.expressions.every((expression) => isLiteralData(expression));
  }

  if (t.isUnaryExpression(node)) {
    return isLiteralData(node.argument);
  }

  if (t.isArrayExpression(node)) {
    return node.elements.every(
      (element) =>
        element && !t.isSpreadElement(element) && isLiteralData(element)
    );
  }

  if (t.isObjectExpression(node)) {
    return node.properties.every((property) => {
      if (
        !t.isObjectProperty(property) ||
        property.computed ||
        property.shorthand
      ) {
        return false;
      }

      const key = literalKey(property.key);

      return (
        key !== null && key !== "__proto__" && isLiteralData(property.value)
      );
    });
  }

  return false;
};

function literalKey(key: t.Node) {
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

/** 顶层 var / 函数声明会挂到全局对象上，可被成员写入从外部改写。 */
function isGlobalPropertyBinding(binding: Binding) {
  return binding.kind === "var" || binding.kind === "hoisted";
}

/**
 * 依赖初始化是否一定先于调用链执行。
 *
 * `isBindingInitializedBeforeUse` 只证明同一语句列表内的直接调用；解码调用
 * 常位于嵌套函数里（如状态机还原后的 `main`），而依赖是 Program 顶层常量。
 * 这里额外证明：从调用点逐层向上，每层函数都只有一个直接调用，最终到达
 * Program 顶层，且该顶层调用语句位于依赖声明之后。
 */
function isReachableAfterInitialization(binding: Binding, callPath: NodePath) {
  if (isBindingInitializedBeforeUse(binding, callPath)) {
    return true;
  }

  const declaration = binding.path.getStatementParent();
  const program = binding.scope.getProgramParent().path;

  if (!program.isProgram()) {
    return false;
  }

  if (!declaration || declaration.parentPath !== program) {
    return false;
  }

  const rootCall = findTopLevelCall(callPath);

  if (!rootCall) {
    return false;
  }

  const rootStatement = rootCall.getStatementParent();

  if (!rootStatement || rootStatement.parentPath !== program) {
    return false;
  }

  const { body } = program.node;

  return body.indexOf(rootStatement.node) > body.indexOf(declaration.node);
}

/** A call site proven to be the unique top-level invocation of its chain. */
export type TopLevelCall = NodePath<t.Node>;

/** 沿唯一调用链向上找到位于 Program 顶层的调用，找不到返回 null。 */
export const findTopLevelCall: (
  callPath: NodePath<t.Node>
) => TopLevelCall | null = (callPath) => {
  const seen = new Set<t.Node>();
  let current = callPath;

  for (;;) {
    const functionPath = current.getFunctionParent();

    if (!functionPath || seen.has(functionPath.node)) {
      return null;
    }

    seen.add(functionPath.node);

    const call = uniqueCallOf(functionPath);

    if (!call) {
      return null;
    }

    if (!call.getFunctionParent()) {
      const found: TopLevelCall | null = call;

      return found;
    }

    current = call;
  }
};

function uniqueCallOf(functionPath: NodePath<t.Function>) {
  const name = functionName(functionPath);

  if (!name) {
    return null;
  }

  const binding =
    functionPath.scope.getBinding(name) ??
    functionPath.parentPath?.scope.getBinding(name);

  if (!binding || !binding.constant || binding.referencePaths.length !== 1) {
    return null;
  }

  const [reference] = binding.referencePaths;

  if (!reference) {
    return null;
  }

  const parent = reference.parentPath;

  if (
    !parent?.isCallExpression() ||
    parent.node.callee !== reference.node ||
    parent.node.arguments.some((argument) => t.isSpreadElement(argument))
  ) {
    return null;
  }

  // “唯一引用”不等于“最多执行一次”：同一引用位于循环 / 条件 / try 里时，
  // 原程序可能执行多次。重放只执行一次，因此必须在这类位置整体放弃。
  if (!isAtMostOnceWithin(reference)) {
    return null;
  }

  return parent;
}

/**
 * 路径是否最多执行一次。
 *
 * 从 `path` 向上走到最近的函数 / Program 边界，拒绝循环、条件、switch、
 * try、逻辑 / 三元、可选调用以及嵌套函数 / 类边界。块语句、label 与普通
 * 表达式不影响“至多一次”。
 */
export function isAtMostOnceWithin(path: NodePath) {
  const container = path.getFunctionParent();
  let current: NodePath | null = path;

  while (current && current !== container) {
    if (isRepeatingOrConditional(current)) {
      return false;
    }

    current = current.parentPath;
  }

  return true;
}

function isRepeatingOrConditional(path: NodePath) {
  return (
    path.isForStatement() ||
    path.isWhileStatement() ||
    path.isDoWhileStatement() ||
    path.isForInStatement() ||
    path.isForOfStatement() ||
    path.isIfStatement() ||
    path.isSwitchStatement() ||
    path.isTryStatement() ||
    path.isConditionalExpression() ||
    path.isLogicalExpression() ||
    path.isOptionalCallExpression() ||
    path.isOptionalMemberExpression() ||
    path.isFunction() ||
    path.isClass() ||
    path.isWithStatement()
  );
}

function functionName(functionPath: NodePath<t.Function>) {
  const { node } = functionPath;

  if (t.isFunctionDeclaration(node)) {
    return node.id?.name ?? null;
  }

  const parent = functionPath.parentPath;

  if (parent?.isVariableDeclarator()) {
    const { id } = parent.node;

    return t.isIdentifier(id) ? id.name : null;
  }

  return null;
}

function isNameRewritten(
  binding: Binding,
  taint: DecoderTaint,
  memberWrites: ReadonlySet<string> | undefined
) {
  const name = binding.identifier?.name;

  if (!name) {
    return true;
  }

  return (
    taint.tainted.has(name) ||
    (memberWrites?.has(name) ?? false) ||
    (memberWrites?.has(GLOBAL_MEMBER_WILDCARD) ?? false)
  );
}
