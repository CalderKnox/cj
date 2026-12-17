import type { Binding, NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";

import { argumentsOwner } from "./arguments-alias.js";
import { isSafeCallee } from "./decoder-check-callee.js";
import {
  isFunctionValueBinding,
  isSafeMember,
} from "./decoder-check-member.js";
import { isSafeReference } from "./decoder-check-reference.js";
import { isSafeWriteTarget } from "./decoder-check-write-target.js";
import { MAX_FUNCTION_NODES } from "./decoder-safety-constants.js";
import type {
  AllowedDecodeBindings,
  DecoderTaint,
} from "./decoder-safety-constants.js";

const EMPTY_BINDINGS = new Set<Binding>();

// 解码沙箱的重放确定性证明来自“两个全新 VM 结果一致”；真实时间与
// Math.random 会让同一源码在不同 VM / 不同墙钟时刻产生不同结果，必须在
// 候选阶段拒绝，而不是依赖两次执行碰巧相同。
const NONDETERMINISTIC_GLOBALS = new Set(["Date", "performance"]);

interface SandboxSafetyOptions {
  readonly writableBindings?: ReadonlySet<Binding>;
  readonly readOnlyBindings?: ReadonlySet<Binding>;
  readonly allowArguments?: boolean;
  readonly maxNodes?: number;
}

function isNondeterministicReference(
  path: NodePath<t.Identifier>,
  functionScope: Scope
) {
  const { node } = path;
  const name = node?.name;

  if (!name || functionScope.hasBinding(name)) {
    return false;
  }

  return NONDETERMINISTIC_GLOBALS.has(name);
}

/**
 * 本地函数 / 类对象的源码文本与引擎和生成格式相关；任何隐式 ToPrimitive /
 * ToString 位置都可能把沙箱生成的源码折成宿主不同的字符串。
 */
function isCoercedFunctionReference(path: NodePath<t.Identifier>) {
  const binding = path.scope.getBinding(path.node.name);

  if (!isFunctionValueBinding(binding) || bindingHasNonFunctionWrite(binding)) {
    return false;
  }

  const parent = path.parentPath;

  if (!parent?.node) {
    return false;
  }

  if (
    parent.isCallExpression() ||
    parent.isOptionalCallExpression() ||
    parent.isNewExpression()
  ) {
    return parent.node.callee !== path.node;
  }

  if (parent.isTemplateLiteral()) {
    return true;
  }

  if (parent.isBinaryExpression()) {
    return parent.node.operator !== "===" && parent.node.operator !== "!==";
  }

  if (parent.isUnaryExpression()) {
    return (
      parent.node.operator !== "!" &&
      parent.node.operator !== "typeof" &&
      parent.node.operator !== "void"
    );
  }

  if (parent.isMemberExpression() || parent.isOptionalMemberExpression()) {
    return Boolean(parent.node.computed && parent.node.property === path.node);
  }

  return parent.isArrayExpression() || parent.isObjectExpression();
}

/** 绑定是否曾被写入无法证明为函数的值（例如循环计数器 `r = 0`）。 */
function bindingHasNonFunctionWrite(binding: Binding | null | undefined) {
  if (!binding) {
    return true;
  }

  for (const violation of binding.constantViolations) {
    const parent = violation.parentPath;

    if (
      parent?.isAssignmentExpression() &&
      parent.node.left === violation.node &&
      isFunctionLikeNode(parent.node.right)
    ) {
      continue;
    }

    return true;
  }

  return false;
}

function isFunctionLikeNode(node: t.Node | null | undefined) {
  return (
    t.isFunctionExpression(node) ||
    t.isArrowFunctionExpression(node) ||
    t.isClassExpression(node)
  );
}

/**
 * 重放沙箱源码以 strict 模式执行；原程序若是 sloppy 且函数有简单形参，
 * `arguments` 与形参按索引互相映射。只有可静态证明会观测到差异的模式才拒绝：
 * 写入 / 读取映射区间内的静态索引，且形参发生过写入时会分叉（沙箱 strict 不映射）。
 * 仅以动态索引读写 `arguments` 的既有解码器（如 sojson 旋转表）保持兼容。
 */
function isMappedArgumentsReference(
  path: NodePath<t.Identifier>,
  allowArguments: boolean
) {
  if (!allowArguments || path.node.name !== "arguments") {
    return false;
  }

  if (path.scope.getBinding("arguments")) {
    return false;
  }

  const ownerNode = argumentsOwner(path.getFunctionParent());

  if (!ownerNode || ownerNode.params.length === 0) {
    return false;
  }

  const ownerPath = path.findParent((parent) => parent.node === ownerNode);

  if (!ownerPath || !ownerPath.isFunction()) {
    return false;
  }

  return functionMapsArguments(ownerPath);
}

function functionMapsArguments(ownerPath: NodePath<t.Function>) {
  const params = ownerPath.node.params;

  if (!params.every((param) => t.isIdentifier(param))) {
    return false;
  }

  const paramNames = new Set<string>();

  for (const param of params) {
    if (t.isIdentifier(param)) {
      paramNames.add(param.name);
    }
  }

  const aliases = new Set<string>(["arguments"]);
  const scanAliases = () => {
    let expanded = false;

    ownerPath.traverse({
      Function(inner) {
        inner.skip();
      },
      VariableDeclarator(declarator) {
        const id = declarator.get("id");
        const init = declarator.get("init");

        if (
          id.isIdentifier() &&
          init.isIdentifier() &&
          aliases.has(init.node.name) &&
          !aliases.has(id.node.name)
        ) {
          aliases.add(id.node.name);
          expanded = true;
        }
      },
      AssignmentExpression(assignment) {
        if (assignment.node.operator !== "=") {
          return;
        }

        const left = assignment.get("left");
        const right = assignment.get("right");

        if (
          left.isIdentifier() &&
          right.isIdentifier() &&
          aliases.has(right.node.name) &&
          !aliases.has(left.node.name)
        ) {
          aliases.add(left.node.name);
          expanded = true;
        }
      },
    });

    return expanded;
  };

  while (scanAliases()) {
    // Fixpoint: propagate identifier aliases of `arguments` in this function.
  }

  let paramMutated = false;

  for (const name of paramNames) {
    const binding = ownerPath.scope.getBinding(name);

    if (binding && binding.constantViolations.length > 0) {
      paramMutated = true;
      break;
    }
  }

  let diverges = false;

  ownerPath.traverse({
    Function(inner) {
      inner.skip();
    },
    "MemberExpression|OptionalMemberExpression"(member) {
      if (diverges) {
        return;
      }

      const object = member.get("object");

      if (!object.isIdentifier() || !aliases.has(object.node.name)) {
        return;
      }

      const index = staticArgumentIndex(member.node);

      if (index === null || index >= params.length) {
        return;
      }

      if (paramMutated || isMappedWriteTarget(member)) {
        diverges = true;
      }
    },
  });

  return diverges;
}

function staticArgumentIndex(
  member: t.MemberExpression | t.OptionalMemberExpression
) {
  if (!member.computed) {
    return null;
  }

  const property = member.property;

  if (t.isNumericLiteral(property)) {
    return Number.isSafeInteger(property.value) && property.value >= 0
      ? property.value
      : null;
  }

  if (t.isStringLiteral(property) && /^(?:0|[1-9]\d*)$/.test(property.value)) {
    const value = Number(property.value);

    return Number.isSafeInteger(value) ? value : null;
  }

  return null;
}

function isMappedWriteTarget(member: NodePath) {
  const parent = member.parentPath;

  if (!parent?.node) {
    return false;
  }

  if (parent.isAssignmentExpression() && parent.node.left === member.node) {
    return true;
  }

  if (parent.isUpdateExpression() && parent.node.argument === member.node) {
    return true;
  }

  return (
    parent.isUnaryExpression() &&
    parent.node.operator === "delete" &&
    parent.node.argument === member.node
  );
}

function isMathRandomMember(
  path: NodePath<t.MemberExpression>,
  functionScope: Scope
) {
  if (!path.isMemberExpression()) {
    return false;
  }

  const object = path.get("object");

  if (
    !object.isIdentifier({ name: "Math" }) ||
    functionScope.hasBinding("Math")
  ) {
    return false;
  }

  const property = path.node.property;

  if (path.node.computed) {
    return t.isStringLiteral(property) && property.value === "random";
  }

  return t.isIdentifier(property, { name: "random" });
}

/**
 * 沙箱执行只接受“自包含 + 纯”的候选函数。
 *
 * `allowedBindings` 是依赖闭包（顶层纯 helper / 只读常量表）的绑定集合：
 * 读取它们是被允许的，但**写入仍然禁止**——沙箱运行的是副本，写入会与
 * 宿主状态分叉。
 *
 * 本文件只负责遍历与门禁编排，具体判断拆在：
 * - `decoder-check-reference.js`：自由标识符；
 * - `decoder-check-member.js`：成员访问 / 原型污染 / 逃逸入口；
 * - `decoder-check-write-target.js`：赋值 / update / delete 目标；
 * - `decoder-check-callee.js`：调用目标；
 * - `decoder-safety-constants.js`：白名单与常量。
 *
 *   `writableBindings`：允许写入的闭包绑定（仅重放前导使用）；
 *   `readOnlyBindings`：闭包中的只读数据表，任何写入都拒绝；
 *   `allowArguments`：允许裸 `arguments` 引用（`arguments.callee` 仍然拒绝）。
 */
export function isSandboxSafeFunction(
  functionPath: NodePath<t.Function>,
  taint: DecoderTaint,
  allowedBindings: AllowedDecodeBindings = EMPTY_BINDINGS,
  options: SandboxSafetyOptions = {}
) {
  if (taint.hasDirectEval || taint.hasDynamicCode || taint.hasWith) {
    return false;
  }

  // 沙箱是干净 realm：宿主任何原型改写（包括用户原型上的同名方法）都
  // 无法被候选函数观察到；整体拒绝而不是逐名猜测，避免 JSON.stringify /
  // 数组空洞等间接原型读取与宿主行为分叉。
  if ((taint.prototypeTainted?.size ?? 0) > 0) {
    return false;
  }

  if (functionPath.findParent((path) => path.isWithStatement())) {
    return false;
  }

  const writableBindings = options.writableBindings ?? EMPTY_BINDINGS;
  const readOnlyBindings = options.readOnlyBindings ?? EMPTY_BINDINGS;
  const allowArguments = options.allowArguments === true;
  const maxNodes = options.maxNodes ?? MAX_FUNCTION_NODES;
  const functionScope = functionPath.scope;
  let safe = true;
  let nodeCount = 0;

  const reject = () => {
    safe = false;
  };

  functionPath.traverse({
    enter() {
      if (!safe) {
        return;
      }

      nodeCount++;

      if (nodeCount > maxNodes) {
        reject();
      }
    },

    ThisExpression: reject,
    Super: reject,
    MetaProperty: reject,
    YieldExpression: reject,
    AwaitExpression: reject,
    WithStatement: reject,
    ImportExpression: reject,
    TaggedTemplateExpression: reject,
    OptionalMemberExpression: reject,
    OptionalCallExpression: reject,

    Function(path) {
      if (path.node.async || path.node.generator) {
        reject();
      }
    },

    ReferencedIdentifier(path) {
      if (!path.isIdentifier()) {
        return;
      }

      if (
        safe &&
        (isMappedArgumentsReference(path, allowArguments) ||
          isCoercedFunctionReference(path) ||
          isNondeterministicReference(path, functionScope) ||
          !isSafeReference(
            path,
            functionScope,
            taint,
            allowedBindings,
            allowArguments
          ))
      ) {
        reject();
      }
    },

    MemberExpression(path) {
      if (
        safe &&
        (isMathRandomMember(path, functionScope) ||
          !isSafeMember(path, functionScope, taint, allowedBindings))
      ) {
        reject();
      }
    },

    AssignmentExpression(path) {
      if (
        safe &&
        !isSafeWriteTarget(
          path.get("left"),
          functionScope,
          writableBindings,
          readOnlyBindings
        )
      ) {
        reject();
      }
    },

    UpdateExpression(path) {
      if (
        safe &&
        !isSafeWriteTarget(
          path.get("argument"),
          functionScope,
          writableBindings,
          readOnlyBindings
        )
      ) {
        reject();
      }
    },

    UnaryExpression(path) {
      if (safe && path.node.operator === "delete") {
        if (
          !isSafeWriteTarget(
            path.get("argument"),
            functionScope,
            writableBindings,
            readOnlyBindings
          )
        ) {
          reject();
        }
      }
    },

    ForInStatement(path) {
      if (!safe) {
        return;
      }

      const { left } = path.node;

      if (
        !t.isVariableDeclaration(left) &&
        !isSafeWriteTarget(
          path.get("left"),
          functionScope,
          writableBindings,
          readOnlyBindings
        )
      ) {
        reject();
      }
    },

    ForOfStatement(path) {
      if (!safe) {
        return;
      }

      const { left } = path.node;

      if (
        !t.isVariableDeclaration(left) &&
        !isSafeWriteTarget(
          path.get("left"),
          functionScope,
          writableBindings,
          readOnlyBindings
        )
      ) {
        reject();
      }
    },

    CallExpression(path) {
      if (safe && !isSafeCallee(path, functionScope, taint, allowedBindings)) {
        reject();
      }
    },

    NewExpression(path) {
      if (safe && !isSafeCallee(path, functionScope, taint, allowedBindings)) {
        reject();
      }
    },
  });

  return safe;
}
