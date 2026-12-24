import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import { resolveCall } from "./call-resolve.js";
import type { ResolutionContext } from "./call-resolve.js";
import { calleeIdentityOf, isCallNode } from "./call-shape.js";
import type { CallNode } from "./call-shape.js";
import type { FunctionCFG } from "./cfg.js";
import { EFFECT_CATEGORIES } from "./eff.js";
import type { IRAttributes } from "./ir-core.js";
import { accessPathOf } from "./op-symbol.js";
import type { BindingTable } from "./op-symbol.js";
import type { ReferenceCall } from "./references.js";

/** tagged template 引用记录投影。 */
export interface TaggedTemplateReference {
  readonly nodeId: number;
  readonly tag: NodePath<t.Node>;
  readonly tagAccessPath: string | null;
  readonly tagName: string | null;
  readonly expressions: readonly NodePath<t.Node>[];
  readonly node: t.Node;
  readonly path: NodePath<t.Node>;
  readonly loc: t.SourceLocation | null;
}

interface CallOpReferences {
  readonly calls?: readonly ReferenceCall[];
  readonly taggedTemplates?: readonly object[];
}

interface ProgramCFGView {
  readonly program: FunctionCFG;
  readonly functions: readonly FunctionCFG[];
}

interface V2Op {
  readonly id: number;
  readonly name: string;
  readonly origin?: unknown;
}

interface V2Module {
  readonly ops?: readonly V2Op[];
}

interface CallOpOptions {
  readonly cfgs?: readonly FunctionCFG[];
  readonly table?: object;
  readonly referencesById?: ReadonlyMap<number, CallOpReferences>;
  readonly context?: ResolutionContext | null;
  readonly module?: V2Module | null;
  readonly maxOps?: number;
}

interface RawCallEntry {
  readonly cfg: FunctionCFG;
  readonly kind: "call";
  readonly call: ReferenceCall;
  readonly nodeId: number;
  readonly sourceOrder: number;
  readonly sequence: number;
}

interface RawTaggedEntry {
  readonly cfg: FunctionCFG;
  readonly kind: "tagged";
  readonly tagged: TaggedTemplateReference;
  readonly nodeId: number;
  readonly sourceOrder: number;
  readonly sequence: number;
}

type RawCallEntryUnion = RawCallEntry | RawTaggedEntry;

/** callgraph / IR 消费的调用 op 公共字段。 */
export interface CallOpView {
  readonly id: number;
  readonly nodeId: number;
  readonly name: string | null;
  readonly bindingKey: string | null;
  readonly accessPath: string | null;
  readonly argumentPaths: readonly (string | null)[];
  readonly node: t.Node | null;
  readonly path: NodePath | null;
  readonly loc: t.SourceLocation | null;
}

/** 稳定的 `js.call` / `js.tagged_template` op 形状。 */
export interface CallOp extends CallOpView {
  readonly opName: string;
  readonly v2OpId: number | null;
  readonly dialect: "js";
  readonly cfgId: number;
  readonly caller: string | null;
  readonly sourceOrder: number;
  readonly span: object | null;
  readonly attributes: IRAttributes;
  readonly effects: readonly string[];
  readonly resolution: string;
  readonly targets: readonly string[];
  readonly reason: string | null;
  readonly reasonCode: string | null;
  readonly inputs: {
    readonly callee: string | null;
    readonly receiver: string | null;
    readonly key: string | null;
    readonly args: readonly (string | null)[];
  };
  readonly form: string;
  readonly receiverPath?: string | null;
  readonly computed?: boolean;
  readonly optional?: boolean;
  readonly calleeKind: string;
  readonly patternName: string | null;
  readonly targetName: string | null;
  readonly argumentKinds: readonly string[];
  readonly site: ReferenceCall | TaggedTemplateReference;
}

/** 程序级调用 op 流与索引。 */
export interface CallOpSet {
  readonly ops: CallOp[];
  readonly total: number;
  readonly truncated: boolean;
  readonly byId: Map<number, CallOp>;
  readonly byNodeId: Map<number, CallOp[]>;
  readonly byNode: WeakMap<t.Node, CallOp>;
}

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

export const ENV_MEMBERS: ReadonlyMap<string, ReadonlySet<string> | null> =
  Object.freeze(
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
 * @param {object} node - CallExpression | NewExpression | OptionalCallExpression
 * @returns {string[]}
 */
export function intrinsicCallEffects(node: CallNode | null | undefined) {
  return intrinsicEffectsFor(node?.callee);
}

/** tagged template 的内在效果：tag 是被调函数，语法位置不同、效果语义相同。 */
export function taggedTemplateEffects(
  node: t.TaggedTemplateExpression | null | undefined
) {
  return intrinsicEffectsFor(node?.tag);
}

function intrinsicEffectsFor(callee: t.Node | null | undefined) {
  const found = new Set(["call"]);

  if (isMetaCallee(callee)) {
    found.add("meta");
  }

  if (isEnvCallee(callee)) {
    found.add("env");
  }

  return EFFECT_CATEGORIES.filter((category) => found.has(category));
}

function isMetaCallee(callee: t.Node | null | undefined) {
  if (
    t.isIdentifier(callee, { name: "eval" }) ||
    t.isIdentifier(callee, { name: "Function" })
  ) {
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

function isEnvCallee(callee: t.Node | null | undefined) {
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

  if (members === undefined || !t.isIdentifier(callee.property)) {
    return false;
  }

  return members === null || members.has(callee.property.name);
}

/** MLIR 形状的 js dialect：两个生产 op；registry 仍延后到需要按名查询时。 */
const JS_CALL = "js.call";
const JS_TAGGED_TEMPLATE = "js.tagged_template";

const CALL_LIKE = new Set<string>([
  "jsir.call_expression",
  "jsir.optional_call_expression",
  "jsir.new_expression",
  "jsir.tagged_template_expression",
]);

/** 建立 AST 节点到 v2 call-like op 的索引。 */
function buildV2Index(module: V2Module | null | undefined) {
  const index = new WeakMap<t.Node, V2Op>();

  for (const op of module?.ops ?? []) {
    if (CALL_LIKE.has(op.name) && t.isNode(op.origin)) {
      index.set(op.origin, op);
    }
  }

  return index;
}

/** 构造程序级 `js.call` op 流；只投影已有事实，顺序为 (cfgId, nodeId, 发现顺序)。 */
export function buildCallOps(
  programCFG: ProgramCFGView,
  options: CallOpOptions = {}
) {
  if (!programCFG?.program || !Array.isArray(programCFG.functions)) {
    throw new TypeError("buildCallOps() expects a buildProgramCFG() result");
  }

  const cfgs = options.cfgs ?? programCFG.functions;
  const { table, referencesById, context = null, module = null } = options;

  if (!table || !referencesById) {
    throw new TypeError("buildCallOps() requires table and referencesById");
  }

  if (!Array.isArray(cfgs)) {
    throw new TypeError("buildCallOps() cfgs must be an array of CFGs");
  }

  // SAFETY: buildCallOps() is invoked with the BindingTable produced by the references layer.
  const bindingTable = table as BindingTable;

  const v2ByNode = buildV2Index(module);

  const raw: RawCallEntryUnion[] = [];
  let sequence = 0;

  for (const cfg of cfgs) {
    const references = referencesById.get(cfg.id);

    if (!references) {
      throw new TypeError(
        `buildCallOps() missing references for cfg ${cfg.id}`
      );
    }

    const calls = references.calls ?? [];
    // SAFETY: extractReferences() stores tagged template records in this documented shape.
    const taggedTemplates = (references?.taggedTemplates ??
      []) as readonly TaggedTemplateReference[];

    for (let sourceOrder = 0; sourceOrder < calls.length; sourceOrder++) {
      const call = calls[sourceOrder];

      if (!call) {
        continue;
      }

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

      if (!tagged) {
        continue;
      }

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

  const maxOps =
    options.maxOps !== undefined && Number.isInteger(options.maxOps)
      ? Math.max(0, options.maxOps)
      : raw.length;
  const selected = raw.slice(0, maxOps);

  const byId = new Map<number, CallOp>();
  const byNodeId = new Map<number, CallOp[]>();
  const byNode = new WeakMap<t.Node, CallOp>();

  const ops = selected.map((entry, id) => {
    const op =
      entry.kind === "call"
        ? buildCallOp(entry, id, bindingTable, context, v2ByNode)
        : buildTaggedTemplateOp(entry, id, bindingTable, context, v2ByNode);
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

function buildCallOp(
  { cfg, call, sourceOrder }: RawCallEntry,
  id: number,
  table: BindingTable,
  context: ResolutionContext | null,
  v2ByNode: WeakMap<t.Node, V2Op>
) {
  const node = call.path?.node ?? null;

  if (!node || !isCallNode(node)) {
    throw new TypeError("call reference does not point to a call node");
  }

  // SAFETY: isCallNode() above establishes the matching NodePath node shape.
  const callPath = call.path as NodePath<CallNode> | null;
  const identity = calleeIdentityOf(node, callPath, table);
  const attributes: IRAttributes = { ...identity };
  const outcome = context
    ? resolveCall(identity, callPath, context)
    : { resolution: "none", resolved: [], reason: null, reasonCode: null };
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
    attributes,
    effects: intrinsicCallEffects(node),
    resolution: outcome.resolution,
    targets: outcome.resolved,
    reason: outcome.reason,
    reasonCode: outcome.reasonCode,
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
  { cfg, tagged, sourceOrder }: RawTaggedEntry,
  id: number,
  table: BindingTable,
  context: ResolutionContext | null,
  v2ByNode: WeakMap<t.Node, V2Op>
) {
  const node = tagged.path.node;

  if (!t.isTaggedTemplateExpression(node)) {
    throw new TypeError("tagged reference does not point to a tagged template");
  }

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
    caller: context?.functionIdByCfgId?.get(cfg.id) ?? null,
    sourceOrder,
    span: tagged.loc ?? null,
    attributes: {
      tagAccessPath: tagged.tagAccessPath,
      tagName: tagged.tagName,
    } satisfies IRAttributes,
    effects: taggedTemplateEffects(node),
    resolution: "unresolved",
    targets: [],
    reason: "unsupported-callee",
    reasonCode: "call/unsupported",
    inputs: {
      callee: tagged.tagAccessPath,
      receiver: null,
      key: null,
      args: argumentPaths,
    },
    form: "tagged-template",
    calleeKind: "tagged",
    bindingKey: null,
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
export function callGraphFieldsOf(op: CallOpView) {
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
export function abstractUnresolvedOf(op: Pick<CallOpView, "bindingKey">) {
  return !op.bindingKey || op.bindingKey.startsWith("global:");
}

function freezeOp<T extends CallOp>(op: T) {
  Object.freeze(op.effects);
  Object.freeze(op.targets);
  Object.freeze(op.argumentPaths);
  Object.freeze(op.argumentKinds);
  Object.freeze(op.inputs);
  Object.freeze(op.attributes);

  // SAFETY: CallOp is the caller-provided structural contract for freezeOp().
  return Object.freeze(op) as CallOp;
}
