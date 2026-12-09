/**
 * 从 CJIR v2 的 Region 结构派生 op 级控制流图。
 *
 * 程序点是 op 的入口（`n<id>`）；终止点是合成点 `exit`。
 * 边种类：next / true / false / back / case。
 *
 * @module insights/ir-cfg
 */

const CONTROL = new Set([
  "jsir.if_statement",
  "jsir.while_statement",
  "jsir.do_while_statement",
  "jsir.for_statement",
  "jsir.for_in_statement",
  "jsir.for_of_statement",
  "jsir.switch_statement",
  "jsir.try_statement",
  "jsir.logical_expression",
  "jsir.conditional_expression",
]);

const STOP = new Set([
  "jsir.return_statement",
  "jsir.throw_statement",
  "jsir.break_statement",
  "jsir.continue_statement",
]);

// 定义时求值的 Region：声明符、对象属性、解构默认值。
const RUNTIME_REGIONS = {
  "jsir.block_statement": ["directives", "body"],
  "jsir.static_block": ["body"],
  "jsir.switch_case": ["test", "consequent"],
  "jsir.variable_declaration": ["declarations"],
  "jsir.object_expression": ["properties"],
  "jsir.object_pattern_ref": ["properties"],
};

/**
 * 构建 op 级 CFG。
 *
 * @param {object} module
 * @returns {{ edges: object[], entry: string, exit: string,
 *   opByPoint: Map<string, object>, succ: Map<string, object[]> }}
 */
export function buildOpCFG(module) {
  const edges = [];
  const opByPoint = new Map();
  const nextOf = new Map();

  for (const block of module.blocks) {
    const ops = block.ops;

    for (let index = 0; index < ops.length; index++) {
      opByPoint.set(pointOf(ops[index]), ops[index]);
      nextOf.set(ops[index].id, ops[index + 1]?.id ?? null);
    }
  }

  const add = (from, to, kind) => {
    if (from == null || to == null) {
      return;
    }

    edges.push({ from: pointOf({ id: from }), to: pointOf({ id: to }), kind });
  };

  for (const block of module.blocks) {
    const ops = block.ops;

    for (let index = 0; index + 1 < ops.length; index++) {
      const op = ops[index];

      if (CONTROL.has(op.name) || STOP.has(op.name)) {
        continue;
      }

      add(op.id, runtimeEntryId(ops[index + 1]), "next");
    }
  }

  for (const op of module.ops) {
    if (CONTROL.has(op.name)) {
      addControlEdges(op, nextOf.get(op.id), add);
    } else {
      addRuntimeRegionEdges(op, add);
    }
  }

  const succ = new Map();

  for (const edge of edges) {
    const list = succ.get(edge.from) ?? [];

    list.push(edge);
    succ.set(edge.from, list);
  }

  const entry = rootEntry(module, add);

  return {
    edges,
    entry,
    exit: "exit",
    opByPoint,
    succ,
  };
}

/**
 * 添加定义时求值 Region 的边：Region 出口回到拥有它的 op。
 *
 * @param {object} op
 * @param {(from: number, to: number | null, kind: string) => void} add
 */
function addRuntimeRegionEdges(op, add) {
  const fields = RUNTIME_REGIONS[op.name] ?? [];

  for (let index = 0; index < fields.length; index++) {
    const field = fields[index];
    const exit = regionExit(op.regions[field]);
    const next = fields[index + 1]
      ? regionEntry(op.regions[fields[index + 1]])
      : null;

    add(exit, next ?? op.id, "next");
  }
}

/**
 * 执行一个 op 时，实际入口是其定义时 Region 的入口。
 *
 * @param {object} op
 * @returns {number}
 */
function runtimeEntryId(op) {
  for (const field of RUNTIME_REGIONS[op.name] ?? []) {
    const entry = regionEntry(op.regions[field]);

    if (entry != null) {
      return entry;
    }
  }

  return op.id;
}

/**
 * 执行一个 op 时，实际出口是其最后一个定义时 Region 的出口。
 *
 * @param {object} op
 * @returns {number}
 */
function runtimeExitId(op) {
  const fields = RUNTIME_REGIONS[op.name] ?? [];

  for (let index = fields.length - 1; index >= 0; index--) {
    const exit = regionExit(op.regions[fields[index]]);

    if (exit != null) {
      return exit;
    }
  }

  return op.id;
}

/**
 * Region 的执行入口；穿透 BlockStatement 等定义时 Region。
 *
 * @param {object | undefined} region
 * @returns {number | null}
 */
export function regionEntry(region) {
  const first = region?.block.ops[0];

  return first ? runtimeEntryId(first) : null;
}

/**
 * Region 的执行出口。
 *
 * @param {object | undefined} region
 * @returns {number | null}
 */
export function regionExit(region) {
  const ops = region?.block.ops ?? [];
  const last = ops.at(-1);

  return last ? runtimeExitId(last) : null;
}

/**
 * 添加控制 op 的分支边。
 *
 * @param {object} op
 * @param {number | null} nextId
 * @param {(from: number, to: number | null, kind: string) => void} add
 */
function addControlEdges(op, nextId, add) {
  const handler = HANDLERS[op.name];

  if (handler) {
    handler(op, nextId, add);
  }
}

const HANDLERS = {
  "jsir.if_statement": (op, next, add) => {
    const consequent = op.regions.consequent;
    const alternate = op.regions.alternate;

    add(op.id, regionEntry(consequent) ?? next, "true");
    add(op.id, regionEntry(alternate) ?? next, "false");
    add(regionExit(consequent), next, "next");

    if (alternate) {
      add(regionExit(alternate), next, "next");
    }
  },
  "jsir.while_statement": (op, next, add) => {
    const test = op.regions.test;
    const body = op.regions.body;

    add(op.id, regionEntry(test), "next");
    add(regionExit(test), regionEntry(body), "true");
    add(regionExit(test), next, "false");
    add(regionExit(body), regionEntry(test), "back");
  },
  "jsir.do_while_statement": (op, next, add) => {
    const body = op.regions.body;
    const test = op.regions.test;

    add(op.id, regionEntry(body), "next");
    add(regionExit(body), regionEntry(test), "next");
    add(regionExit(test), regionEntry(body), "true");
    add(regionExit(test), next, "false");
  },
  "jsir.for_statement": (op, next, add) => {
    const init = op.regions.init;
    const test = op.regions.test;
    const update = op.regions.update;
    const body = op.regions.body;
    const afterInit = regionExit(init) ?? op.id;

    add(
      op.id,
      init ? regionEntry(init) : test ? regionEntry(test) : regionEntry(body),
      "next"
    );
    add(afterInit, test ? regionEntry(test) : regionEntry(body), "next");

    if (test) {
      add(regionExit(test), regionEntry(body), "true");
      add(regionExit(test), next, "false");
    } else {
      add(regionExit(body), next, "next");
    }

    add(
      regionExit(body),
      update ? regionEntry(update) : test ? regionEntry(test) : op.id,
      "back"
    );

    if (update) {
      add(regionExit(update), test ? regionEntry(test) : op.id, "back");
    }
  },
  "jsir.for_in_statement": forEachHandler,
  "jsir.for_of_statement": forEachHandler,
  "jsir.switch_statement": (op, next, add) => {
    const cases = op.regions.cases;

    add(op.id, regionEntry(cases), "case");
    add(regionExit(cases), next, "next");
  },
  "jsir.try_statement": (op, next, add) => {
    const block = op.regions.block;
    const handler = op.regions.handler;
    const finalizer = op.regions.finalizer;

    add(op.id, regionEntry(block), "next");
    add(
      regionExit(block),
      handler
        ? regionEntry(handler)
        : finalizer
          ? regionEntry(finalizer)
          : next,
      "next"
    );
    add(regionExit(handler), finalizer ? regionEntry(finalizer) : next, "next");
    add(regionExit(finalizer), next, "next");
  },
  "jsir.logical_expression": (op, next, add) => {
    const right = op.regions.right;

    add(op.id, regionEntry(right), "next");
    add(regionExit(right), next, "next");
    add(op.id, next, "next");
  },
  "jsir.conditional_expression": (op, next, add) => {
    const consequent = op.regions.consequent;
    const alternate = op.regions.alternate;

    add(op.id, regionEntry(consequent), "true");
    add(op.id, regionEntry(alternate), "false");
    add(regionExit(consequent), next, "next");
    add(regionExit(alternate), next, "next");
  },
};

/**
 * for-in / for-of：左侧声明或引用后进入循环体，体尾回边。
 *
 * @param {object} op
 * @param {number | null} next
 * @param {(from: number, to: number | null, kind: string) => void} add
 */
function forEachHandler(op, next, add) {
  const left = op.regions.left;
  const body = op.regions.body;

  add(op.id, regionEntry(left) ?? regionEntry(body), "next");
  add(regionExit(left), regionEntry(body), "next");
  add(regionExit(body), op.id, "back");
  add(regionExit(body), next, "next");
}

/**
 * 根入口：先 directive Region，再 body Region。
 *
 * @param {object} module
 * @param {(from: number, to: number | null, kind: string) => void} add
 * @returns {string}
 */
function rootEntry(module, add) {
  const root = module.root;

  if (!root) {
    return "exit";
  }

  const directives = root.regions.directives;
  const body = root.regions.body;
  const bodyFirst = body?.block.ops[0];
  const first =
    (directives ? regionEntry(directives) : null) ??
    (bodyFirst ? runtimeEntryId(bodyFirst) : null);

  if (directives && body) {
    add(
      regionExit(directives),
      bodyFirst ? runtimeEntryId(bodyFirst) : null,
      "next"
    );
  }

  return first == null ? "exit" : pointOf({ id: first });
}

/**
 * 计算程序点名称。
 *
 * @param {{ id: number }} op
 * @returns {string}
 */
export function pointOf(op) {
  return `n${op.id}`;
}
