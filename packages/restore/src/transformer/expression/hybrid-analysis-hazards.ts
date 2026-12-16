import type { Binding, NodePath, Scope } from "@babel/traverse";
import type * as t from "@babel/types";

/**
 * 常量池对象危害扫描（`hybrid-analysis.ts` 的伴生模块）。
 *
 * 该模块只读 AST，收集可能改变常量池对象身份 / 内容的写入与逃逸证据；
 * 拆出后主模块保持在仓库行数上限内，且对外导出面保持不变。
 */

/** 危害集合的稳定键。 */
export type HazardKey = ReturnType<typeof hazardKey>;

/** 常量池对象的写 / 逃逸证据集合。 */
export interface ObjectHazards {
  written: Set<HazardKey>;
  escaped: Set<HazardKey>;
}

/**
 * 危害集合的稳定键。
 *
 * `createHybridAnalysis` 会先 `scope.crawl()`，而调用方的 NodePath 可能是在
 * 爬取之前创建的；它随后 `getBinding` 得到的 `Binding` 对象与扫描时记录的
 * 对象身份不同（作用域已被重建）。绑定本身会换新对象，但它指向的 AST
 * 标识符节点在整个 pass 内稳定，因此以标识符节点作为键，避免危害证据
 * 因绑定对象身份不同而丢失（那会静默放行已被改写的常量池）。
 */
export function hazardKey(binding: Binding | null | undefined) {
  return binding?.identifier ?? binding?.path?.node ?? binding;
}

// ---------------------------------------------------------------------------
// 常量池危害扫描
// ---------------------------------------------------------------------------

/**
 * 扫描程序中所有可能改变常量池对象身份 / 内容的位置。
 *
 * - `written`：直接属性写入（`D.a = ...`、`D[k]++`、`delete D[k]`）以及
 *   `Object.assign` / `Object.defineProperty` / `Reflect.set` 等反射改写；
 * - `escaped`：对象被传给未知调用、被返回、被别名化或整体赋值到成员，
 *   之后任何代码都可能改写它的属性。除了“作为调用的被调对象根部”
 *   （`T.a(...)` / `A[0](...)`）以外的任何引用都保守地视为逃逸：即使只是
 *   放进另一个对象 / 数组字面量（`{ T }`、`[T]`），别名也可以经该容器
 *   继续改写属性。
 *
 * 命中任一集合的绑定都不允许用于解码候选。这里刻意保守：宁可少还原，
 * 也不能用可能已被替换的解码函数执行输入。
 */
export function scanObjectHazards(programPath: NodePath<t.Program>) {
  const written = new Set<HazardKey>();
  const escaped = new Set<HazardKey>();

  const bindingOf = (path: NodePath | null | undefined) => {
    if (!path || !path.isIdentifier()) {
      return null;
    }

    return path.scope.getBinding(path.node.name) ?? null;
  };

  const mark = (set: Set<HazardKey>, path: NodePath | null | undefined) => {
    const binding = bindingOf(path);

    if (binding) {
      set.add(hazardKey(binding));
    }
  };

  const markMemberRoot = (path: NodePath | null | undefined) => {
    let current: NodePath | null | undefined = path;

    while (current && current.isMemberExpression()) {
      current = current.get("object");
    }

    mark(written, current);
    mark(escaped, current);
  };

  const markValueAlias = (path: NodePath | null | undefined) => {
    if (path && path.isIdentifier()) {
      mark(escaped, path);
    }
  };

  programPath.traverse({
    ReferencedIdentifier(path) {
      // 只有“被调对象的根部”是安全引用：`T.a(...)` / `A[0](...)` 直接
      // 读取解码函数，不会把常量池对象本身交给外部。其余引用（对象 / 数组
      // 字面量、spread、实参、return、赋值）都可能产生可写别名。
      if (!isCalleeObjectRoot(path)) {
        mark(escaped, path);
      }
    },
    AssignmentExpression(path) {
      const left = path.get("left");
      const right = path.get("right");

      if (left.isMemberExpression()) {
        markMemberRoot(left);
        markValueAlias(right);
      } else if (left.isIdentifier()) {
        markValueAlias(right);
      }
    },
    UpdateExpression(path) {
      if (path.get("argument").isMemberExpression()) {
        markMemberRoot(path.get("argument"));
      }
    },
    UnaryExpression(path) {
      if (
        path.node.operator === "delete" &&
        path.get("argument").isMemberExpression()
      ) {
        markMemberRoot(path.get("argument"));
      }
    },
    VariableDeclarator(path) {
      // SAFETY: a declarator init slot is an expression path (or null).
      markValueAlias(path.get("init") as NodePath | null);
    },
    ReturnStatement(path) {
      // SAFETY: a return argument slot is an expression path (or null).
      markValueAlias(path.get("argument") as NodePath | null);
    },
    "CallExpression|OptionalCallExpression"(path) {
      // SAFETY: the combined visitor only matches CallExpression or OptionalCallExpression nodes.
      const callPath = path as NodePath<
        t.CallExpression | t.OptionalCallExpression
      >;

      for (const argument of callPath.get("arguments")) {
        // SAFETY: CallExpression / OptionalCallExpression arguments are expression paths.
        markValueAlias(argument as NodePath | null);
      }

      markMutatingReceiver(callPath, written);
      scanReflectiveMutator(callPath, written);
    },
    NewExpression(path) {
      for (const argument of path.get("arguments")) {
        markValueAlias(argument);
      }
    },
  });

  return { written, escaped };
}

/**
 * 数组 / 集合的原地改写方法：即使调用本身不是属性赋值，也会改变常量池
 * 内容（`A.splice(0, 1, other)`）。接收者根部一旦命中就标记 written。
 */
const MUTATING_RECEIVER_METHODS = new Set([
  "push",
  "pop",
  "shift",
  "unshift",
  "splice",
  "sort",
  "reverse",
  "fill",
  "copyWithin",
  "set",
  "delete",
  "clear",
]);

function markMutatingReceiver(
  path: NodePath<t.CallExpression | t.OptionalCallExpression>,
  written: Set<HazardKey>
) {
  const { callee } = path.node;

  if (
    callee?.type !== "MemberExpression" &&
    callee?.type !== "OptionalMemberExpression"
  ) {
    return;
  }

  const method = staticMemberName(callee);
  const dynamicKey =
    method == null &&
    !(
      callee.computed &&
      callee.property !== undefined &&
      callee.property?.type === "NumericLiteral"
    );

  if (method != null && !MUTATING_RECEIVER_METHODS.has(method)) {
    return;
  }

  if (!dynamicKey && method == null) {
    return;
  }

  const binding = bindingOfMemberRoot(callee.object, path.scope);

  if (binding) {
    written.add(hazardKey(binding));
  }
}

function bindingOfMemberRoot(node: t.Node, scope: Scope) {
  let current: t.Node | null | undefined = node;

  while (
    current?.type === "MemberExpression" ||
    current?.type === "OptionalMemberExpression" ||
    current?.type === "ParenthesizedExpression"
  ) {
    current =
      current.type === "ParenthesizedExpression"
        ? current.expression
        : current.object;
  }

  if (current?.type !== "Identifier") {
    return null;
  }

  return scope.getBinding(current.name) ?? null;
}

/** 标识符是否是某个调用 / 可选调用被调成员链的根部对象。 */
function isCalleeObjectRoot(path: NodePath) {
  let current: NodePath = path;

  while (current.parentPath && current.parentPath.isMemberExpression()) {
    const parent = current.parentPath;

    if (parent.node.object !== current.node) {
      return false;
    }

    current = parent;
  }

  const parent = current.parentPath;

  if (!parent) {
    return false;
  }

  if (parent.isCallExpression() || parent.isOptionalCallExpression()) {
    return parent.node.callee === current.node;
  }

  return false;
}

function staticMemberName(node: t.Node | null | undefined) {
  if (node?.type !== "MemberExpression") {
    return null;
  }

  if (!node.computed) {
    return node.property?.type === "Identifier" ? node.property.name : null;
  }

  if (node.property?.type === "StringLiteral") {
    return node.property.value;
  }

  return null;
}

function scanReflectiveMutator(
  path: NodePath<t.CallExpression | t.OptionalCallExpression>,
  written: Set<HazardKey>
) {
  const { callee } = path.node;

  if (callee?.type !== "MemberExpression" || callee.computed) {
    return;
  }

  if (
    callee.object?.type !== "Identifier" ||
    callee.property?.type !== "Identifier"
  ) {
    return;
  }

  if (path.scope.getBinding(callee.object.name)) {
    return;
  }

  const mutators =
    callee.object.name === "Object"
      ? new Set([
          "assign",
          "defineProperty",
          "defineProperties",
          "setPrototypeOf",
        ])
      : callee.object.name === "Reflect"
        ? new Set(["set", "defineProperty", "setPrototypeOf"])
        : null;

  if (!mutators?.has(callee.property.name)) {
    return;
  }

  const [target] = path.get("arguments");

  if (target && target.isIdentifier()) {
    const binding = target.scope.getBinding(target.node.name);

    if (binding) {
      written.add(hazardKey(binding));
    }
  }
}
