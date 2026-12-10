import type { IROp, IRRegion, ModuleIR } from "./ir-core.js";

/** op 级 CFG 边类别。 */
export type OpCFGEdgeKind = "next" | "true" | "false" | "back" | "case";

/** 单条 op 级 CFG 边。 */
export interface OpCFGEdge {
  readonly from: string;
  readonly to: string;
  readonly kind: OpCFGEdgeKind;
}

/** op 级控制流图。 */
export interface OpCFG {
  readonly edges: OpCFGEdge[];
  readonly entry: string;
  readonly exit: string;
  readonly opByPoint: Map<string, IROp>;
  readonly succ: Map<string, OpCFGEdge[]>;
}

type AddEdge = (
  from: number | null | undefined,
  to: number | null | undefined,
  kind: OpCFGEdgeKind
) => void;

type ControlHandler = (op: IROp, next: number | null, add: AddEdge) => void;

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
} satisfies Readonly<Record<string, readonly string[]>>;

/**
 * 构建 op 级 CFG。
 *
 */
export function buildOpCFG(module: ModuleIR) {
  const edges: OpCFGEdge[] = [];
  const opByPoint = new Map<string, IROp>();
  const nextOf = new Map<number, number | null>();

  for (const block of module.blocks) {
    const ops = block.ops;

    for (let index = 0; index < ops.length; index++) {
      const op = ops[index];

      if (op) {
        opByPoint.set(pointOf(op), op);
        nextOf.set(op.id, ops[index + 1]?.id ?? null);
      }
    }
  }

  const add: AddEdge = (from, to, kind) => {
    if (from == null || to == null) {
      return;
    }

    edges.push({ from: pointOf({ id: from }), to: pointOf({ id: to }), kind });
  };

  for (const block of module.blocks) {
    const ops = block.ops;

    for (let index = 0; index + 1 < ops.length; index++) {
      const op = ops[index];

      if (!op) {
        continue;
      }

      if (CONTROL.has(op.name) || STOP.has(op.name)) {
        continue;
      }

      const next = ops[index + 1];

      if (next) {
        add(op.id, runtimeEntryId(next), "next");
      }
    }
  }

  for (const op of module.ops) {
    if (CONTROL.has(op.name)) {
      addControlEdges(op, nextOf.get(op.id) ?? null, add);
    } else {
      addRuntimeRegionEdges(op, add);
    }
  }

  const succ = new Map<string, OpCFGEdge[]>();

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
 */
function addRuntimeRegionEdges(op: IROp, add: AddEdge) {
  const fields = runtimeFields(op.name);

  for (let index = 0; index < fields.length; index++) {
    const field = fields[index];

    if (!field) {
      continue;
    }

    const exit = regionExit(op.regions[field]);
    const nextField = fields[index + 1];
    const next = nextField ? regionEntry(op.regions[nextField]) : null;

    add(exit, next ?? op.id, "next");
  }
}

/**
 * 执行一个 op 时，实际入口是其定义时 Region 的入口。
 *
 */
const runtimeEntryId: (op: IROp) => number = (op) => {
  for (const field of runtimeFields(op.name)) {
    const entry = regionEntry(op.regions[field]);

    if (entry != null) {
      return entry;
    }
  }

  return op.id;
};

/**
 * 执行一个 op 时，实际出口是其最后一个定义时 Region 的出口。
 *
 */
const runtimeExitId: (op: IROp) => number = (op) => {
  const fields = runtimeFields(op.name);

  for (let index = fields.length - 1; index >= 0; index--) {
    const field = fields[index];

    if (!field) {
      continue;
    }

    const exit = regionExit(op.regions[field]);

    if (exit != null) {
      return exit;
    }
  }

  return op.id;
};

/**
 * Region 的执行入口；穿透 BlockStatement 等定义时 Region。
 *
 */
export const regionEntry: (region: IRRegion | undefined) => number | null = (
  region
) => {
  const first = region?.block?.ops[0];

  return first ? runtimeEntryId(first) : null;
};

/**
 * Region 的执行出口。
 *
 */
export const regionExit: (region: IRRegion | undefined) => number | null = (
  region
) => {
  const ops = region?.block?.ops ?? [];
  const last = ops.at(-1);

  return last ? runtimeExitId(last) : null;
};

/**
 * 添加控制 op 的分支边。
 *
 */
function addControlEdges(op: IROp, nextId: number | null, add: AddEdge) {
  const handler = handlerFor(op.name);

  if (handler) {
    handler(op, nextId, add);
  }
}

function runtimeFields(name: string) {
  // SAFETY: RUNTIME_REGIONS is a string-keyed table of field-name arrays.
  return (
    (Reflect.get(RUNTIME_REGIONS, name) as readonly string[] | undefined) ?? []
  );
}

function handlerFor(name: string) {
  // SAFETY: HANDLERS is a string-keyed table of uniformly typed control handlers.
  return Reflect.get(HANDLERS, name) as ControlHandler | undefined;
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
} satisfies Readonly<Record<string, ControlHandler>>;

/**
 * for-in / for-of：左侧声明或引用后进入循环体，体尾回边。
 *
 */
function forEachHandler(op: IROp, next: number | null, add: AddEdge) {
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
 */
function rootEntry(module: ModuleIR, add: AddEdge) {
  const root = module.root;

  if (!root) {
    return "exit";
  }

  const directives = root.regions.directives;
  const body = root.regions.body;
  const bodyFirst = body?.block?.ops[0];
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
 */
export function pointOf(op: Pick<IROp, "id">) {
  return `n${op.id}`;
}
