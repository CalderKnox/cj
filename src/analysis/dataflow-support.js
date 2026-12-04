import * as t from "@babel/types";

/**
 * `dataflow.js` 的 pass 内辅助：定义归一、transfer、状态排序、动态构造识别与
 * 精度限制汇总。这里不新增分析语义，MECE 职责仍属于数据流层；这些导出只供
 * `dataflow.js` 使用，不承诺稳定的公共 API。
 *
 * @typedef {{
 *   id: string,
 *   nodeId: number,
 *   bindingKey: string,
 *   accessPath: string,
 *   name: string,
 *   defKind: string,
 *   kind: "declaration" | "assignment" | "update" | "param" | "var-hoist" | "function-hoist" | "import" | "catch",
 *   operator: string | null,
 *   field: boolean,
 *   loc: object | null,
 * }} DefinitionSite
 *
 * @typedef {{
 *   nodeId: number,
 *   kind: "read",
 *   name: string,
 *   bindingKey: string,
 *   accessPath: string,
 *   loc: object | null,
 * }} DefUseRecord
 */

/** 自增 / 自减运算符在语义上同时读和写。 */
const UPDATE_OPERATORS = new Set(["++", "--"]);

/** 引用层的 defKind 中，直接沿用为 DefinitionSite.kind 的几类。 */
const DIRECT_DEFINITION_KINDS = new Set([
  "param",
  "var-hoist",
  "function-hoist",
  "import",
  "catch",
]);

const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ObjectMethod",
  "ClassMethod",
  "ClassPrivateMethod",
]);

const CLASS_TYPES = new Set(["ClassDeclaration", "ClassExpression"]);

/**
 * 把引用层的定义记录转换为 DefinitionSite（保留 `dN` id）。
 *
 * @param {object} record
 * @returns {DefinitionSite}
 */
export function declarationSite(record) {
  return {
    id: record.id,
    nodeId: record.nodeId,
    bindingKey: record.bindingKey,
    accessPath: record.accessPath,
    name: record.name,
    defKind: record.defKind,
    kind: DIRECT_DEFINITION_KINDS.has(record.defKind)
      ? record.defKind
      : "declaration",
    operator: null,
    field: false,
    loc: record.loc ?? null,
  };
}

/**
 * 把引用层的写入记录转换为带合成 id 的 DefinitionSite。
 *
 * @param {object} record
 * @param {string} id
 * @returns {DefinitionSite}
 */
export function writeSite(record, id) {
  const kind = UPDATE_OPERATORS.has(record.operator) ? "update" : "assignment";

  return {
    id,
    nodeId: record.nodeId,
    bindingKey: record.bindingKey,
    accessPath: record.accessPath,
    name: record.name,
    defKind: kind,
    kind,
    operator: record.operator ?? null,
    // 字段写入不等于根绑定的重新定义；不能 kill 根绑定的到达定义。
    field: Boolean(record.field),
    loc: record.loc ?? null,
  };
}

/**
 * 写入按 CFG 节点顺序稳定排序，保证合成 id 可复现。
 *
 * @param {object[]} writes
 * @returns {object[]}
 */
export function orderedWrites(writes) {
  return writes
    .map((record, order) => ({ record, order }))
    .sort(
      (left, right) =>
        left.record.nodeId - right.record.nodeId || left.order - right.order
    )
    .map((entry) => entry.record);
}

/**
 * @param {DefinitionSite[]} definitions
 */
export function groupDefinitions(definitions) {
  const byId = new Map();
  const byNode = new Map();
  const rank = new Map();

  definitions.forEach((definition, index) => {
    byId.set(definition.id, definition);
    rank.set(definition.id, index);
    let list = byNode.get(definition.nodeId);

    if (!list) {
      list = [];
      byNode.set(definition.nodeId, list);
    }

    list.push(definition);
  });

  return { byId, byNode, rank };
}

/**
 * 前向 transfer：kill 同一 bindingKey 的旧定义，再 gen 本节点全部定义。
 *
 * @param {number} nodeId
 * @param {Set<string>} state
 * @param {{ byNode: Map<number, DefinitionSite[]>, byId: Map<string, DefinitionSite> }} groups
 * @returns {Set<string>}
 */
export function transferReaching(nodeId, state, groups) {
  const generated = (groups.byNode.get(nodeId) ?? []).filter(
    (definition) => !definition.field
  );

  if (generated.length === 0) {
    return state;
  }

  const genKeys = new Set(generated.map((definition) => definition.bindingKey));
  const next = new Set();

  for (const id of state) {
    const definition = groups.byId.get(id);

    if (definition && genKeys.has(definition.bindingKey)) {
      continue;
    }

    next.add(id);
  }

  for (const definition of generated) {
    next.add(definition.id);
  }

  return next;
}

/**
 * 后向 transfer：`use ∪ (out − def)`；入口定义不参与 kill。
 *
 * @param {import("./cfg.js").FunctionCFG} cfg
 * @param {number} nodeId
 * @param {Set<string>} state
 * @param {Map<number, Set<string>>} useByNode
 * @param {Map<number, Set<string>>} defByNode
 * @returns {Set<string>}
 */
export function transferLiveness(cfg, nodeId, state, useByNode, defByNode) {
  const uses = useByNode.get(nodeId);
  const defs = nodeId === cfg.entry ? null : defByNode.get(nodeId);

  const next = new Set();

  for (const key of state) {
    if (defs && defs.has(key)) {
      continue;
    }

    next.add(key);
  }

  if (uses) {
    for (const key of uses) {
      next.add(key);
    }
  }

  return next;
}

/**
 * 构造 defUse：每个定义 id 对应“仍被该定义到达”的读取记录。
 *
 * @param {object} references
 * @param {DefinitionSite[]} definitions
 * @param {{ byId: Map<string, DefinitionSite> }} groups
 * @param {Map<number, Set<string>>} inStates
 * @returns {Map<string, DefUseRecord[]>}
 */
export function buildDefUse(references, definitions, groups, inStates) {
  const defUse = new Map();

  for (const definition of definitions) {
    defUse.set(definition.id, []);
  }

  const reads = [...(references.reads ?? [])].sort(compareReads);

  for (const read of reads) {
    const state = inStates.get(read.nodeId);

    if (!state || state.size === 0) {
      continue;
    }

    const record = readRecord(read);

    for (const id of state) {
      const definition = groups.byId.get(id);

      if (!definition || definition.bindingKey !== read.bindingKey) {
        continue;
      }

      defUse.get(id)?.push(record);
    }
  }

  for (const list of defUse.values()) {
    list.sort(compareDefUseRecords);
  }

  return defUse;
}

/**
 * @param {object} read
 * @returns {DefUseRecord}
 */
function readRecord(read) {
  return {
    nodeId: read.nodeId,
    kind: "read",
    name: read.name,
    bindingKey: read.bindingKey,
    accessPath: read.accessPath,
    loc: read.loc ?? null,
  };
}

/**
 * 节点 → 读取到的 bindingKey 集合。
 *
 * @param {object[]} reads
 * @returns {Map<number, Set<string>>}
 */
export function groupUseKeys(reads) {
  const byNode = new Map();

  for (const read of reads) {
    addKey(byNode, read.nodeId, read.bindingKey);
  }

  return byNode;
}

/**
 * 节点 → 活跃性 kill 的 bindingKey 集合。字段写入不 kill 根绑定。
 *
 * @param {object} references
 * @param {DefinitionSite[]} definitions
 * @returns {Map<number, Set<string>>}
 */
export function groupLivenessDefKeys(references, definitions) {
  const byNode = new Map();

  for (const definition of definitions) {
    if (definition.kind === "assignment" || definition.kind === "update") {
      continue;
    }

    addKey(byNode, definition.nodeId, definition.bindingKey);
  }

  for (const write of references.writes ?? []) {
    if (write.field) {
      continue;
    }

    addKey(byNode, write.nodeId, write.bindingKey);
  }

  return byNode;
}

/**
 * @param {Map<number, Set<string>>} byNode
 * @param {number} nodeId
 * @param {string | null} key
 */
function addKey(byNode, nodeId, key) {
  if (typeof key !== "string") {
    return;
  }

  let set = byNode.get(nodeId);

  if (!set) {
    set = new Set();
    byNode.set(nodeId, set);
  }

  set.add(key);
}

/**
 * @param {Map<number, Set<string>>[]} maps
 * @returns {number}
 */
export function countKeys(...maps) {
  const keys = new Set();

  for (const map of maps) {
    for (const set of map.values()) {
      for (const key of set) {
        keys.add(key);
      }
    }
  }

  return keys.size;
}

/**
 * 定义数量决定的可收敛迭代上限。
 *
 * @param {import("./cfg.js").FunctionCFG} cfg
 * @param {number} definitionCount
 * @returns {number}
 */
export function definitionBudget(cfg, definitionCount) {
  return (cfg.nodes.length + 1) * (definitionCount + 1) * 2 + 100;
}

/**
 * bindingKey 数量决定的可收敛迭代上限。
 *
 * @param {import("./cfg.js").FunctionCFG} cfg
 * @param {number} keyCount
 * @returns {number}
 */
export function keyBudget(cfg, keyCount) {
  return (cfg.nodes.length + 1) * (keyCount + 1) * 2 + 100;
}

/**
 * @param {Set<string>} left
 * @param {Set<string>} right
 * @returns {Set<string>}
 */
export function joinSets(left, right) {
  if (right.size === 0) {
    return left;
  }

  if (left.size === 0) {
    return right;
  }

  let merged = null;

  for (const value of right) {
    if (left.has(value)) {
      continue;
    }

    if (!merged) {
      merged = new Set(left);
    }

    merged.add(value);
  }

  return merged ?? left;
}

/**
 * @param {Set<string>} left
 * @param {Set<string>} right
 * @returns {boolean}
 */
export function setsEqual(left, right) {
  if (left === right) {
    return true;
  }

  if (!left || !right || left.size !== right.size) {
    return false;
  }

  for (const value of left) {
    if (!right.has(value)) {
      return false;
    }
  }

  return true;
}

/**
 * 把状态里的定义 id 按定义表顺序重排，保证输出确定性。
 *
 * @param {Map<number, Set<string>>} states
 * @param {Map<string, number>} rank
 */
export function sortDefinitionStates(states, rank) {
  const compare = rankComparator(rank);

  for (const [nodeId, state] of states) {
    states.set(nodeId, new Set([...state].sort(compare)));
  }
}

/**
 * @param {Map<string, number>} rank
 * @returns {(left: string, right: string) => number}
 */
function rankComparator(rank) {
  return (left, right) => {
    const leftRank = rank.get(left) ?? Number.MAX_SAFE_INTEGER;
    const rightRank = rank.get(right) ?? Number.MAX_SAFE_INTEGER;

    if (leftRank !== rightRank) {
      return leftRank - rightRank;
    }

    return compareText(left, right);
  };
}

/**
 * 活跃性状态按 bindingKey 字典序重排。
 *
 * @param {Map<number, Set<string>>} states
 */
export function sortKeyStates(states) {
  for (const [nodeId, state] of states) {
    states.set(nodeId, new Set([...state].sort(compareText)));
  }
}

/**
 * @param {object} left
 * @param {object} right
 * @returns {number}
 */
function compareReads(left, right) {
  return (
    left.nodeId - right.nodeId ||
    compareText(left.accessPath, right.accessPath) ||
    compareText(left.name, right.name)
  );
}

/**
 * @param {DefUseRecord} left
 * @param {DefUseRecord} right
 * @returns {number}
 */
function compareDefUseRecords(left, right) {
  return (
    left.nodeId - right.nodeId ||
    compareText(left.accessPath, right.accessPath) ||
    compareText(left.name, right.name)
  );
}

/**
 * 发现排序：先按节点 id，再按 code，最后按定义 id。
 *
 * @param {object} left
 * @param {object} right
 * @returns {number}
 */
export function compareFindings(left, right) {
  return (
    left.nodeId - right.nodeId ||
    compareText(left.code, right.code) ||
    compareText(left.definitionId ?? "", right.definitionId ?? "")
  );
}

/**
 * 与区域设置无关的字符串比较。
 *
 * @param {string} left
 * @param {string} right
 * @returns {number}
 */
function compareText(left, right) {
  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
}

/**
 * 扫描本 CFG 覆盖的 AST，识别数据流无法建模的动态构造（不进入嵌套函数）。
 *
 * @param {import("./cfg.js").FunctionCFG} cfg
 * @returns {string[]}
 */
export function detectDynamicConstructs(cfg) {
  const found = new Set();

  for (const node of cfg.nodes) {
    if (node.node) {
      scanDynamic(node.node, found);
    }
  }

  return [...found].sort(compareText);
}

/**
 * @param {object} root
 * @param {Set<string>} found
 */
function scanDynamic(root, found) {
  const stack = [root];

  while (stack.length > 0) {
    const node = stack.pop();

    if (!node || typeof node.type !== "string") {
      continue;
    }

    if (FUNCTION_TYPES.has(node.type) || CLASS_TYPES.has(node.type)) {
      continue;
    }

    if (node.type === "WithStatement") {
      found.add("with");
    }

    if (
      node.type === "CallExpression" &&
      isIdentifierNamed(node.callee, "eval")
    ) {
      found.add("eval");
    }

    if (
      (node.type === "CallExpression" || node.type === "NewExpression") &&
      isIdentifierNamed(node.callee, "Function")
    ) {
      found.add("function-constructor");
    }

    if (
      node.type === "OptionalCallExpression" &&
      isIdentifierNamed(node.callee, "eval")
    ) {
      found.add("eval");
    }

    for (const key of t.VISITOR_KEYS[node.type] ?? []) {
      const value = node[key];

      if (Array.isArray(value)) {
        for (const child of value) {
          if (child && typeof child.type === "string") {
            stack.push(child);
          }
        }
      } else if (value && typeof value.type === "string") {
        stack.push(value);
      }
    }
  }
}

/**
 * @param {object | null | undefined} node
 * @param {string} name
 * @returns {boolean}
 */
function isIdentifierNamed(node, name) {
  return node?.type === "Identifier" && node.name === name;
}

/**
 * 汇总数据流的精度限制。未知永远不等于安全，限制会阻止 `complete: true`。
 *
 * @param {{
 *   cfg: import("./cfg.js").FunctionCFG,
 *   references: object,
 *   definitions: DefinitionSite[],
 *   dynamic: string[],
 * }} context
 * @returns {string[]}
 */
export function collectLimitations({ cfg, references, definitions, dynamic }) {
  const limitations = [];

  if (dynamic.includes("eval")) {
    limitations.push("直接 eval 可创建或改写静态分析看不到的绑定");
  }

  if (dynamic.includes("with")) {
    limitations.push("with 使词法作用域解析无法静态确定");
  }

  if (dynamic.includes("function-constructor")) {
    limitations.push("Function 构造器可在运行时生成访问自由变量的代码");
  }

  const hasExceptionEdges = cfg.nodes.some(
    (node) =>
      node.kind === "try" || node.kind === "catch" || node.kind === "finally"
  );

  if (hasExceptionEdges) {
    limitations.push(
      "try/catch/finally 的异常发生点不精确，catch 入口保守视为可达"
    );
  }

  const reads = references.reads ?? [];
  const writes = references.writes ?? [];

  if (reads.some((read) => read.field) || writes.some((write) => write.field)) {
    limitations.push("字段读写按根绑定建模，字段级别名与精度未展开");
  }

  if (
    [...reads, ...writes].some((record) => record.accessPath?.includes("[*]"))
  ) {
    limitations.push("动态成员访问以 [*] 建模，无法区分具体属性");
  }

  if ((references.externalWrites?.length ?? 0) > 0) {
    limitations.push("未绑定（全局）写入可能被未知外部代码改写");
  }

  if (definitions.some((definition) => definition.kind === "var-hoist")) {
    limitations.push("var 提升按入口单一定义建模，同一绑定的多次声明不区分");
  }

  if (definitions.some((definition) => definition.kind === "function-hoist")) {
    limitations.push("函数声明提升按入口单一定义建模，重复声明不区分");
  }

  return limitations;
}
