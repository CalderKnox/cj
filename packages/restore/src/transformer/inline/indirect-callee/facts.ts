import type { Binding, NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
} from "@cj/core/utils/globals.js";

import { createAnalysisFacts, FACT_RESULTS } from "../../analysis/facts.js";
import type { AnalysisFactsOptions } from "../../analysis/facts.js";
import { getStaticPropertyKey } from "../../expression/literal-lookup.js";
import { safeLiteralTableForBinding } from "../../reference/table-analysis.js";
import { collectInlineDynamicScope } from "../program-facts.js";
import { DEFAULT_INDIRECT_BUDGETS } from "./constants.js";
import {
  bindingKeyOf,
  collectProxyHazards,
  staticKeyTypeOf,
} from "./evidence.js";

type IndirectBudgets = typeof DEFAULT_INDIRECT_BUDGETS;

interface ConstantFact {
  readonly result: string;
  readonly value: unknown;
  readonly reasonCode: string | null;
}

interface AnalysisFacts {
  queryConstant: (path: NodePath) => ConstantFact;
}

interface FactOptions {
  readonly sourceHash?: string;
  readonly astVersion?: number;
  readonly factOptions?: AnalysisFactsOptions;
  readonly budgets?: Partial<IndirectBudgets>;
}

/** 静态键的来源分类。 */
type KeySource = "missing" | "static" | "unmapped" | "constant" | "unknown";

interface KeyFact {
  readonly key: string | null;
  readonly source: KeySource;
  readonly keyType: string | null;
  readonly fact: ConstantFact | null;
}

interface LiteralTable {
  readonly init: t.Node;
  readonly bindings: Iterable<Binding>;
}

/** 解析器需要的事实包。 */
export interface IndirectFacts {
  readonly snapshotId: string;
  readonly programPath: NodePath<t.Program>;
  readonly taint: ReturnType<typeof collectGlobalTaint>;
  readonly memberWrites: Set<string>;
  readonly constants: AnalysisFacts;
  readonly hazards: {
    readonly hasProxy: boolean;
    readonly proxyStarts: readonly number[];
    readonly accessorWrites: readonly unknown[];
  };
  readonly budgets: Record<keyof IndirectBudgets, number>;
  queryKey: (
    memberPath: NodePath<t.MemberExpression | t.OptionalMemberExpression>
  ) => KeyFact;
  resolveTable: (binding: Binding) =>
    | { readonly ok: false; readonly reason: "not-a-safe-table" }
    | {
        readonly ok: true;
        readonly initNode: t.Node;
        readonly bindingKeys: string[];
      };
}

/**
 * 建立解析器需要的事实包。
 *
 * `programPath` 必须是 Program NodePath。`facts` 生命周期与一轮 pass 相同；
 * 解析器不缓存跨轮结果，`constants` 负责快照失效。
 *
 */
export function createIndirectFacts(
  programPath: NodePath<t.Program>,
  options: FactOptions = {}
) {
  if (!programPath?.isProgram()) {
    throw new TypeError("createIndirectFacts() expects a Program NodePath");
  }

  const baseTaint = collectGlobalTaint(programPath);
  // 动态作用域字段按当前 AST 现算，覆盖可能陈旧的 generation 缓存。
  const dynamicScope = collectInlineDynamicScope(programPath);
  const taint = {
    ...baseTaint,
    hasDirectEval: dynamicScope.hasDirectEval,
    hasDynamicCode: dynamicScope.hasDynamicCode,
    hasWith: dynamicScope.hasWith,
  };
  const memberWrites = collectGlobalMemberWrites(programPath);
  const proxies = collectProxyHazards(programPath);
  const budgets: Record<keyof IndirectBudgets, number> = {
    ...DEFAULT_INDIRECT_BUDGETS,
  };

  for (const [key, value] of Object.entries(options.budgets ?? {})) {
    if (Number.isInteger(value) && value > 0) {
      Reflect.set(budgets, key, value);
    }
  }

  // SAFETY: createAnalysisFacts() exposes the documented constant-query surface.
  const constants = createAnalysisFacts(programPath, {
    ...options.factOptions,
    ...(options.sourceHash === undefined
      ? {}
      : { sourceHash: options.sourceHash }),
    ...(options.astVersion === undefined
      ? {}
      : { astVersion: options.astVersion }),
  }) as AnalysisFacts;

  const snapshotId = `${options.sourceHash ?? "no-source"}:${options.astVersion ?? 0}`;

  const facts: IndirectFacts = {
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
    queryKey(
      memberPath: NodePath<t.MemberExpression | t.OptionalMemberExpression>
    ) {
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
    resolveTable(binding: Binding) {
      // SAFETY: safeLiteralTableForBinding() returns the literal-table shape consumed here.
      const table = safeLiteralTableForBinding(binding, {
        memberWrites,
      }) as LiteralTable | null;

      if (!table) {
        return { ok: false, reason: "not-a-safe-table" };
      }

      return {
        ok: true,
        initNode: table.init,
        bindingKeys: [...table.bindings]
          .map((item) => bindingKeyOf(item))
          .filter((key): key is string => key !== null)
          .sort(),
      };
    },
  };

  return facts;
}
