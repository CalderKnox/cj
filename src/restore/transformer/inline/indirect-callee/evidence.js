import * as t from "@babel/types";

import { evaluateConstant } from "../../expression/evaluator.js";
import { getStaticPropertyKey } from "../../expression/literal-lookup.js";
import { CHECK_ORDER } from "./constants.js";

/**
 * 纯证据 / 形状辅助：失败结果、span、绑定键、表形态与 Proxy 扫描。
 *
 * 本模块不依赖 resolver 的其他子模块，避免循环导入。
 */

export function successfulChecks(kind) {
  return kind === "member"
    ? [...CHECK_ORDER]
    : CHECK_ORDER.filter((check) => check !== "read-only-table");
}

/** 构造统一的 resolver 失败结果（含纯数据 evidence）。 */
export function fail(facts, reason, stage, evidence = {}, calleeKind = null) {
  const payload = {
    snapshotId: facts.snapshotId,
    stage,
    ...(calleeKind === null ? {} : { calleeKind }),
    ...evidence,
  };

  return {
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
}

/** 构造引用分类的拒绝结果。 */
export function rejectReference(reason, code) {
  return { ok: false, reason, code };
}

/** 从绑定声明中取出函数节点与路径。 */
export function functionOfBinding(binding) {
  const path = binding?.path;

  if (!path?.node) {
    return null;
  }

  if (path.isFunctionDeclaration()) {
    return { node: path.node, path, binding };
  }

  if (path.isVariableDeclarator()) {
    const initPath = path.get("init");

    if (
      initPath?.node &&
      (initPath.isFunctionExpression() || initPath.isArrowFunctionExpression())
    ) {
      return { node: initPath.node, path: initPath, binding };
    }
  }

  return null;
}

/** 返回不支持的函数形态 code；支持时返回 null。 */
export function unsupportedFunctionCode(node) {
  if (node.async || node.generator) {
    return "async-or-generator";
  }

  if (node.params.some((param) => t.isRestElement(param))) {
    return "rest-parameter";
  }

  if (!node.params.every((param) => t.isIdentifier(param))) {
    return "default-parameter";
  }

  return null;
}

/** 定位绑定对应的声明路径。 */
export function findDeclarator(binding) {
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
}

/** 判断节点是否是 new Proxy(...) / Proxy.revocable(...)。 */
export function isProxyExpression(node) {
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
      !callee.computed &&
      t.isIdentifier(callee.property, { name: "revocable" }) &&
      isProxyIdentifier(callee.object)
    );
  }

  return false;
}

/** 判断标识符是否绑定到 Proxy 构造器 / revocable。 */
export function isProxyIdentifier(node) {
  return t.isIdentifier(node, { name: "Proxy" });
}

/** 全程序扫描 `new Proxy` / `Proxy.revocable`；用于 hazards 与 fail-closed。 */
export function collectProxyHazards(programPath) {
  const proxyStarts = [];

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
export function staticKeyOfMember(memberNode) {
  if (!memberNode) {
    return null;
  }

  return getStaticPropertyKey(memberNode);
}

/** 静态键的 JS 类型；用于 P2-G 区分字符串键与数字键（`constant-key`）。 */
export function staticKeyTypeOf(memberNode) {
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
export function tableKindOf(table) {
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
export function arrayIndexFromKey(key) {
  if (!/^(?:0|[1-9]\d*)$/.test(key)) {
    return null;
  }

  const index = Number(key);

  return Number.isSafeInteger(index) ? index : null;
}

/** 生成稳定的绑定标识串（scope + name）。 */
export function bindingKeyOf(binding) {
  if (!binding) {
    return null;
  }

  const name = binding.identifier?.name ?? "?";
  const start = binding.path?.node?.start;

  return `${binding.kind ?? "unknown"}:${name}:${typeof start === "number" ? start : "?"}`;
}

/** 返回节点的源码 span（缺失时 start/end 均为 null）。 */
export function spanOf(node) {
  return {
    start: typeof node?.start === "number" ? node.start : null,
    end: typeof node?.end === "number" ? node.end : null,
  };
}

/** 统计子树节点数（用于预算）。 */
export function countNodes(node) {
  let count = 0;

  t.traverseFast(node, () => {
    count += 1;
  });

  return count;
}

/** 判断节点是否位于给定祖先子树内。 */
export function isNodeInside(node, ancestor) {
  return Boolean(
    node &&
    ancestor &&
    typeof node.start === "number" &&
    typeof ancestor.start === "number" &&
    node.start >= ancestor.start &&
    node.end <= ancestor.end
  );
}
