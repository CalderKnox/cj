import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import { evaluateConstant } from "../../expression/evaluator.js";
import { getStaticPropertyKey } from "../../expression/literal-lookup.js";
import { CHECK_ORDER } from "./constants.js";

/** 绑定声明对应的函数节点与路径。 */
export interface FunctionBindingLocation {
  readonly node: t.Function;
  readonly path: NodePath<t.Function>;
  readonly binding: Binding;
}

/** 失败证据记录的允许值类型。 */
export type EvidenceValue = string | number | boolean | null | undefined;
/** 失败证据字段集合。 */
export type EvidenceFields = Readonly<Record<string, EvidenceValue>>;

/** 间接解析证据字段的允许值（含纯 JSON 数组）。 */
export type ResolutionEvidenceValue =
  | EvidenceValue
  | readonly string[]
  | readonly (string | null)[];

/** 间接解析证据（纯 JSON），同时保留结构化字段供调用方读取。 */
export interface ResolutionEvidence {
  readonly [key: string]: ResolutionEvidenceValue | undefined;
  readonly snapshotId?: string;
  readonly stage?: string;
  readonly calleeKind?: string;
  readonly bindingKey?: string | null;
  readonly containerBindingKey?: string | null;
  readonly aliasBindings?: (string | null)[];
  readonly targetStart?: number | null;
  readonly targetEnd?: number | null;
  readonly tableKey?: string | null;
  readonly tableKind?: string | null;
  readonly keySource?: string | null;
  readonly keyType?: string | null;
  readonly checks?: string[];
  readonly code?: string | null;
}

/** 成员表达式节点（含可选链与缺失值）。 */
type MemberNode =
  | t.MemberExpression
  | t.OptionalMemberExpression
  | null
  | undefined;

/**
 * 纯证据 / 形状辅助：失败结果、span、绑定键、表形态与 Proxy 扫描。
 *
 * 本模块不依赖 resolver 的其他子模块，避免循环导入。
 */

/** 生成该解析形态下应执行的检查顺序。 */
export function successfulChecks(kind: string) {
  return kind === "member"
    ? [...CHECK_ORDER]
    : CHECK_ORDER.filter((check) => check !== "read-only-table");
}

/** 间接调用解析失败结果。 */
export interface IndirectCalleeFailure {
  readonly ok: false;
  readonly targetPath: null;
  readonly targetNode: null;
  readonly params: null;
  readonly binding: null;
  readonly containerBinding: null;
  readonly tableKey: ResolutionEvidenceValue;
  readonly evidence: ResolutionEvidence;
  readonly reason: string;
}

/** 间接调用解析成功结果。 */
export interface IndirectCalleeSuccess {
  readonly ok: true;
  readonly targetPath: NodePath<t.Function>;
  readonly targetNode: t.Function;
  readonly params: t.Identifier[];
  readonly binding: Binding | null;
  readonly containerBinding: Binding | null;
  readonly tableKey: string | null;
  readonly evidence: ResolutionEvidence;
  readonly reason: null;
}

/** 间接调用解析结果。 */
export type IndirectCalleeResult =
  | IndirectCalleeFailure
  | IndirectCalleeSuccess;

/** 构造统一的 resolver 失败结果（含纯数据 evidence）。 */
export function fail(
  facts: { readonly snapshotId: string },
  reason: string,
  stage: string,
  evidence: EvidenceFields = {},
  calleeKind: string | null = null
) {
  const payload = {
    snapshotId: facts.snapshotId,
    stage,
    ...(calleeKind === null ? {} : { calleeKind }),
    ...evidence,
  };

  const result: IndirectCalleeFailure = {
    ok: false,
    targetPath: null,
    targetNode: null,
    params: null,
    binding: null,
    containerBinding: null,
    tableKey: evidence.tableKey ?? null,
    evidence: payload,
    reason,
  };

  return result;
}

/** 构造引用分类的拒绝结果。 */
export function rejectReference(reason: string, code: string) {
  return { ok: false, reason, code };
}

/** 从绑定声明中取出函数节点与路径。 */
export const functionOfBinding: (
  binding: Binding | null | undefined
) => FunctionBindingLocation | null = (binding) => {
  if (!binding) {
    return null;
  }

  const path = binding.path;

  if (!path?.node) {
    return null;
  }

  if (path.isFunctionDeclaration()) {
    return { node: path.node, path, binding };
  }

  if (path.isVariableDeclarator()) {
    const { id } = path.node;
    const name = binding.identifier?.name;

    if (!name || !t.isIdentifier(id) || id.name !== name) {
      return null;
    }

    const initPath = path.get("init");

    if (
      initPath?.node &&
      (initPath.isFunctionExpression() || initPath.isArrowFunctionExpression())
    ) {
      return { node: initPath.node, path: initPath, binding };
    }
  }

  return null;
};

/** 返回不支持的函数形态 code；支持时返回 null。 */
export function unsupportedFunctionCode(node: t.Function) {
  if (node.async || node.generator) {
    return "async-or-generator";
  }

  if (node.params.some((param) => t.isRestElement(param))) {
    return "rest-parameter";
  }

  if (!node.params.every((param) => t.isIdentifier(param))) {
    return "default-parameter";
  }

  const names = new Set<string>();

  for (const param of node.params) {
    if (!t.isIdentifier(param)) {
      return "default-parameter";
    }

    if (names.has(param.name)) {
      return "duplicate-parameter";
    }

    names.add(param.name);
  }

  return null;
}

/** 定位绑定对应的声明路径。 */
export const findDeclarator: (
  binding: Binding | null | undefined
) => NodePath<t.VariableDeclarator> | null = (binding) => {
  const name = binding?.identifier?.name;

  if (!name) {
    return null;
  }

  if (binding.path.isVariableDeclarator()) {
    const { id } = binding.path.node;

    return t.isIdentifier(id) && id.name === name ? binding.path : null;
  }

  if (binding.path.isVariableDeclaration()) {
    for (const candidate of binding.path.get("declarations")) {
      const { id } = candidate.node;

      if (t.isIdentifier(id) && id.name === name) {
        return candidate;
      }
    }
  }

  return null;
};

type IsProxyExpression = (node: t.Node | null | undefined) => boolean;

/** 判断节点是否是 new Proxy(...) / Proxy.revocable(...) 及其 `.proxy` 结果。 */
export const isProxyExpression: IsProxyExpression = (node) => {
  if (!node) {
    return false;
  }

  if (t.isNewExpression(node)) {
    return isProxyIdentifier(node.callee);
  }

  if (t.isCallExpression(node)) {
    const { callee } = node;

    return (
      t.isMemberExpression(callee) &&
      staticKeyOfMember(callee) === "revocable" &&
      isProxyIdentifier(callee.object)
    );
  }

  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    return (
      staticKeyOfMember(node) === "proxy" && isProxyExpression(node.object)
    );
  }

  return false;
};

/** 判断标识符 / 全局对象成员是否指向 Proxy 构造器。 */
export function isProxyIdentifier(node: t.Node | null | undefined) {
  if (t.isIdentifier(node, { name: "Proxy" })) {
    return true;
  }

  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    return staticKeyOfMember(node) === "Proxy";
  }

  return false;
}

/** 全程序扫描 `new Proxy` / `Proxy.revocable`；用于 hazards 与 fail-closed。 */
export function collectProxyHazards(programPath: NodePath<t.Program>) {
  const proxyStarts: number[] = [];

  programPath.traverse({
    NewExpression(path) {
      if (
        isProxyIdentifier(path.node.callee) &&
        !path.scope.getBinding("Proxy")
      ) {
        proxyStarts.push(path.node.start ?? -1);
      }
    },
    CallExpression(path) {
      const { callee } = path.node;

      if (
        t.isMemberExpression(callee) &&
        !callee.computed &&
        t.isIdentifier(callee.property, { name: "revocable" }) &&
        isProxyIdentifier(callee.object) &&
        !path.scope.getBinding("Proxy")
      ) {
        proxyStarts.push(path.node.start ?? -1);
      }
    },
  });

  proxyStarts.sort((left, right) => left - right);

  return { hasProxy: proxyStarts.length > 0, proxyStarts };
}

/** 返回成员表达式的静态属性键；动态键返回 null。 */
export function staticKeyOfMember(memberNode: MemberNode) {
  if (!memberNode) {
    return null;
  }

  return getStaticPropertyKey(memberNode);
}

/** 静态键的 JS 类型；用于 P2-G 区分字符串键与数字键（`constant-key`）。 */
export function staticKeyTypeOf(memberNode: MemberNode) {
  if (!memberNode?.computed) {
    return "string";
  }

  const result = evaluateConstant(memberNode.property);

  return result.ok ? typeof result.value : null;
}

/**
 * 表形态摘要（纯数据）：
 * - `alias-table`：经过 `const U = T` 别名链；
 * - `factory-table`：`const T = make()`；
 * - `array-table` / `object-pool`：直接字面量。
 */
export function tableKindOf(table: {
  readonly chain: readonly unknown[];
  readonly factoryBinding?: unknown;
  readonly initPath: NodePath;
}) {
  if (table.chain.length > 1) {
    return "alias-table";
  }

  if (table.factoryBinding) {
    return "factory-table";
  }

  if (table.initPath.isArrayExpression()) {
    return "array-table";
  }

  if (table.initPath.isObjectExpression()) {
    return "object-pool";
  }

  return "unknown";
}

/** 把数组表键转换为非负整数下标（失败返回 null）。 */
export function arrayIndexFromKey(key: string) {
  if (!/^(?:0|[1-9]\d*)$/.test(key)) {
    return null;
  }

  const index = Number(key);

  return Number.isSafeInteger(index) ? index : null;
}

/** 生成稳定的绑定标识串（scope + name）。 */
export function bindingKeyOf(binding: Binding | null | undefined) {
  if (!binding) {
    return null;
  }

  const name = binding.identifier?.name ?? "?";
  const start = binding.path?.node?.start;

  return `${binding.kind ?? "unknown"}:${name}:${typeof start === "number" ? start : "?"}`;
}

/** 返回节点的源码 span（缺失时 start/end 均为 null）。 */
export function spanOf(node: t.Node | null | undefined) {
  return {
    start: typeof node?.start === "number" ? node.start : null,
    end: typeof node?.end === "number" ? node.end : null,
  };
}

/** 统计子树节点数（用于预算）。 */
export function countNodes(node: t.Node) {
  let count = 0;

  t.traverseFast(node, () => {
    count += 1;
  });

  return count;
}

/** 判断节点是否位于给定祖先子树内。 */
export function isNodeInside(
  node: t.Node | null | undefined,
  ancestor: t.Node | null | undefined
) {
  return Boolean(
    node &&
    ancestor &&
    typeof node.start === "number" &&
    typeof ancestor.start === "number" &&
    typeof node.end === "number" &&
    typeof ancestor.end === "number" &&
    node.start >= ancestor.start &&
    node.end <= ancestor.end
  );
}
