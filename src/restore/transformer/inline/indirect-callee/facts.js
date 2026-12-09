import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
} from "../../../../utils/globals.js";
import { createAnalysisFacts, FACT_RESULTS } from "../../analysis/facts.js";
import { getStaticPropertyKey } from "../../expression/literal-lookup.js";
import { safeLiteralTableForBinding } from "../../reference/table-analysis.js";
import { DEFAULT_INDIRECT_BUDGETS } from "./constants.js";
import {
  bindingKeyOf,
  collectProxyHazards,
  staticKeyTypeOf,
} from "./evidence.js";

/**
 * 建立解析器需要的事实包。
 *
 * `programPath` 必须是 Program NodePath。`facts` 生命周期与一轮 pass 相同；
 * 解析器不缓存跨轮结果，`constants` 负责快照失效。
 *
 * @param {import("@babel/traverse").NodePath} programPath
 * @param {{
 *   sourceHash?: string,
 *   astVersion?: number,
 *   factOptions?: object,
 *   budgets?: Partial<typeof DEFAULT_INDIRECT_BUDGETS>,
 * }} [options]
 */
export function createIndirectFacts(programPath, options = {}) {
  if (!programPath?.isProgram?.()) {
    throw new TypeError("createIndirectFacts() expects a Program NodePath");
  }

  const taint = collectGlobalTaint(programPath);
  const memberWrites = collectGlobalMemberWrites(programPath);
  const proxies = collectProxyHazards(programPath);
  const budgets = { ...DEFAULT_INDIRECT_BUDGETS };

  for (const [key, value] of Object.entries(options.budgets ?? {})) {
    if (Number.isInteger(value) && value > 0) {
      budgets[key] = value;
    }
  }

  const constants = createAnalysisFacts(programPath, {
    ...options.factOptions,
    ...(options.sourceHash === undefined
      ? {}
      : { sourceHash: options.sourceHash }),
    ...(options.astVersion === undefined
      ? {}
      : { astVersion: options.astVersion }),
  });

  const snapshotId = `${options.sourceHash ?? "no-source"}:${options.astVersion ?? 0}`;

  return {
    snapshotId,
    programPath,
    taint,
    memberWrites,
    constants,
    hazards: {
      hasProxy: proxies.hasProxy,
      proxyStarts: proxies.proxyStarts,
      accessorWrites: Array.isArray(taint.unobservableWrites)
        ? [...taint.unobservableWrites]
        : [],
    },
    budgets,

    /**
     * 解析成员键：静态键优先，其次要求事实引擎证明为字符串 / 数字常量。
     * 返回 `{ key, source, fact }`；无法证明时 `key === null`。
     *
     * @param {import("@babel/traverse").NodePath} memberPath
     */
    queryKey(memberPath) {
      if (!memberPath?.node) {
        return { key: null, source: "missing", keyType: null, fact: null };
      }

      const staticKey = getStaticPropertyKey(memberPath.node);

      if (staticKey != null) {
        return {
          key: staticKey,
          source: "static",
          keyType: staticKeyTypeOf(memberPath.node),
          fact: null,
        };
      }

      const propertyPath = memberPath.get?.("property");

      if (!propertyPath?.node) {
        return { key: null, source: "unmapped", keyType: null, fact: null };
      }

      const fact = constants.queryConstant(propertyPath);

      if (
        fact.result === FACT_RESULTS.PROVEN &&
        (typeof fact.value === "string" || typeof fact.value === "number")
      ) {
        return {
          key: String(fact.value),
          source: "constant",
          keyType: typeof fact.value,
          fact,
        };
      }

      return { key: null, source: "unknown", keyType: null, fact };
    },

    /**
     * 原始值跳转表的只读分析（A2 接口保留）。函数池不得使用本方法，
     * 必须走 `resolvePoolMethod` / `classifyTableReferences`。
     *
     * @param {object} binding
     */
    resolveTable(binding) {
      const table = safeLiteralTableForBinding(binding);

      if (!table) {
        return { ok: false, reason: "not-a-safe-table" };
      }

      return {
        ok: true,
        initNode: table.init,
        bindingKeys: [...table.bindings]
          .map((item) => bindingKeyOf(item))
          .sort(),
      };
    },
  };
}
