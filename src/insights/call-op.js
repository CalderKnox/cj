import * as t from "@babel/types";

import { resolveCall } from "./call-resolve.js";
import { calleeIdentityOf } from "./call-shape.js";
import { EFFECT_CATEGORIES } from "./eff.js";
import { accessPathOf } from "./op-symbol.js";

/**
 * 调用内在效果：只回答“调用本身产生什么效果”，不含 callee / 参数的遍历效果。
 *
 * `read` 由调用方遍历 callee 得到；tagged template / import 不走本函数。
 */
export const ENV_CALLEES = Object.freeze(
  new Set([
    "setTimeout",
    "setInterval",
    "setImmediate",
    "clearTimeout",
    "clearInterval",
    "queueMicrotask",
    "fetch",
    "XMLHttpRequest",
    "WebSocket",
    "Worker",
    "requestAnimationFrame",
    "alert",
    "confirm",
    "prompt",
    "print",
    "require",
  ])
);

export const ENV_MEMBERS = Object.freeze(
  new Map([
    ["console", null],
    ["performance", null],
    ["crypto", null],
    ["process", null],
    ["Math", new Set(["random"])],
    ["Date", new Set(["now"])],
  ])
);

/**
 * @param {object} node CallExpression | NewExpression | OptionalCallExpression
 * @returns {string[]}
 */
export function intrinsicCallEffects(node) {
  return intrinsicEffectsFor(node?.callee);
}

/** tagged template 的内在效果：tag 是被调函数，语法位置不同、效果语义相同。 */
export function taggedTemplateEffects(node) {
  return intrinsicEffectsFor(node?.tag);
}

function intrinsicEffectsFor(callee) {
  const found = new Set(["call"]);

  if (isMetaCallee(callee)) {
    found.add("meta");
  }

  if (isEnvCallee(callee)) {
    found.add("env");
  }

  return EFFECT_CATEGORIES.filter((category) => found.has(category));
}

function isMetaCallee(callee) {
  if (t.isIdentifier(callee, { name: "eval" })) {
    return true;
  }

  if (t.isIdentifier(callee, { name: "Function" })) {
    return true;
  }

  return (
    t.isMemberExpression(callee) &&
    t.isIdentifier(callee.object, { name: "Function" }) &&
    !callee.computed &&
    t.isIdentifier(callee.property) &&
    (callee.property.name === "prototype" ||
      callee.property.name === "constructor")
  );
}

function isEnvCallee(callee) {
  if (t.isIdentifier(callee)) {
    return ENV_CALLEES.has(callee.name);
  }

  if (!t.isMemberExpression(callee) && !t.isOptionalMemberExpression(callee)) {
    return false;
  }

  if (callee.computed || !t.isIdentifier(callee.object)) {
    return false;
  }

  const members = ENV_MEMBERS.get(callee.object.name);

  if (members === undefined) {
    return false;
  }

  if (!t.isIdentifier(callee.property)) {
    return false;
  }

  return members === null || members.has(callee.property.name);
}

/** MLIR 形状的 js dialect：两个生产 op；registry 仍延后到需要按名查询时。 */
const JS_CALL = "js.call";
const JS_TAGGED_TEMPLATE = "js.tagged_template";

const CALL_LIKE = new Set([
  "jsir.call_expression",
  "jsir.optional_call_expression",
  "jsir.new_expression",
  "jsir.tagged_template_expression",
]);

/**
 * 建立 AST 节点到 v2 call-like op 的索引。
 *
 * @param {object | null} module
 * @returns {WeakMap<object, object>}
 */
function buildV2Index(module) {
  const index = new WeakMap();

  for (const op of module?.ops ?? []) {
    if (CALL_LIKE.has(op.name) && op.origin) {
      index.set(op.origin, op);
    }
  }

  return index;
}

/** 构造程序级 `js.call` op 流；只投影已有事实，顺序为 (cfgId, nodeId, 发现顺序)。 */
export function buildCallOps(programCFG, options = {}) {
  if (!programCFG?.program || !Array.isArray(programCFG.functions)) {
    throw new TypeError("buildCallOps() expects a buildProgramCFG() result");
  }

  const cfgs = options.cfgs ?? programCFG.functions;
  const { table, referencesById, context = null, module = null } = options;

  if (!table || !referencesById) {
    throw new TypeError("buildCallOps() requires table and referencesById");
  }

  const v2ByNode = buildV2Index(module);

  const raw = [];
  let sequence = 0;

  for (const cfg of cfgs) {
    const references = referencesById.get(cfg.id);
    const calls = references?.calls ?? [];
    const taggedTemplates = references?.taggedTemplates ?? [];

    for (let sourceOrder = 0; sourceOrder < calls.length; sourceOrder++) {
      const call = calls[sourceOrder];
      raw.push({
        cfg,
        kind: "call",
        call,
        nodeId: call.nodeId,
        sourceOrder,
        sequence: sequence++,
      });
    }

    for (
      let sourceOrder = 0;
      sourceOrder < taggedTemplates.length;
      sourceOrder++
    ) {
      const tagged = taggedTemplates[sourceOrder];
      raw.push({
        cfg,
        kind: "tagged",
        tagged,
        nodeId: tagged.nodeId,
        sourceOrder,
        sequence: sequence++,
      });
    }
  }

  raw.sort(
    (left, right) =>
      left.cfg.id - right.cfg.id ||
      left.nodeId - right.nodeId ||
      left.sequence - right.sequence
  );

  const maxOps = Number.isInteger(options.maxOps)
    ? Math.max(0, options.maxOps)
    : raw.length;
  const selected = raw.slice(0, maxOps);

  const byId = new Map();
  const byNodeId = new Map();
  const byNode = new WeakMap();

  const ops = selected.map((entry, id) => {
    const op =
      entry.kind === "call"
        ? buildCallOp(entry, id, table, context, v2ByNode)
        : buildTaggedTemplateOp(entry, id, table, v2ByNode);
    const { node } = op;

    byId.set(op.id, op);

    if (node) {
      byNode.set(node, op);
    }

    const bucket = byNodeId.get(op.nodeId);

    if (bucket) {
      bucket.push(op);
    } else {
      byNodeId.set(op.nodeId, [op]);
    }

    return op;
  });

  return {
    ops,
    total: raw.length,
    truncated: raw.length > ops.length,
    byId,
    byNodeId,
    byNode,
  };
}

function buildCallOp({ cfg, call, sourceOrder }, id, table, context, v2ByNode) {
  const node = call.path?.node ?? null;
  const identity = calleeIdentityOf(node, call.path ?? null, table);
  const outcome = context
    ? resolveCall(identity, call.path ?? null, context)
    : { resolution: "none", resolved: [], reason: null };
  return freezeOp({
    opName: JS_CALL,
    id,
    v2OpId: v2ByNode.get(node)?.id ?? null,
    dialect: "js",
    cfgId: cfg.id,
    nodeId: call.nodeId,
    caller: context?.functionIdByCfgId?.get(cfg.id) ?? null,
    sourceOrder,
    span: call.loc ?? null,
    attributes: identity,
    effects: intrinsicCallEffects(node),
    resolution: outcome.resolution,
    targets: outcome.resolved,
    reason: outcome.reason,
    inputs: {
      callee: identity.accessPath,
      receiver: identity.receiverPath,
      key: identity.property,
      args: identity.argumentPaths,
    },
    ...identity,
    node,
    path: call.path ?? null,
    loc: call.loc ?? null,
    site: call,
  });
}

function buildTaggedTemplateOp(
  { cfg, tagged, sourceOrder },
  id,
  table,
  v2ByNode
) {
  const node = tagged.path?.node ?? null;
  const argumentPaths = (tagged.expressions ?? []).map((path) =>
    accessPathOf(path, table)
  );
  return freezeOp({
    opName: JS_TAGGED_TEMPLATE,
    id,
    v2OpId: v2ByNode.get(node)?.id ?? null,
    dialect: "js",
    cfgId: cfg.id,
    nodeId: tagged.nodeId,
    sourceOrder,
    span: tagged.loc ?? null,
    attributes: {
      tagAccessPath: tagged.tagAccessPath,
      tagName: tagged.tagName,
    },
    effects: taggedTemplateEffects(node),
    resolution: "unresolved",
    targets: [],
    reason: "unsupported-callee",
    inputs: {
      callee: tagged.tagAccessPath,
      receiver: null,
      key: null,
      args: argumentPaths,
    },
    form: "tagged-template",
    calleeKind: "tagged",
    name: tagged.tagName,
    patternName: tagged.tagName,
    accessPath: tagged.tagAccessPath,
    targetName: tagged.tagName,
    argumentPaths,
    argumentKinds: argumentPaths.map(() => "value"),
    node,
    path: tagged.path ?? null,
    loc: tagged.loc ?? null,
    site: tagged,
  });
}

/** callgraph 消费者需要的字段；保持与 references 调用记录逐字段一致。 */
export function callGraphFieldsOf(op) {
  return {
    nodeId: op.nodeId,
    name: op.name ?? null,
    accessPath: op.accessPath ?? null,
    argumentAccessPaths: op.argumentPaths,
    node: op.node,
    path: op.path,
    loc: op.loc ?? null,
  };
}

/** abstract 层对“未解析调用”的既有语义；不与 callgraph resolution 合并。 */
export function abstractUnresolvedOf(op) {
  return !op.bindingKey || op.bindingKey.startsWith("global:");
}

function freezeOp(op) {
  Object.freeze(op.effects);
  Object.freeze(op.targets);
  Object.freeze(op.argumentPaths);
  Object.freeze(op.argumentKinds);
  Object.freeze(op.inputs);
  Object.freeze(op.attributes);

  return Object.freeze(op);
}
