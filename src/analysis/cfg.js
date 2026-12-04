import * as t from "@babel/types";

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
 *
 * @typedef {{
 *   id: number,
 *   functionId: number,
 *   kind: string,
 *   node: import("@babel/types").Node | null,
 *   path: import("@babel/traverse").NodePath | null,
 *   loc: { start: { line: number, column: number } | null } | null,
 * }} CFGNode
 *
 * @typedef {{ from: number, to: number, kind: string }} CFGEdge
 *
 * @typedef {{
 *   id: number,
 *   kind: "program" | "function",
 *   name: string | null,
 *   node: import("@babel/types").Node,
 *   path: import("@babel/traverse").NodePath,
 *   entry: number,
 *   exit: number,
 *   nodes: CFGNode[],
 *   edges: CFGEdge[],
 *   nodeById: Map<number, CFGNode>,
 *   successors: Map<number, CFGEdge[]>,
 *   predecessors: Map<number, CFGEdge[]>,
 *   reachable: Set<number>,
 *   unreachable: number[],
 * }} FunctionCFG
 */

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
 * 为 `Program` 及其中所有嵌套函数建立 CFG。
 *
 * @param {import("@babel/traverse").NodePath} programPath
 * @returns {{
 *   program: FunctionCFG,
 *   functions: FunctionCFG[],
 *   functionByNode: WeakMap<object, FunctionCFG>,
 *   byId: Map<number, FunctionCFG>,
 * }}
 */
export function buildProgramCFG(programPath) {
  if (!programPath?.isProgram?.()) {
    throw new TypeError("buildProgramCFG() expects the Program NodePath");
  }

  const builder = new CFGBuilder();

  return builder.build(programPath);
}

class CFGBuilder {
  nextNodeId = 0;
  nextFunctionId = 0;
  constructor() {
    this.functions = [];
    this.byId = new Map();
    this.functionByNode = new WeakMap();
  }

  build(programPath) {
    const program = this.buildFunction(programPath, "program");

    return {
      program,
      functions: this.functions,
      functionByNode: this.functionByNode,
      byId: this.byId,
    };
  }

  /**
   * @param {import("@babel/traverse").NodePath} path
   * @param {"program" | "function"} kind
   * @returns {FunctionCFG}
   */
  buildFunction(path, kind) {
    if (kind === "function" && this.functionByNode.has(path.node)) {
      return this.functionByNode.get(path.node);
    }

    const id = this.nextFunctionId++;
    const { node } = path;

    const cfg = {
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

    // 参数默认值也可能包含函数（`function f(cb = () => 1)`），必须建立 CFG，
    // 否则该函数对符号执行 / 污点 / 调用图是不可见的。
    for (const parameter of path.isFunction?.() ? path.get("params") : []) {
      this.registerNestedFunctions(parameter.node, parameter);
    }

    const outgoing = path.isProgram()
      ? this.buildStatements(
          path.node.body,
          path.get("body"),
          [{ id: entry.id, kind: "next" }],
          ctx
        )
      : this.buildFunctionBody(path.get("body"), path, entry.id, ctx);

    this.connect(cfg, outgoing, exit.id, "next");

    finishCFG(cfg);

    return cfg;
  }

  buildFunctionBody(bodyPath, functionPath, entryId, ctx) {
    if (!bodyPath?.node) {
      return [];
    }

    if (t.isBlockStatement(bodyPath.node)) {
      const paths = bodyPath.get("body");

      return this.buildStatements(
        bodyPath.node.body,
        paths,
        [{ id: entryId, kind: "next" }],
        ctx
      );
    }

    // 箭头函数隐式返回：`x => expr` 等价于 `return expr`。
    return this.buildExpressionReturn(bodyPath.node, bodyPath, entryId, ctx);
  }

  buildExpressionReturn(node, path, entryId, ctx) {
    const { cfg } = ctx;
    const entry = this.addNode(cfg, "return", node, path);
    this.connect(cfg, [{ id: entryId, kind: "next" }], entry.id, "next");
    this.registerNestedFunctions(node, path);
    this.connect(cfg, [{ id: entry.id, kind: "return" }], cfg.exit, "return");

    return [];
  }

  /**
   * @param {import("@babel/types").Statement[]} statements
   * @param {import("@babel/traverse").NodePath[]} paths
   * @param {Array<{ id: number, kind: string }>} incoming
   * @param {object} ctx
   */
  buildStatements(statements, paths, incoming, ctx) {
    let current = incoming;

    for (let index = 0; index < statements.length; index++) {
      current = this.buildStatement(
        statements[index],
        paths[index],
        current,
        ctx
      );
    }

    return current;
  }

  /**
   * @param {import("@babel/types").Statement | null} node
   * @param {import("@babel/traverse").NodePath | null} path
   * @param {Array<{ id: number, kind: string }>} incoming
   * @param {object} ctx
   */
  buildStatement(node, path, incoming, ctx) {
    if (!node) {
      return incoming;
    }

    switch (node.type) {
      case "BlockStatement": {
        return this.buildStatements(node.body, path.get("body"), incoming, ctx);
      }

      case "EmptyStatement": {
        return incoming;
      }

      case "IfStatement": {
        return this.buildIf(node, path, incoming, ctx);
      }

      case "WhileStatement": {
        return this.buildWhile(node, path, incoming, ctx);
      }

      case "DoWhileStatement": {
        return this.buildDoWhile(node, path, incoming, ctx);
      }

      case "ForStatement": {
        return this.buildFor(node, path, incoming, ctx);
      }

      case "ForInStatement":
      case "ForOfStatement": {
        return this.buildForEach(node, path, incoming, ctx);
      }

      case "SwitchStatement": {
        return this.buildSwitch(node, path, incoming, ctx);
      }

      case "TryStatement": {
        return this.buildTry(node, path, incoming, ctx);
      }

      case "LabeledStatement": {
        return this.buildLabeled(node, path, incoming, ctx);
      }

      case "ReturnStatement": {
        return this.buildReturn(node, path, incoming, ctx);
      }

      case "ThrowStatement": {
        return this.buildThrow(node, path, incoming, ctx);
      }

      case "BreakStatement": {
        return this.buildJump(node, incoming, ctx, "break");
      }

      case "ContinueStatement": {
        return this.buildJump(node, incoming, ctx, "continue");
      }

      case "FunctionDeclaration": {
        return this.buildFunctionDeclaration(node, path, incoming, ctx);
      }

      case "VariableDeclaration": {
        const entry = this.addNode(ctx.cfg, "declaration", node, path);
        this.connect(ctx.cfg, incoming, entry.id, "next");
        this.registerNestedFunctions(node, path);

        return [{ id: entry.id, kind: "next" }];
      }

      default: {
        return this.buildSimpleStatement(node, path, incoming, ctx);
      }
    }
  }

  buildSimpleStatement(node, path, incoming, ctx) {
    const entry = this.addNode(ctx.cfg, "statement", node, path);
    this.connect(ctx.cfg, incoming, entry.id, "next");
    this.registerNestedFunctions(node, path);

    return [{ id: entry.id, kind: "next" }];
  }

  buildFunctionDeclaration(node, path, incoming, ctx) {
    const entry = this.addNode(ctx.cfg, "function-declaration", node, path);
    this.connect(ctx.cfg, incoming, entry.id, "next");
    this.buildFunction(path, "function");

    return [{ id: entry.id, kind: "next" }];
  }

  buildReturn(node, path, incoming, ctx) {
    const entry = this.addNode(ctx.cfg, "return", node, path);
    this.connect(ctx.cfg, incoming, entry.id, "next");
    this.registerNestedFunctions(node, path);
    this.connect(
      ctx.cfg,
      [{ id: entry.id, kind: "return" }],
      ctx.cfg.exit,
      "return"
    );

    return [];
  }

  buildThrow(node, path, incoming, ctx) {
    const entry = this.addNode(ctx.cfg, "throw", node, path);
    this.connect(ctx.cfg, incoming, entry.id, "next");
    this.registerNestedFunctions(node, path);
    const target = ctx.handlers.length > 0 ? ctx.handlers.at(-1) : ctx.cfg.exit;
    const kind = ctx.handlers.length > 0 ? "throw" : "throw-out";
    this.connect(ctx.cfg, [{ id: entry.id, kind }], target, kind);

    return [];
  }

  /**
   * 统一的 `break` / `continue` 建模：两者只在目标栈与边种类上不同。
   *
   * @param {object} node
   * @param {Array<{ id: number, kind: string }>} incoming
   * @param {object} ctx
   * @param {"break" | "continue"} kind
   */
  buildJump(node, incoming, ctx, kind) {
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

  buildIf(node, path, incoming, ctx) {
    const test = this.addNode(ctx.cfg, "test", node.test, path.get("test"));
    this.connect(ctx.cfg, incoming, test.id, "next");
    this.registerNestedFunctions(node.test, path.get("test"));

    const consequentOut = this.buildStatement(
      node.consequent,
      path.get("consequent"),
      [{ id: test.id, kind: "true" }],
      ctx
    );

    const alternateOut = node.alternate
      ? this.buildStatement(
          node.alternate,
          path.get("alternate"),
          [{ id: test.id, kind: "false" }],
          ctx
        )
      : [{ id: test.id, kind: "false" }];

    const merge = this.addNode(ctx.cfg, "merge", null, null);
    this.connect(ctx.cfg, consequentOut, merge.id, "next");
    this.connect(ctx.cfg, alternateOut, merge.id, "next");

    return [{ id: merge.id, kind: "next" }];
  }

  buildWhile(node, path, incoming, ctx) {
    const test = this.addNode(ctx.cfg, "test", node.test, path.get("test"));
    this.connect(ctx.cfg, incoming, test.id, "next");
    this.registerNestedFunctions(node.test, path.get("test"));

    const exit = this.addNode(ctx.cfg, "merge", null, null);
    this.connect(ctx.cfg, [{ id: test.id, kind: "false" }], exit.id, "false");
    this.pushTargets(ctx, exit.id, test.id, path);

    const bodyOut = this.buildStatement(
      node.body,
      path.get("body"),
      [{ id: test.id, kind: "true" }],
      ctx
    );

    this.popTargets(ctx, path);
    this.connect(ctx.cfg, forceKind(bodyOut, "back"), test.id, "back");

    return [{ id: exit.id, kind: "next" }];
  }

  buildDoWhile(node, path, incoming, ctx) {
    const bodyEntry = this.addNode(ctx.cfg, "merge", null, null);
    this.connect(ctx.cfg, incoming, bodyEntry.id, "next");
    const test = this.addNode(ctx.cfg, "test", node.test, path.get("test"));
    const exit = this.addNode(ctx.cfg, "merge", null, null);

    this.pushTargets(ctx, exit.id, test.id, path);

    const bodyOut = this.buildStatement(
      node.body,
      path.get("body"),
      [{ id: bodyEntry.id, kind: "next" }],
      ctx
    );

    this.popTargets(ctx, path);
    this.connect(ctx.cfg, bodyOut, test.id, "next");
    this.registerNestedFunctions(node.test, path.get("test"));
    this.connect(
      ctx.cfg,
      [{ id: test.id, kind: "true" }],
      bodyEntry.id,
      "back"
    );
    this.connect(ctx.cfg, [{ id: test.id, kind: "false" }], exit.id, "false");

    return [{ id: exit.id, kind: "next" }];
  }

  buildFor(node, path, incoming, ctx) {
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
      this.connect(ctx.cfg, [{ id: test.id, kind: "false" }], exit.id, "false");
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

    return [{ id: exit.id, kind: "next" }];
  }

  buildForEach(node, path, incoming, ctx) {
    this.registerNestedFunctions(node.left, path.get("left"));
    this.registerNestedFunctions(node.right, path.get("right"));
    const iteration = this.addNode(ctx.cfg, "iteration", node, path);
    this.connect(ctx.cfg, incoming, iteration.id, "next");

    const exit = this.addNode(ctx.cfg, "merge", null, null);
    this.connect(
      ctx.cfg,
      [{ id: iteration.id, kind: "false" }],
      exit.id,
      "false"
    );
    this.pushTargets(ctx, exit.id, iteration.id, path);

    const bodyOut = this.buildStatement(
      node.body,
      path.get("body"),
      [{ id: iteration.id, kind: "true" }],
      ctx
    );

    this.popTargets(ctx, path);
    this.connect(ctx.cfg, forceKind(bodyOut, "back"), iteration.id, "back");

    return [{ id: exit.id, kind: "next" }];
  }

  buildSwitch(node, path, incoming, ctx) {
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

    const entries = node.cases.map((switchCase, index) =>
      this.addNode(ctx.cfg, "case", switchCase, casePaths[index])
    );

    let previousFalse = [{ id: discriminant.id, kind: "case" }];
    let defaultSeen = false;

    for (let index = 0; index < node.cases.length; index++) {
      const switchCase = node.cases[index];
      const entry = entries[index];

      if (switchCase.test) {
        const test = this.addNode(
          ctx.cfg,
          "test",
          switchCase.test,
          casePaths[index].get("test")
        );

        this.connect(ctx.cfg, previousFalse, test.id, "case");
        // 匹配边必须是 `case`，不能被误读成 boolean true 精化。
        this.connect(ctx.cfg, [test.id], entry.id, "case");
        this.registerNestedFunctions(
          switchCase.test,
          casePaths[index].get("test")
        );
        previousFalse = [{ id: test.id, kind: "false" }];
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
      const consequentPaths = casePaths[index].get("consequent");

      const out = this.buildStatements(
        switchCase.consequent,
        consequentPaths,
        [{ id: entries[index].id, kind: "next" }],
        ctx
      );

      if (index + 1 < node.cases.length) {
        this.connect(ctx.cfg, out, entries[index + 1].id, "next");
      } else {
        this.connect(ctx.cfg, out, exit.id, "next");
      }
    }

    this.popBreakTarget(ctx);

    return [{ id: exit.id, kind: "next" }];
  }

  buildTry(node, path, incoming, ctx) {
    const tryStart = this.addNode(ctx.cfg, "try", node, path);
    this.connect(ctx.cfg, incoming, tryStart.id, "next");

    const catchEntry =
      node.handler == null
        ? null
        : this.addNode(ctx.cfg, "catch", node.handler, path.get("handler"));

    const finallyEntry = node.finalizer
      ? this.addNode(ctx.cfg, "finally", node.finalizer, path.get("finalizer"))
      : null;

    if (catchEntry) {
      this.connect(
        ctx.cfg,
        [{ id: tryStart.id, kind: "throw" }],
        catchEntry.id,
        "throw"
      );
      ctx.handlers.push(catchEntry.id);
    }

    const tryOut = this.buildStatement(
      node.block,
      path.get("block"),
      [{ id: tryStart.id, kind: "next" }],
      ctx
    );

    if (catchEntry) {
      ctx.handlers.pop();
    }

    let catchOut = [];

    if (catchEntry) {
      catchOut = this.buildStatement(
        node.handler.body,
        path.get("handler.body"),
        [{ id: catchEntry.id, kind: "next" }],
        ctx
      );
    }

    const beforeFinally = [...tryOut, ...catchOut];

    if (finallyEntry) {
      // finally 可能在 return / throw / break 时执行；CFG 不精确追踪中止点，
      // 因此从 try 与 catch 入口保守地连一条边，避免把 finally 误判为不可达。
      this.connect(
        ctx.cfg,
        [{ id: tryStart.id, kind: "next" }],
        finallyEntry.id,
        "next"
      );

      if (catchEntry) {
        this.connect(
          ctx.cfg,
          [{ id: catchEntry.id, kind: "next" }],
          finallyEntry.id,
          "next"
        );
      }

      this.connect(ctx.cfg, beforeFinally, finallyEntry.id, "next");

      const finallyOut = this.buildStatement(
        node.finalizer,
        path.get("finalizer"),
        [{ id: finallyEntry.id, kind: "next" }],
        ctx
      );

      const join = this.addNode(ctx.cfg, "merge", null, null);
      this.connect(ctx.cfg, finallyOut, join.id, "next");

      return [{ id: join.id, kind: "next" }];
    }

    const join = this.addNode(ctx.cfg, "merge", null, null);
    this.connect(ctx.cfg, beforeFinally, join.id, "next");

    return [{ id: join.id, kind: "next" }];
  }

  buildLabeled(node, path, incoming, ctx) {
    const join = this.addNode(ctx.cfg, "merge", null, null);

    const label = {
      breakTarget: join.id,
      continueTarget: null,
    };

    const previous = ctx.labels.get(node.label.name);
    ctx.labels.set(node.label.name, label);
    const previousActive = ctx.activeLabel;
    ctx.activeLabel = node.label.name;

    const bodyPath = path.get("body");
    const { body } = node;
    let out;

    out = this.buildStatement(body, bodyPath, incoming, ctx);
    // 循环 / 普通语句正常完成后都汇入 label join；否则 `break label` 唯一
    // 可达的 join 没有后继，循环之后的语句只能从 false 出口到达，形成死端。
    this.connect(ctx.cfg, out, join.id, "next");
    out = [{ id: join.id, kind: "next" }];

    ctx.activeLabel = previousActive;

    if (previous) {
      ctx.labels.set(node.label.name, previous);
    } else {
      ctx.labels.delete(node.label.name);
    }

    return out;
  }

  pushTargets(ctx, breakTarget, continueTarget, path) {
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

  popTargets(ctx, path) {
    ctx.breakTargets.pop();
    ctx.continueTargets.pop();

    return path;
  }

  pushBreakTarget(ctx, target) {
    ctx.breakTargets.push(target);
  }

  popBreakTarget(ctx) {
    ctx.breakTargets.pop();
  }

  registerNestedFunctions(node, path) {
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

  addNode(cfg, kind, node, path) {
    const id = this.nextNodeId++;

    const entry = {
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

  connect(cfg, from, to, kind) {
    for (const source of from) {
      const fromId = typeof source === "number" ? source : source.id;
      const edgeKind = typeof source === "number" ? kind : source.kind;
      const edge = { from: fromId, to, kind: edgeKind };
      cfg.edges.push(edge);
      cfg.successors.get(fromId)?.push(edge);
      cfg.predecessors.get(to)?.push(edge);
    }
  }
}

function createContext(cfg, exitId) {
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

function forceKind(edges, kind) {
  return edges.map((edge) => ({ id: edge.id, kind }));
}

function finishCFG(cfg) {
  const seen = new Set();
  const queue = [cfg.entry];
  seen.add(cfg.entry);

  for (let index = 0; index < queue.length; index++) {
    const current = queue[index];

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

function isFunctionNode(node) {
  return FUNCTION_TYPES.has(node?.type);
}

function isClassNode(node) {
  return CLASS_TYPES.has(node?.type);
}

function functionName(node) {
  if (!node) {
    return null;
  }

  if (node.id?.name) {
    return node.id.name;
  }

  if (node.key?.name) {
    return node.key.name;
  }

  if (node.key?.value != null) {
    return String(node.key.value);
  }

  return null;
}

/**
 * 从 CFG 中取某类边。
 *
 * @param {FunctionCFG} cfg
 * @param {number} nodeId
 * @param {string} kind
 * @returns {CFGEdge[]}
 */
export function outgoingOfKind(cfg, nodeId, kind) {
  return (cfg.successors.get(nodeId) ?? []).filter(
    (edge) => edge.kind === kind
  );
}
