import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import { isClassNode, isFunctionNode } from "./op-ast.js";

/**
 * 函数级控制流图（CFG）。
 *
 * 只做“结构建模”，不做任何语义判定：
 * - 每个 `Program` / 函数体得到一张 CFG，嵌套函数各自独立成图，并通过
 *   `functionByNode` 与父图建立映射；
 * - 语句被拆成语句 / 测试 / 分支合并 / 循环 / catch / finally 节点；
 * - 边带语义种类（`next` / `true` / `false` / `back` / `break` / `continue`
 *   / `throw` / `return` / `case`），供数据流与符号执行选择后继。
 *
 * 建模是**保守过近似**：`catch` 被视为可从 try 入口到达（异常地点不精确），
 * 循环回边只连一条，`var` 的多次声明不在这里区分。分析模块必须把
 * “不精确”当作“未知”，不能当作“不可达”。
 */

/** CFG 节点类别的稳定集合。 */
export const CFG_NODE_KINDS = Object.freeze([
  "entry",
  "exit",
  "return",
  "declaration",
  "statement",
  "function-declaration",
  "throw",
  "break",
  "continue",
  "test",
  "merge",
  "update",
  "iteration",
  "case",
  "try",
  "catch",
  "finally",
] as const);

/** CFG 边类别。 */
export const CFG_EDGE_KINDS = Object.freeze([
  "next",
  "true",
  "false",
  "back",
  "break",
  "continue",
  "throw",
  "throw-out",
  "return",
  "case",
] as const);

/** CFG 节点类别。 */
export type CFGNodeKind = (typeof CFG_NODE_KINDS)[number];

/** CFG 边类别。 */
export type CFGEdgeKind = (typeof CFG_EDGE_KINDS)[number];

/** 单条语法级 CFG 节点。 */
export interface CFGNode {
  readonly id: number;
  readonly functionId: number;
  readonly kind: string;
  readonly node: t.Node | null;
  readonly path: NodePath<t.Node> | null;
  readonly loc: t.SourceLocation | null;
}

/** 单条 CFG 边。 */
export interface CFGEdge {
  readonly from: number;
  readonly to: number;
  readonly kind: string;
}

/** 函数 / Program 级控制流图。 */
export interface FunctionCFG {
  id: number;
  kind: "program" | "function";
  name: string | null;
  node: t.Node;
  path: NodePath<t.Node>;
  entry: number;
  exit: number;
  nodes: CFGNode[];
  edges: CFGEdge[];
  nodeById: Map<number, CFGNode>;
  successors: Map<number, CFGEdge[]>;
  predecessors: Map<number, CFGEdge[]>;
  reachable: Set<number>;
  unreachable: number[];
}

/** 一次 Program CFG 构建的完整结果。 */
export interface ProgramCFGResult {
  readonly program: FunctionCFG;
  readonly functions: FunctionCFG[];
  readonly functionByNode: WeakMap<t.Node, FunctionCFG>;
  readonly byId: Map<number, FunctionCFG>;
}

interface BabelPathLike {
  readonly node: t.Node | null;
}

interface EdgeInput {
  id: number;
  kind: CFGEdgeKind;
}

type EdgeFactory = (id: number, kind: CFGEdgeKind) => EdgeInput;

const edge: EdgeFactory = (id, kind) => ({ id, kind });

type BuildStatement = (
  node: t.Node | null,
  path: BabelPathLike | null,
  incoming: EdgeInput[],
  ctx: CFGBuildContext
) => EdgeInput[];

interface LabelTarget {
  breakTarget: number;
  continueTarget: number | null;
}

interface CFGBuildContext {
  readonly cfg: FunctionCFG;
  readonly exitId: number;
  readonly breakTargets: number[];
  readonly continueTargets: number[];
  readonly labels: Map<string, LabelTarget>;
  readonly handlers: number[];
  activeLabel: string | null;
}

/**
 * 为 `Program` 及其中所有嵌套函数建立 CFG。
 */
export function buildProgramCFG(
  programPath: NodePath<t.Program> | null | undefined
) {
  if (!programPath?.isProgram()) {
    throw new TypeError("buildProgramCFG() expects the Program NodePath");
  }

  const builder = new CFGBuilder();
  const result: ProgramCFGResult = builder.build(programPath);

  return result;
}

class CFGBuilder {
  nextNodeId = 0;
  nextFunctionId = 0;
  readonly functions: FunctionCFG[] = [];
  readonly byId = new Map<number, FunctionCFG>();
  readonly functionByNode = new WeakMap<t.Node, FunctionCFG>();

  build(programPath: BabelPathLike) {
    const program = this.buildFunction(programPath, "program");

    return {
      program,
      functions: this.functions,
      functionByNode: this.functionByNode,
      byId: this.byId,
    };
  }

  buildFunction(rawPath: BabelPathLike, kind: "program" | "function") {
    const path = asNodePath(rawPath);

    if (!path) {
      throw new TypeError("buildFunction() expects a Babel NodePath");
    }

    const existing =
      kind === "function" ? this.functionByNode.get(path.node) : undefined;

    if (existing) {
      return existing;
    }

    const id = this.nextFunctionId++;
    const { node } = path;
    const cfg: FunctionCFG = {
      id,
      kind,
      name: functionName(node),
      node,
      path,
      entry: -1,
      exit: -1,
      nodes: [],
      edges: [],
      nodeById: new Map(),
      successors: new Map(),
      predecessors: new Map(),
      reachable: new Set(),
      unreachable: [],
    };

    this.functions.push(cfg);
    this.byId.set(id, cfg);

    if (kind === "function") {
      this.functionByNode.set(node, cfg);
    }

    const entry = this.addNode(cfg, "entry", null, null);
    const exit = this.addNode(cfg, "exit", null, null);
    cfg.entry = entry.id;
    cfg.exit = exit.id;

    const ctx = createContext(cfg, exit.id);
    let outgoing: EdgeInput[];

    if (path.isProgram()) {
      // 参数默认值也可能包含函数；Program 没有参数，但统一走下面的函数路径。
      outgoing = this.buildStatements(
        path.node.body,
        path.get("body"),
        [edge(entry.id, "next")],
        ctx
      );
    } else {
      if (path.isFunction()) {
        // 参数默认值也可能包含函数（`function f(cb = () => 1)`），必须建立 CFG，
        // 否则该函数对符号执行 / 污点 / 调用图是不可见的。
        for (const parameter of path.get("params")) {
          this.registerNestedFunctions(parameter.node, parameter);
        }
      }

      // SAFETY: every function-like path has exactly one body path.
      outgoing = this.buildFunctionBody(
        path.get("body") as NodePath<t.Node>,
        entry.id,
        ctx
      );
    }

    this.connect(cfg, outgoing, exit.id, "next");
    finishCFG(cfg);

    return cfg;
  }

  buildFunctionBody(
    rawBodyPath: BabelPathLike | null | undefined,
    entryId: number,
    ctx: CFGBuildContext
  ) {
    const bodyPath = rawBodyPath ? asNodePath(rawBodyPath) : null;

    if (!bodyPath?.node) {
      return [];
    }

    if (t.isBlockStatement(bodyPath.node)) {
      // SAFETY: a BlockStatement body is always a heterogeneous statement
      // array; buildStatements consumes each path by its actual node.
      const paths = bodyPath.get("body") as NodePath<t.Node>[];

      return this.buildStatements(
        bodyPath.node.body,
        paths,
        [edge(entryId, "next")],
        ctx
      );
    }

    // 箭头函数隐式返回：`x => expr` 等价于 `return expr`。
    return this.buildExpressionReturn(bodyPath.node, bodyPath, entryId, ctx);
  }

  buildExpressionReturn(
    node: t.Node,
    rawPath: BabelPathLike,
    entryId: number,
    ctx: CFGBuildContext
  ) {
    const path = asNodePath(rawPath);

    if (!path) {
      return [];
    }

    const { cfg } = ctx;
    const entry = this.addNode(cfg, "return", node, path);
    this.connect(cfg, [edge(entryId, "next")], entry.id, "next");
    this.registerNestedFunctions(node, path);
    this.connect(cfg, [edge(entry.id, "return")], cfg.exit, "return");

    return [];
  }

  buildStatements(
    statements: readonly t.Node[],
    paths: readonly BabelPathLike[],
    incoming: EdgeInput[],
    ctx: CFGBuildContext
  ) {
    let current = incoming;

    for (let index = 0; index < statements.length; index++) {
      const statement = statements[index];
      const path = paths[index];

      if (!statement || !path) {
        continue;
      }

      current = this.buildStatement(statement, path, current, ctx);
    }

    return current;
  }

  readonly buildStatement: BuildStatement = (node, rawPath, incoming, ctx) => {
    if (!node) {
      return incoming;
    }

    const path = rawPath ? asNodePath(rawPath) : null;

    switch (node.type) {
      case "BlockStatement": {
        if (path?.isBlockStatement()) {
          return this.buildStatements(
            node.body,
            path.get("body"),
            incoming,
            ctx
          );
        }

        return this.buildSimpleStatement(node, path, incoming, ctx);
      }

      case "EmptyStatement": {
        return incoming;
      }

      case "IfStatement": {
        return path?.isIfStatement()
          ? this.buildIf(node, path, incoming, ctx)
          : this.buildSimpleStatement(node, path, incoming, ctx);
      }

      case "WhileStatement": {
        return path?.isWhileStatement()
          ? this.buildWhile(node, path, incoming, ctx)
          : this.buildSimpleStatement(node, path, incoming, ctx);
      }

      case "DoWhileStatement": {
        return path?.isDoWhileStatement()
          ? this.buildDoWhile(node, path, incoming, ctx)
          : this.buildSimpleStatement(node, path, incoming, ctx);
      }

      case "ForStatement": {
        return path?.isForStatement()
          ? this.buildFor(node, path, incoming, ctx)
          : this.buildSimpleStatement(node, path, incoming, ctx);
      }

      case "ForInStatement": {
        return path?.isForInStatement()
          ? this.buildForEach(node, path, incoming, ctx)
          : this.buildSimpleStatement(node, path, incoming, ctx);
      }

      case "ForOfStatement": {
        return path?.isForOfStatement()
          ? this.buildForEach(node, path, incoming, ctx)
          : this.buildSimpleStatement(node, path, incoming, ctx);
      }

      case "SwitchStatement": {
        return path?.isSwitchStatement()
          ? this.buildSwitch(node, path, incoming, ctx)
          : this.buildSimpleStatement(node, path, incoming, ctx);
      }

      case "TryStatement": {
        return path?.isTryStatement()
          ? this.buildTry(node, path, incoming, ctx)
          : this.buildSimpleStatement(node, path, incoming, ctx);
      }

      case "LabeledStatement": {
        return path?.isLabeledStatement()
          ? this.buildLabeled(node, path, incoming, ctx)
          : this.buildSimpleStatement(node, path, incoming, ctx);
      }

      case "ReturnStatement": {
        return path?.isReturnStatement()
          ? this.buildReturn(node, path, incoming, ctx)
          : this.buildSimpleStatement(node, path, incoming, ctx);
      }

      case "ThrowStatement": {
        return path?.isThrowStatement()
          ? this.buildThrow(node, path, incoming, ctx)
          : this.buildSimpleStatement(node, path, incoming, ctx);
      }

      case "BreakStatement": {
        return this.buildJump(node, incoming, ctx, "break");
      }

      case "ContinueStatement": {
        return this.buildJump(node, incoming, ctx, "continue");
      }

      case "FunctionDeclaration": {
        return path?.isFunctionDeclaration()
          ? this.buildFunctionDeclaration(node, path, incoming, ctx)
          : this.buildSimpleStatement(node, path, incoming, ctx);
      }

      case "VariableDeclaration": {
        if (!path?.isVariableDeclaration()) {
          return this.buildSimpleStatement(node, path, incoming, ctx);
        }

        const entry = this.addNode(ctx.cfg, "declaration", node, path);
        this.connect(ctx.cfg, incoming, entry.id, "next");
        this.registerNestedFunctions(node, path);

        return [edge(entry.id, "next")];
      }

      default: {
        return this.buildSimpleStatement(node, path, incoming, ctx);
      }
    }
  };

  buildSimpleStatement(
    node: t.Node,
    rawPath: BabelPathLike | null,
    incoming: EdgeInput[],
    ctx: CFGBuildContext
  ) {
    const path = rawPath ? asNodePath(rawPath) : null;
    const entry = this.addNode(ctx.cfg, "statement", node, path);
    this.connect(ctx.cfg, incoming, entry.id, "next");
    this.registerNestedFunctions(node, path);

    return [edge(entry.id, "next")];
  }

  buildFunctionDeclaration(
    node: t.FunctionDeclaration,
    path: NodePath<t.FunctionDeclaration>,
    incoming: EdgeInput[],
    ctx: CFGBuildContext
  ) {
    const entry = this.addNode(ctx.cfg, "function-declaration", node, path);
    this.connect(ctx.cfg, incoming, entry.id, "next");
    this.buildFunction(path, "function");

    return [edge(entry.id, "next")];
  }

  buildReturn(
    node: t.ReturnStatement,
    path: NodePath<t.ReturnStatement>,
    incoming: EdgeInput[],
    ctx: CFGBuildContext
  ) {
    const entry = this.addNode(ctx.cfg, "return", node, path);
    this.connect(ctx.cfg, incoming, entry.id, "next");
    this.registerNestedFunctions(node, path);
    this.connect(ctx.cfg, [edge(entry.id, "return")], ctx.cfg.exit, "return");

    return [];
  }

  buildThrow(
    node: t.ThrowStatement,
    path: NodePath<t.ThrowStatement>,
    incoming: EdgeInput[],
    ctx: CFGBuildContext
  ) {
    const entry = this.addNode(ctx.cfg, "throw", node, path);
    this.connect(ctx.cfg, incoming, entry.id, "next");
    this.registerNestedFunctions(node, path);
    const target = ctx.handlers.at(-1) ?? ctx.cfg.exit;
    const kind = ctx.handlers.length > 0 ? "throw" : "throw-out";
    this.connect(ctx.cfg, [{ id: entry.id, kind }], target, kind);

    return [];
  }

  /**
   * 统一的 `break` / `continue` 建模：两者只在目标栈与边种类上不同。
   */
  buildJump(
    node: t.BreakStatement | t.ContinueStatement,
    incoming: EdgeInput[],
    ctx: CFGBuildContext,
    kind: "break" | "continue"
  ) {
    const label = node.label?.name ?? null;
    const target =
      kind === "break"
        ? label == null
          ? ctx.breakTargets.at(-1)
          : ctx.labels.get(label)?.breakTarget
        : label == null
          ? ctx.continueTargets.at(-1)
          : ctx.labels.get(label)?.continueTarget;

    if (target == null) {
      return incoming;
    }

    const entry = this.addNode(ctx.cfg, kind, node, null);
    this.connect(ctx.cfg, incoming, entry.id, "next");
    this.connect(ctx.cfg, [{ id: entry.id, kind }], target, kind);

    return [];
  }

  buildIf(
    node: t.IfStatement,
    path: NodePath<t.IfStatement>,
    incoming: EdgeInput[],
    ctx: CFGBuildContext
  ) {
    const test = this.addNode(ctx.cfg, "test", node.test, path.get("test"));
    this.connect(ctx.cfg, incoming, test.id, "next");
    this.registerNestedFunctions(node.test, path.get("test"));
    const consequentOut = this.buildStatement(
      node.consequent,
      path.get("consequent"),
      [edge(test.id, "true")],
      ctx
    );
    const alternateOut: EdgeInput[] = node.alternate
      ? this.buildStatement(
          node.alternate,
          path.get("alternate"),
          [edge(test.id, "false")],
          ctx
        )
      : [edge(test.id, "false")];
    const merge = this.addNode(ctx.cfg, "merge", null, null);
    this.connect(ctx.cfg, consequentOut, merge.id, "next");
    this.connect(ctx.cfg, alternateOut, merge.id, "next");

    return [edge(merge.id, "next")];
  }

  buildWhile(
    node: t.WhileStatement,
    path: NodePath<t.WhileStatement>,
    incoming: EdgeInput[],
    ctx: CFGBuildContext
  ) {
    const test = this.addNode(ctx.cfg, "test", node.test, path.get("test"));
    this.connect(ctx.cfg, incoming, test.id, "next");
    this.registerNestedFunctions(node.test, path.get("test"));
    const exit = this.addNode(ctx.cfg, "merge", null, null);
    this.connect(ctx.cfg, [edge(test.id, "false")], exit.id, "false");
    this.pushTargets(ctx, exit.id, test.id, path);
    const bodyOut = this.buildStatement(
      node.body,
      path.get("body"),
      [edge(test.id, "true")],
      ctx
    );
    this.popTargets(ctx, path);
    this.connect(ctx.cfg, forceKind(bodyOut, "back"), test.id, "back");

    return [edge(exit.id, "next")];
  }

  buildDoWhile(
    node: t.DoWhileStatement,
    path: NodePath<t.DoWhileStatement>,
    incoming: EdgeInput[],
    ctx: CFGBuildContext
  ) {
    const bodyEntry = this.addNode(ctx.cfg, "merge", null, null);
    this.connect(ctx.cfg, incoming, bodyEntry.id, "next");
    const test = this.addNode(ctx.cfg, "test", node.test, path.get("test"));
    const exit = this.addNode(ctx.cfg, "merge", null, null);
    this.pushTargets(ctx, exit.id, test.id, path);
    const bodyOut = this.buildStatement(
      node.body,
      path.get("body"),
      [edge(bodyEntry.id, "next")],
      ctx
    );
    this.popTargets(ctx, path);
    this.connect(ctx.cfg, bodyOut, test.id, "next");
    this.registerNestedFunctions(node.test, path.get("test"));
    this.connect(ctx.cfg, [edge(test.id, "true")], bodyEntry.id, "back");
    this.connect(ctx.cfg, [edge(test.id, "false")], exit.id, "false");

    return [edge(exit.id, "next")];
  }

  buildFor(
    node: t.ForStatement,
    path: NodePath<t.ForStatement>,
    incoming: EdgeInput[],
    ctx: CFGBuildContext
  ) {
    const initOut =
      node.init == null
        ? incoming
        : this.buildStatement(node.init, path.get("init"), incoming, ctx);
    const test = node.test
      ? this.addNode(ctx.cfg, "test", node.test, path.get("test"))
      : this.addNode(ctx.cfg, "merge", null, null);
    this.connect(ctx.cfg, initOut, test.id, "next");

    if (node.test) {
      this.registerNestedFunctions(node.test, path.get("test"));
    }

    const update = node.update
      ? this.addNode(ctx.cfg, "update", node.update, path.get("update"))
      : null;

    if (node.update) {
      this.registerNestedFunctions(node.update, path.get("update"));
    }

    const exit = this.addNode(ctx.cfg, "merge", null, null);

    if (node.test) {
      this.connect(ctx.cfg, [edge(test.id, "false")], exit.id, "false");
    }

    const continueTarget = update ? update.id : test.id;
    this.pushTargets(ctx, exit.id, continueTarget, path);

    // 标准形状：test --true--> body --> update --> test。body 第一次执行必须
    // 直接从 test 进入，而不是先经过 update（否则 init 定义在 body 读取点缺失）。
    const bodyOut = this.buildStatement(
      node.body,
      path.get("body"),
      [{ id: test.id, kind: node.test ? "true" : "next" }],
      ctx
    );
    this.popTargets(ctx, path);

    if (update) {
      this.connect(ctx.cfg, forceKind(bodyOut, "next"), update.id, "next");
      this.connect(ctx.cfg, [update.id], test.id, "next");
    } else {
      this.connect(ctx.cfg, forceKind(bodyOut, "back"), test.id, "back");
    }

    return [edge(exit.id, "next")];
  }

  buildForEach(
    node: t.ForInStatement | t.ForOfStatement,
    path: NodePath<t.ForInStatement> | NodePath<t.ForOfStatement>,
    incoming: EdgeInput[],
    ctx: CFGBuildContext
  ) {
    this.registerNestedFunctions(node.left, path.get("left"));
    this.registerNestedFunctions(node.right, path.get("right"));
    const iteration = this.addNode(ctx.cfg, "iteration", node, path);
    this.connect(ctx.cfg, incoming, iteration.id, "next");
    const exit = this.addNode(ctx.cfg, "merge", null, null);
    this.connect(ctx.cfg, [edge(iteration.id, "false")], exit.id, "false");
    this.pushTargets(ctx, exit.id, iteration.id, path);
    const bodyOut = this.buildStatement(
      node.body,
      path.get("body"),
      [edge(iteration.id, "true")],
      ctx
    );
    this.popTargets(ctx, path);
    this.connect(ctx.cfg, forceKind(bodyOut, "back"), iteration.id, "back");

    return [edge(exit.id, "next")];
  }

  buildSwitch(
    node: t.SwitchStatement,
    path: NodePath<t.SwitchStatement>,
    incoming: EdgeInput[],
    ctx: CFGBuildContext
  ) {
    const discriminant = this.addNode(
      ctx.cfg,
      "test",
      node.discriminant,
      path.get("discriminant")
    );
    this.connect(ctx.cfg, incoming, discriminant.id, "next");
    this.registerNestedFunctions(node.discriminant, path.get("discriminant"));
    const exit = this.addNode(ctx.cfg, "merge", null, null);
    const casePaths = path.get("cases");
    const entries: CFGNode[] = [];

    for (let index = 0; index < node.cases.length; index++) {
      const switchCase = node.cases[index];
      const casePath = casePaths[index];

      if (!switchCase || !casePath) {
        throw new Error("CFG builder invariant: switch case paths must align");
      }

      entries.push(this.addNode(ctx.cfg, "case", switchCase, casePath));
    }

    let previousFalse: EdgeInput[] = [edge(discriminant.id, "case")];
    let defaultSeen = false;

    for (let index = 0; index < node.cases.length; index++) {
      const switchCase = node.cases[index];
      const entry = entries[index];
      const casePath = casePaths[index];

      if (!switchCase || !entry || !casePath) {
        throw new Error("CFG builder invariant: switch case paths must align");
      }

      if (switchCase.test) {
        const test = this.addNode(
          ctx.cfg,
          "test",
          switchCase.test,
          casePath.get("test")
        );
        this.connect(ctx.cfg, previousFalse, test.id, "case");
        // 匹配边必须是 `case`，不能被误读成 boolean true 精化。
        this.connect(ctx.cfg, [test.id], entry.id, "case");
        this.registerNestedFunctions(switchCase.test, casePath.get("test"));
        previousFalse = [edge(test.id, "false")];
      } else {
        defaultSeen = true;
        this.connect(
          ctx.cfg,
          previousFalse.map((edge) => edge.id),
          entry.id,
          "case"
        );
      }
    }

    if (!defaultSeen) {
      this.connect(ctx.cfg, previousFalse, exit.id, "false");
    }

    this.pushBreakTarget(ctx, exit.id);

    for (let index = 0; index < node.cases.length; index++) {
      const switchCase = node.cases[index];
      const entry = entries[index];
      const casePath = casePaths[index];

      if (!switchCase || !entry || !casePath) {
        throw new Error("CFG builder invariant: switch case paths must align");
      }

      const out = this.buildStatements(
        switchCase.consequent,
        casePath.get("consequent"),
        [edge(entry.id, "next")],
        ctx
      );
      const next = entries[index + 1];

      if (next) {
        this.connect(ctx.cfg, out, next.id, "next");
      } else {
        this.connect(ctx.cfg, out, exit.id, "next");
      }
    }

    this.popBreakTarget(ctx);

    return [edge(exit.id, "next")];
  }

  buildTry(
    node: t.TryStatement,
    path: NodePath<t.TryStatement>,
    incoming: EdgeInput[],
    ctx: CFGBuildContext
  ) {
    const tryStart = this.addNode(ctx.cfg, "try", node, path);
    this.connect(ctx.cfg, incoming, tryStart.id, "next");
    const catchEntry = node.handler
      ? this.addNode(ctx.cfg, "catch", node.handler, path.get("handler"))
      : null;
    const finallyEntry = node.finalizer
      ? this.addNode(ctx.cfg, "finally", node.finalizer, path.get("finalizer"))
      : null;

    if (catchEntry) {
      this.connect(
        ctx.cfg,
        [edge(tryStart.id, "throw")],
        catchEntry.id,
        "throw"
      );
      ctx.handlers.push(catchEntry.id);
    }

    const tryOut = this.buildStatement(
      node.block,
      path.get("block"),
      [edge(tryStart.id, "next")],
      ctx
    );

    if (catchEntry) {
      ctx.handlers.pop();
    }

    let catchOut: EdgeInput[] = [];

    if (catchEntry && node.handler) {
      catchOut = this.buildStatement(
        node.handler.body,
        path.get("handler.body"),
        [edge(catchEntry.id, "next")],
        ctx
      );
    }

    const beforeFinally = [...tryOut, ...catchOut];

    if (finallyEntry && node.finalizer) {
      // finally 可能在 return / throw / break 时执行；CFG 不精确追踪中止点，
      // 因此从 try 与 catch 入口保守地连一条边，避免把 finally 误判为不可达。
      this.connect(
        ctx.cfg,
        [edge(tryStart.id, "next")],
        finallyEntry.id,
        "next"
      );

      if (catchEntry) {
        this.connect(
          ctx.cfg,
          [edge(catchEntry.id, "next")],
          finallyEntry.id,
          "next"
        );
      }

      this.connect(ctx.cfg, beforeFinally, finallyEntry.id, "next");
      const finallyOut = this.buildStatement(
        node.finalizer,
        path.get("finalizer"),
        [edge(finallyEntry.id, "next")],
        ctx
      );
      const join = this.addNode(ctx.cfg, "merge", null, null);
      this.connect(ctx.cfg, finallyOut, join.id, "next");

      return [edge(join.id, "next")];
    }

    const join = this.addNode(ctx.cfg, "merge", null, null);
    this.connect(ctx.cfg, beforeFinally, join.id, "next");

    return [edge(join.id, "next")];
  }

  buildLabeled(
    node: t.LabeledStatement,
    path: NodePath<t.LabeledStatement>,
    incoming: EdgeInput[],
    ctx: CFGBuildContext
  ) {
    const join = this.addNode(ctx.cfg, "merge", null, null);
    const label: LabelTarget = {
      breakTarget: join.id,
      continueTarget: null,
    };
    const previous = ctx.labels.get(node.label.name);
    ctx.labels.set(node.label.name, label);
    const previousActive = ctx.activeLabel;
    ctx.activeLabel = node.label.name;
    const bodyPath = path.get("body");
    const { body } = node;
    let out = this.buildStatement(body, bodyPath, incoming, ctx);
    // 循环 / 普通语句正常完成后都汇入 label join；否则 `break label` 唯一
    // 可达的 join 没有后继，循环之后的语句只能从 false 出口到达，形成死端。
    this.connect(ctx.cfg, out, join.id, "next");
    out = [edge(join.id, "next")];
    ctx.activeLabel = previousActive;

    if (previous) {
      ctx.labels.set(node.label.name, previous);
    } else {
      ctx.labels.delete(node.label.name);
    }

    return out;
  }

  pushTargets(
    ctx: CFGBuildContext,
    breakTarget: number,
    continueTarget: number,
    rawPath: BabelPathLike
  ) {
    const path = asNodePath(rawPath);
    ctx.breakTargets.push(breakTarget);
    ctx.continueTargets.push(continueTarget);

    if (ctx.activeLabel) {
      const label = ctx.labels.get(ctx.activeLabel);

      if (label) {
        label.continueTarget = continueTarget;
      }
    }

    return path;
  }

  popTargets(ctx: CFGBuildContext, rawPath: BabelPathLike) {
    ctx.breakTargets.pop();
    ctx.continueTargets.pop();

    return asNodePath(rawPath);
  }

  pushBreakTarget(ctx: CFGBuildContext, target: number) {
    ctx.breakTargets.push(target);
  }

  popBreakTarget(ctx: CFGBuildContext) {
    ctx.breakTargets.pop();
  }

  registerNestedFunctions(node: t.Node | null, rawPath: BabelPathLike | null) {
    const path = rawPath ? asNodePath(rawPath) : null;

    if (!node || !path?.node) {
      return;
    }

    if (isFunctionNode(node)) {
      if (!this.functionByNode.has(node)) {
        this.buildFunction(path, "function");
      }

      return;
    }

    if (isClassNode(node)) {
      path.traverse({
        Function: (functionPath) => {
          if (!this.functionByNode.has(functionPath.node)) {
            this.buildFunction(functionPath, "function");
          }

          functionPath.skip();
        },
      });

      return;
    }

    path.traverse({
      Function: (functionPath) => {
        if (!this.functionByNode.has(functionPath.node)) {
          this.buildFunction(functionPath, "function");
        }

        functionPath.skip();
      },
    });
  }

  addNode(
    cfg: FunctionCFG,
    kind: CFGNodeKind,
    node: t.Node | null,
    rawPath: BabelPathLike | null
  ) {
    const id = this.nextNodeId++;
    const path = rawPath ? asNodePath(rawPath) : null;
    const entry: CFGNode = {
      id,
      functionId: cfg.id,
      kind,
      node: node ?? null,
      path: path?.node ? path : null,
      loc: node?.loc ?? null,
    };

    cfg.nodes.push(entry);
    cfg.nodeById.set(id, entry);
    cfg.successors.set(id, []);
    cfg.predecessors.set(id, []);

    return entry;
  }

  connect(
    cfg: FunctionCFG,
    from: readonly (number | EdgeInput)[],
    to: number,
    kind: CFGEdgeKind
  ) {
    for (const source of from) {
      const fromId = typeof source === "number" ? source : source.id;
      const edgeKind = typeof source === "number" ? kind : source.kind;
      const edge: CFGEdge = { from: fromId, to, kind: edgeKind };
      cfg.edges.push(edge);
      cfg.successors.get(fromId)?.push(edge);
      cfg.predecessors.get(to)?.push(edge);
    }
  }
}

function asNodePath(path: BabelPathLike | null | undefined) {
  if (!path?.node) {
    return null;
  }

  // SAFETY: every BabelPathLike value is produced by @babel/traverse; the
  // structural boundary accepts heterogeneous concrete NodePath generics.
  return path as NodePath<t.Node>;
}

function createContext(cfg: FunctionCFG, exitId: number) {
  return {
    cfg,
    exitId,
    breakTargets: [],
    continueTargets: [],
    labels: new Map(),
    handlers: [],
    activeLabel: null,
  };
}

function forceKind(edges: readonly EdgeInput[], kind: CFGEdgeKind) {
  return edges.map((entry) => edge(entry.id, kind));
}

function finishCFG(cfg: FunctionCFG) {
  const seen = new Set<number>();
  const queue = [cfg.entry];
  seen.add(cfg.entry);

  for (let index = 0; index < queue.length; index++) {
    const current = queue[index];

    if (current == null) {
      continue;
    }

    for (const edge of cfg.successors.get(current) ?? []) {
      if (seen.has(edge.to)) {
        continue;
      }

      seen.add(edge.to);
      queue.push(edge.to);
    }
  }

  cfg.reachable = seen;
  cfg.unreachable = cfg.nodes
    .filter((node) => !seen.has(node.id))
    .map((node) => node.id);
}

function functionName(node: t.Node) {
  const id = Reflect.get(node, "id");

  if (id && typeof id === "object") {
    const name = Reflect.get(id, "name");

    if (typeof name === "string" && name.length > 0) {
      return name;
    }
  }

  const key = Reflect.get(node, "key");

  if (!key || typeof key !== "object") {
    return null;
  }

  const name = Reflect.get(key, "name");
  const value = Reflect.get(key, "value");

  if (typeof name === "string" && name.length > 0) {
    return name;
  }

  return value == null ? null : String(value);
}

/**
 * 从 CFG 中取某类边。
 */
export function outgoingOfKind(
  cfg: FunctionCFG,
  nodeId: number,
  kind: CFGEdgeKind
) {
  return (cfg.successors.get(nodeId) ?? []).filter(
    (edge) => edge.kind === kind
  );
}
