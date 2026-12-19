import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import type { PrimitiveConstant } from "@cj/core/shared/constant-eval.js";

import { evaluateConstant } from "../../expression/evaluator.js";
import {
  getObjectPropertyKey,
  getStaticPropertyKey,
  isReadUse,
} from "../../expression/literal-lookup.js";
import { isInitializedBeforeRead } from "../../inline/binding-initialization.js";
import { safeLiteralTableForBinding } from "../../reference/table-analysis.js";
import { switchKey } from "../state-key.js";
import { isScriptGlobalVarBinding } from "../state-usage.js";
import {
  JUMP_CODES,
  JUMP_REASONS,
  MAX_ALIAS_DEPTH,
  READ_ONLY_METHODS,
} from "./constants.js";
import { bindingKey } from "./evidence.js";
import {
  bindingHasMultipleDefinitions,
  containsCallApplyBind,
} from "./state-analysis.js";

/** 表解析需要的预算、观测与全局写入事实。 */
export interface TableAnalysisOptions {
  budgets: { maxTableEntries: number };
  observations: { arrayHoles?: boolean };
  memberWrites: ReadonlySet<string> | null | undefined;
  readPath?: NodePath | null;
}

/** 跳转表读取结果：命中原始值或返回稳定拒绝码。 */
export type TableLookup =
  | { ok: true; value: PrimitiveConstant }
  | { ok: false; reason: string; code: string };

/** 只读跳转表的查询面。 */
export interface JumpTable {
  kind: "array" | "object";
  size: number;
  init?: t.Node;
  lookup: (value: PrimitiveConstant) => TableLookup;
}

/** 成功解析的只读常量表。 */
export interface TableAnalysisSuccess {
  ok: true;
  stage: "table";
  bindingKey: string;
  table: JumpTable;
}

/** 表解析失败时携带的稳定拒绝原因。 */
export interface TableAnalysisFailure {
  ok: false;
  stage: string;
  reason: string;
  code: string;
}

/** 表解析的判别式结果。 */
export type TableAnalysis = TableAnalysisSuccess | TableAnalysisFailure;

/** 带缓存与“首个表”约束的解析器。 */
export interface TableResolver {
  first: TableAnalysisSuccess | null;
  resolve: (binding: Binding | null | undefined) => TableAnalysis;
}

type TableInitResult = { ok: true; table: JumpTable } | TableAnalysisFailure;

interface TableEntry {
  hole?: true;
  value?: PrimitiveConstant;
}

type ConstantPrimitive = { ok: true; value: PrimitiveConstant } | { ok: false };

/* ------------------------------ 表解析 ------------------------------ */

/** 构造只读跳转表解析器（表值必须是原始状态键）。 */
export const createTableResolver: (
  analysisOptions: TableAnalysisOptions
) => TableResolver = (analysisOptions) => {
  const cache = new Map<Binding | null | undefined, TableAnalysis>();

  const resolver: TableResolver = {
    first: null,
    resolve(binding) {
      const cached = cache.get(binding);

      if (cached) {
        return cached;
      }

      let result = analyzeTableBinding(binding, analysisOptions);

      if (result.ok) {
        if (resolver.first && resolver.first.table.init !== result.table.init) {
          result = tableFailure(
            JUMP_REASONS.MULTIPLE_REACHING_DEFINITIONS,
            JUMP_CODES.MULTIPLE_TABLES
          );
        } else if (!resolver.first) {
          resolver.first = result;
        }
      }

      cache.set(binding, result);

      return result;
    },
  };

  return resolver;
};

const tableFailure: (reason: string, code: string) => TableAnalysisFailure = (
  reason,
  code
) => ({
  ok: false,
  stage: "table",
  reason,
  code,
});

const analyzeTableBinding: (
  binding: Binding | null | undefined,
  analysisOptions: TableAnalysisOptions
) => TableAnalysis = (binding, analysisOptions) => {
  if (!binding) {
    return tableFailure(
      JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      JUMP_CODES.UNBOUND_TABLE
    );
  }

  if (!binding.constant) {
    return bindingHasMultipleDefinitions(binding)
      ? tableFailure(
          JUMP_REASONS.MULTIPLE_REACHING_DEFINITIONS,
          JUMP_CODES.MULTIPLE_DEFINITIONS
        )
      : tableFailure(JUMP_REASONS.MUTABLE_BINDING, JUMP_CODES.TABLE_REASSIGNED);
  }

  // 顶层 `var` / 函数声明同时是全局对象属性；`globalThis.J = ...` / 全局成员
  // 调用（如 `globalThis.J.fill(...)`）都会绕过 Babel binding 的常量性，必须
  // 与状态变量一样无条件拒绝脚本全局表绑定。
  if (isScriptGlobalVarBinding(binding)) {
    return tableFailure(
      JUMP_REASONS.MUTABLE_BINDING,
      JUMP_CODES.GLOBAL_ALIAS_WRITE
    );
  }

  if (initIsProxy(bindingInit(binding))) {
    return tableFailure(JUMP_REASONS.GETTER_OR_PROXY, JUMP_CODES.PROXY);
  }

  if (containsCallApplyBind(bindingInit(binding))) {
    return tableFailure(
      JUMP_REASONS.CALL_APPLY_BIND,
      JUMP_CODES.CALL_APPLY_BIND
    );
  }

  if (hasAliasCycle(binding)) {
    return tableFailure(JUMP_REASONS.RECURSION, JUMP_CODES.ALIAS_CYCLE);
  }

  const safe = safeLiteralTableForBinding(binding);

  if (!safe) {
    const classified = classifyTableFailure(binding);

    if (classified) {
      return classified;
    }

    return tableFailure(
      JUMP_REASONS.UNSUPPORTED_STRUCTURE,
      JUMP_CODES.UNSAFE_TABLE
    );
  }

  // 别名链上的任一绑定（`const U = J` 的根 J）也可能是顶层 `var`；
  // `safeLiteralTableForBinding` 会跟随别名，但只看外层 binding 会漏掉根。
  const readPath = analysisOptions.readPath;

  for (const chainBinding of safe.bindings) {
    if (isScriptGlobalVarBinding(chainBinding)) {
      return tableFailure(
        JUMP_REASONS.MUTABLE_BINDING,
        JUMP_CODES.GLOBAL_ALIAS_WRITE
      );
    }

    if (readPath && !isInitializedBeforeRead(chainBinding, readPath)) {
      // 表必须在循环执行前完成初始化，否则原程序会读取未初始化值或触发
      // TDZ，而还原会把该读取折叠成静态表项。
      return tableFailure(
        JUMP_REASONS.UNSUPPORTED_STRUCTURE,
        JUMP_CODES.UNSAFE_TABLE
      );
    }
  }

  const analyzed = analyzeTableInit(safe.init, analysisOptions);

  if (!analyzed.ok) {
    return analyzed;
  }

  return {
    ok: true,
    stage: "table",
    bindingKey: bindingKey(binding),
    table: { ...analyzed.table, init: safe.init },
  };
};

/** 返回绑定声明的初始化表达式节点。 */
export function bindingInit(binding: Binding | null | undefined) {
  const path = binding?.path;

  if (path?.isVariableDeclarator()) {
    return path.node.init ?? null;
  }

  if (path?.isVariableDeclaration()) {
    for (const declarator of path.node.declarations) {
      if (declarator.id === binding?.identifier) {
        return declarator.init ?? null;
      }
    }
  }

  return null;
}

function aliasDepth(binding: Binding) {
  const seen = new Set<Binding>();
  let depth = 0;
  let current: Binding | null = binding;

  while (current) {
    if (seen.has(current)) {
      return Number.POSITIVE_INFINITY;
    }

    seen.add(current);

    const init = bindingInit(current);

    if (!init || !t.isIdentifier(init)) {
      break;
    }

    const next = current.path?.scope?.getBinding(init.name);

    if (!next) {
      break;
    }

    depth += 1;
    current = next;
  }

  return depth;
}

function hasAliasCycle(binding: Binding) {
  const seen = new Set<Binding>();
  let current: Binding | null = binding;

  while (current) {
    if (seen.has(current)) {
      return true;
    }

    seen.add(current);
    const init = bindingInit(current);

    if (!init || !t.isIdentifier(init)) {
      return false;
    }

    current = current.path?.scope?.getBinding(init.name) ?? null;
  }

  return false;
}

function initIsProxy(node: t.Node | null | undefined) {
  if (!node) {
    return false;
  }

  if (t.isNewExpression(node)) {
    return isProxyCallee(node.callee);
  }

  if (t.isCallExpression(node)) {
    return isProxyCallee(node.callee);
  }

  return false;
}

function isProxyCallee(callee: t.Node) {
  if (t.isIdentifier(callee, { name: "Proxy" })) {
    return true;
  }

  return (
    t.isMemberExpression(callee) &&
    !callee.computed &&
    t.isIdentifier(callee.object, { name: "Proxy" }) &&
    t.isIdentifier(callee.property, { name: "revocable" })
  );
}

/**
 * `safeLiteralTableForBinding` 只返回 null，没有原因。这里对失败路径做保守
 * 分类，保证每个拒绝都有稳定的 reason / code；最终放行仍由安全分析决定。
 */
const classifyTableFailure: (
  binding: Binding
) => TableAnalysisFailure | null = (binding) => {
  if (!binding.constant) {
    return bindingHasMultipleDefinitions(binding)
      ? tableFailure(
          JUMP_REASONS.MULTIPLE_REACHING_DEFINITIONS,
          JUMP_CODES.MULTIPLE_DEFINITIONS
        )
      : tableFailure(JUMP_REASONS.MUTABLE_BINDING, JUMP_CODES.TABLE_REASSIGNED);
  }

  if (initIsProxy(bindingInit(binding))) {
    return tableFailure(JUMP_REASONS.GETTER_OR_PROXY, JUMP_CODES.PROXY);
  }

  if (containsCallApplyBind(bindingInit(binding))) {
    return tableFailure(
      JUMP_REASONS.CALL_APPLY_BIND,
      JUMP_CODES.CALL_APPLY_BIND
    );
  }

  if (hasAliasCycle(binding)) {
    return tableFailure(JUMP_REASONS.RECURSION, JUMP_CODES.ALIAS_CYCLE);
  }

  if (aliasDepth(binding) > MAX_ALIAS_DEPTH) {
    return tableFailure(JUMP_REASONS.MUTABLE_BINDING, JUMP_CODES.ALIAS_DEPTH);
  }

  for (const reference of binding.referencePaths) {
    if (!reference.node) {
      return tableFailure(JUMP_REASONS.DYNAMIC_WRITE, JUMP_CODES.TABLE_MUTATED);
    }

    const parent = reference.parentPath;

    if (!parent?.node) {
      return tableFailure(JUMP_REASONS.DYNAMIC_WRITE, JUMP_CODES.TABLE_MUTATED);
    }

    if (parent.isMemberExpression() && parent.node.object === reference.node) {
      if (!isReadUse(parent)) {
        return tableFailure(
          JUMP_REASONS.DYNAMIC_WRITE,
          JUMP_CODES.TABLE_MUTATED
        );
      }

      const key = getStaticPropertyKey(parent.node);
      const grandparent = parent.parentPath;

      if (
        grandparent &&
        (grandparent.isCallExpression() || grandparent.isNewExpression()) &&
        grandparent.node.callee === parent.node
      ) {
        if (key == null || !READ_ONLY_METHODS.has(key)) {
          return tableFailure(
            JUMP_REASONS.DYNAMIC_WRITE,
            JUMP_CODES.TABLE_MUTATED
          );
        }
      }

      continue;
    }

    if (parent.isVariableDeclarator() && parent.node.init === reference.node) {
      continue;
    }

    if (
      parent.isArrayPattern() ||
      parent.isObjectPattern() ||
      parent.isAssignmentPattern() ||
      parent.isRestElement()
    ) {
      return tableFailure(JUMP_REASONS.DYNAMIC_WRITE, JUMP_CODES.TABLE_MUTATED);
    }

    return tableFailure(JUMP_REASONS.IDENTITY_ESCAPE, JUMP_CODES.TABLE_ESCAPED);
  }

  return null;
};

const analyzeTableInit: (
  init: t.Expression | null,
  options: TableAnalysisOptions
) => TableInitResult = (init, options) => {
  if (t.isArrayExpression(init)) {
    return analyzeArrayTable(init, options);
  }

  if (t.isObjectExpression(init)) {
    return analyzeObjectTable(init, options);
  }

  return tableFailure(
    JUMP_REASONS.UNSUPPORTED_STRUCTURE,
    JUMP_CODES.UNSUPPORTED_TABLE_STRUCTURE
  );
};

const analyzeArrayTable: (
  init: t.ArrayExpression,
  options: TableAnalysisOptions
) => TableInitResult = (init, options) => {
  const elements = init.elements;

  if (elements.length > options.budgets.maxTableEntries) {
    return {
      ok: false,
      stage: "budget",
      reason: JUMP_REASONS.BUDGET,
      code: JUMP_CODES.BUDGET_EXHAUSTED,
    };
  }

  const entries = new Map<string, TableEntry>();

  for (let index = 0; index < elements.length; index++) {
    const element = elements[index];

    if (t.isSpreadElement(element)) {
      return tableFailure(
        JUMP_REASONS.UNSUPPORTED_STRUCTURE,
        JUMP_CODES.UNSUPPORTED_TABLE_STRUCTURE
      );
    }

    if (element == null) {
      if (options.observations?.arrayHoles !== true) {
        return tableFailure(
          JUMP_REASONS.UNSUPPORTED_STRUCTURE,
          JUMP_CODES.SPARSE_TABLE
        );
      }

      entries.set(String(index), { hole: true });
      continue;
    }

    const value = constantPrimitive(element);

    if (!value.ok) {
      return tableFailure(
        JUMP_REASONS.UNSUPPORTED_STRUCTURE,
        JUMP_CODES.NON_PRIMITIVE_TABLE_VALUE
      );
    }

    entries.set(String(index), { value: value.value });
  }

  return { ok: true, table: makeTable("array", entries, elements.length) };
};

const analyzeObjectTable: (
  init: t.ObjectExpression,
  options: TableAnalysisOptions
) => TableInitResult = (init, options) => {
  const properties = init.properties;

  if (properties.length > options.budgets.maxTableEntries) {
    return {
      ok: false,
      stage: "budget",
      reason: JUMP_REASONS.BUDGET,
      code: JUMP_CODES.BUDGET_EXHAUSTED,
    };
  }

  const entries = new Map<string, TableEntry>();

  for (const property of properties) {
    if (t.isObjectMethod(property)) {
      if (property.kind === "get" || property.kind === "set") {
        return tableFailure(JUMP_REASONS.GETTER_OR_PROXY, JUMP_CODES.ACCESSOR);
      }

      return tableFailure(
        JUMP_REASONS.UNSUPPORTED_STRUCTURE,
        JUMP_CODES.UNSUPPORTED_TABLE_STRUCTURE
      );
    }

    if (t.isSpreadElement(property) || !t.isObjectProperty(property)) {
      return tableFailure(
        JUMP_REASONS.UNSUPPORTED_STRUCTURE,
        JUMP_CODES.UNSUPPORTED_TABLE_STRUCTURE
      );
    }

    const key = getObjectPropertyKey(property);

    if (key == null) {
      return tableFailure(
        JUMP_REASONS.UNSUPPORTED_STRUCTURE,
        JUMP_CODES.NON_STATIC_TABLE_KEY
      );
    }

    if (key === "__proto__") {
      return tableFailure(JUMP_REASONS.GETTER_OR_PROXY, JUMP_CODES.PROTO_KEY);
    }

    const value = constantPrimitive(property.value);

    if (!value.ok) {
      return tableFailure(
        JUMP_REASONS.UNSUPPORTED_STRUCTURE,
        JUMP_CODES.NON_PRIMITIVE_TABLE_VALUE
      );
    }

    entries.set(key, { value: value.value });
  }

  return { ok: true, table: makeTable("object", entries, properties.length) };
};

function makeTable(
  kind: "array" | "object",
  entries: Map<string, TableEntry>,
  size: number
) {
  const table: JumpTable = {
    kind,
    size,
    lookup(value) {
      const key = propertyKeyOf(value);

      if (key == null) {
        return {
          ok: false,
          reason: JUMP_REASONS.UNSUPPORTED_STRUCTURE,
          code: JUMP_CODES.NON_PRIMITIVE_TABLE_VALUE,
        };
      }

      if (kind === "array" && key === "length") {
        return { ok: true, value: size };
      }

      const entry = entries.get(key);

      if (!entry) {
        return {
          ok: false,
          reason: JUMP_REASONS.UNSUPPORTED_STRUCTURE,
          code: JUMP_CODES.TABLE_ENTRY_MISSING,
        };
      }

      if (entry.hole) {
        return {
          ok: false,
          reason: JUMP_REASONS.UNSUPPORTED_STRUCTURE,
          code: JUMP_CODES.NON_PRIMITIVE_TABLE_VALUE,
        };
      }

      return { ok: true, value: entry.value };
    },
  };

  return table;
}

const constantPrimitive: (
  node: t.Node | null | undefined
) => ConstantPrimitive = (node) => {
  const result = evaluateConstant(node);

  if (!result.ok || switchKey(result.value) == null) {
    return { ok: false };
  }

  return { ok: true, value: result.value };
};

function propertyKeyOf(value: PrimitiveConstant) {
  if (typeof value === "symbol") {
    return null;
  }

  if (typeof value === "string") {
    return value;
  }

  return String(value);
}
