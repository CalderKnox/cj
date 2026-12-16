import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import { generate } from "@cj/core/utils/babel.js";
import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
  GLOBAL_MEMBER_WILDCARD,
} from "@cj/core/utils/globals.js";

import {
  classifyClosedExpression,
  hasUnsafeGlobalComputedWrite,
  isClosedReplacementPosition,
  isReplaceableKind,
} from "./closed-expression-safety.js";
import { buildDynamicConstantSource } from "./dynamic-constant-source.js";
import type { LiteralValue } from "./literal-node.js";

interface ClosedExpressionBaseOptions {
  readonly taint?: ReturnType<typeof collectGlobalTaint>;
  readonly memberWrites?: Set<string>;
  readonly reservedNodes?: ReadonlySet<t.Node>;
  readonly maxCandidates?: number;
  readonly maxSourceLength?: number;
}

interface ResolvedBinding {
  readonly value: LiteralValue;
}

interface DynamicConstantOptions extends ClosedExpressionBaseOptions {
  readonly maxBindingResolutions?: number;
  readonly resolveBinding?: (path: NodePath) => ResolvedBinding | null;
}

interface ClosedCandidate {
  readonly nodePath: NodePath;
  readonly source: string;
  readonly kind: "direct";
  readonly category: "expression" | "dynamic-constant";
  readonly constants: number;
}

interface ClosedExpressionContext {
  readonly taint: ReturnType<typeof collectGlobalTaint>;
  readonly memberWrites: Set<string>;
  readonly programScope: NodePath<t.Program>["scope"];
  readonly counter: { nodes: number };
  sawOperation: boolean;
  readonly resolveBinding: BindingResolver | null;
  bindings: Map<string, LiteralValue> | null;
}

type BindingResolver = (path: NodePath) => ResolvedBinding | null;

const CANDIDATE_NODE_TYPES = new Set([
  "ArrayExpression",
  "BinaryExpression",
  "CallExpression",
  "ConditionalExpression",
  "LogicalExpression",
  "MemberExpression",
  "ObjectExpression",
  "ParenthesizedExpression",
  "SequenceExpression",
  "TemplateLiteral",
  "UnaryExpression",
]);

const DEFAULT_MAX_CANDIDATES = 512;
const DEFAULT_MAX_SOURCE_LENGTH = 50_000;
const DEFAULT_MAX_BINDING_RESOLUTIONS = 256;

/**
 * 收集“封闭纯表达式”沙箱候选。
 *
 * 候选必须同时满足：位于可替换的读取位置、完全由字面量 / 白名单内建组成、
 * 不引用任何自由标识符，并且至少包含一次调用或成员读取（纯字面量运算由
 * `foldConstants` 的宿主侧静态求值负责，不重复交给沙箱）。
 *
 * 最外层候选被接受后会 `path.skip()` 其子树；嵌套候选留给外层流水线的
 * 下一轮。候选按 AST 顺序收集，保证预扫描与真实 pass 生成的源码逐字节一致。
 *
 */
export function collectClosedExpressionCandidates(
  programPath: NodePath<t.Program>,
  options: DynamicConstantOptions = {}
) {
  // 该入口的契约是“无自由标识符”；即使调用方传入 resolver 也忽略。
  const { resolveBinding: _resolveBinding, ...closedOptions } = options;

  return collectExpressionCandidates(programPath, closedOptions);
}

/**
 * 收集“动态常量”沙箱候选：封闭纯表达式 + 被证明为常量的自由标识符。
 *
 * `resolveBinding(path)` 必须是**已证明**的原始常量解析器（例如
 * `createHybridAnalysis().resolveConstant`；全局别名、只读全局、动态代码
 * 与 `arguments` 别名等策略都在解析层内执行）。没有 resolver 时退化为普通
 * 封闭表达式收集。解析次数有独立预算；同一 AST 读取点只解析一次。
 *
 */
export function collectDynamicConstantCandidates(
  programPath: NodePath<t.Program>,
  options: DynamicConstantOptions = {}
) {
  return collectExpressionCandidates(programPath, options);
}

function collectExpressionCandidates(
  programPath: NodePath<t.Program>,
  options: DynamicConstantOptions
) {
  const taint = options.taint ?? collectGlobalTaint(programPath);

  if (taint.hasDirectEval || taint.hasWith || taint.hasDynamicCode) {
    return [];
  }

  // 沙箱是干净 realm：宿主任何原型改写都不可见，整体拒绝而不是逐名猜测。
  if ((taint.prototypeTainted?.size ?? 0) > 0) {
    return [];
  }

  // 计算键改写内建全局对象无法由静态 taint 命名，整体拒绝。
  if (hasUnsafeGlobalComputedWrite(programPath)) {
    return [];
  }

  const memberWrites =
    options.memberWrites ?? collectGlobalMemberWrites(programPath);

  if (memberWrites.has(GLOBAL_MEMBER_WILDCARD)) {
    return [];
  }

  const reservedNodes = options.reservedNodes ?? new Set<t.Node>();
  const maxCandidates = options.maxCandidates ?? DEFAULT_MAX_CANDIDATES;
  const maxSourceLength = options.maxSourceLength ?? DEFAULT_MAX_SOURCE_LENGTH;
  const resolveBinding = createBindingResolver(options);
  const context: ClosedExpressionContext = {
    taint,
    memberWrites,
    programScope: programPath.scope,
    counter: { nodes: 0 },
    sawOperation: false,
    resolveBinding,
    bindings: null,
  };
  const candidates: ClosedCandidate[] = [];

  programPath.traverse({
    enter(path) {
      if (candidates.length >= maxCandidates) {
        path.stop();

        return;
      }

      if (!CANDIDATE_NODE_TYPES.has(path.node.type)) {
        return;
      }

      if (isReserved(path, reservedNodes)) {
        return;
      }

      if (!isClosedReplacementPosition(path)) {
        return;
      }

      context.counter.nodes = 0;
      context.sawOperation = false;
      context.bindings = new Map();

      const kind = classifyClosedExpression(path, context);

      if (!kind || !context.sawOperation || !isReplaceableKind(kind)) {
        return;
      }

      const bindings = context.bindings;

      if (!bindings) {
        return;
      }

      // SAFETY: CANDIDATE_NODE_TYPES is restricted to Babel expression nodes.
      const expression = path.node as t.Expression;
      const source =
        bindings.size === 0
          ? buildClosedExpressionSource(expression)
          : buildDynamicConstantSource(expression, bindings);

      if (!source || source.length > maxSourceLength) {
        return;
      }

      candidates.push({
        nodePath: path,
        source,
        kind: "direct",
        category: bindings.size === 0 ? "expression" : "dynamic-constant",
        constants: bindings.size,
      });
      path.skip();
    },
  });

  return candidates;
}

/**
 * 把候选表达式生成独立、可在封闭沙箱中执行的源码。
 *
 * 与 `native-source-read.ts` 使用同一形态（表达式本身作为脚本完成值），
 * 保证预扫描与真实 pass 的缓存键逐字节一致。
 *
 */
export function buildClosedExpressionSource(node: t.Node) {
  return `"use strict";\n(${generate(node)});`;
}

/**
 * 包装调用方的 resolver：同一 AST 读取点只解析一次，并限制总解析次数。
 * 预算耗尽后缓存 null，避免在同一轮里反复触发昂贵的分析。
 */
function createBindingResolver(options: DynamicConstantOptions) {
  if (typeof options.resolveBinding !== "function") {
    return null;
  }

  const configuredLimit = options.maxBindingResolutions;
  const limit =
    typeof configuredLimit === "number" && Number.isInteger(configuredLimit)
      ? configuredLimit
      : DEFAULT_MAX_BINDING_RESOLUTIONS;
  const cache = new WeakMap<t.Node, ResolvedBinding | null>();
  let resolutions = 0;

  return (path: NodePath) => {
    const { node } = path;

    if (!node) {
      return null;
    }

    if (cache.has(node)) {
      return cache.get(node) ?? null;
    }

    let resolved: ResolvedBinding | null = null;

    if (resolutions < limit) {
      resolutions += 1;
      resolved = options.resolveBinding ? options.resolveBinding(path) : null;
      resolved = resolved ?? null;
    }

    cache.set(node, resolved);

    return resolved;
  };
}

function isReserved(path: NodePath, reservedNodes: ReadonlySet<t.Node>) {
  if (reservedNodes.size === 0) {
    return false;
  }

  let current: NodePath | null = path;

  while (current) {
    if (reservedNodes.has(current.node)) {
      return true;
    }

    current = current.parentPath;
  }

  return false;
}
