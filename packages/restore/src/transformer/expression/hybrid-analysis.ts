import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import {
  createProgramAnalysis,
  evaluateAbstract,
} from "@cj/analysis/program-analysis.js";
import type { ReferenceAccess } from "@cj/analysis/references.js";
import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
  GLOBAL_MEMBER_WILDCARD,
  isGlobalObjectAliasRisk,
} from "@cj/core/utils/globals.js";
import {
  isGlobalBindingWritableByDynamicCode,
  isImmutableExpressionNameBinding,
  isNonWritableGlobalBinding,
} from "@cj/core/utils/scope.js";

import { isBindingInitializedBeforeUse } from "../inline/binding-initialization.js";
import { safeLiteralTableForBinding } from "../reference/table-analysis.js";
import {
  argumentsOwner,
  collectArgumentsFunctions,
} from "./arguments-alias.js";
import { collectCapturedBindings } from "./captured-bindings.js";
import { hasUnsafeGlobalComputedWrite } from "./closed-expression-safety.js";
import {
  applyBinaryOperator,
  applyUnaryOperator,
  evaluateConstant,
} from "./evaluator.js";
import { hazardKey, scanObjectHazards } from "./hybrid-analysis-hazards.js";
import type {
  Abstract,
  AnalysisBundle,
  CFGNode,
  DefinitionSite,
  FunctionCFG,
  HybridAnalysisOptions,
  HybridContext,
  ProgramAnalysis,
  ProgramCFG,
  ResolvedConstant,
} from "./hybrid-analysis-types.js";
import { getStaticPropertyKey } from "./literal-lookup.js";
import type { LiteralValue } from "./literal-node.js";

/**
 * 混合数据流驱动的解码实参 / 被调解析。
 *
 * 目标是把“哪些解码调用可以在编译期执行”从纯语法判断升级为可验证的
 * 证明。每个候选项必须同时通过三层互相独立的证据：
 *
 * 1. **数据流**：读取点只有唯一一个到达定义，且该定义就是候选绑定 /
 *    赋值语句本身（may-def 唯一 ⇒ 所有路径都来自同一处）；
 * 2. **抽象解释**：在包含调用的 CFG 节点 state 上，该表达式的抽象值
 *    是常量且与语法解析值相同；
 * 3. **符号执行**：调用点位于至少一条可行路径上，且抽象解释与符号
 *    执行对分支可行性没有分歧。
 *
 * 任一层不可用、未收敛、被 `eval` / `with` 降级，或结论不一致时一律
 * 返回 `null`，调用方保持原样。该模块只读 AST，不执行输入、不改写节点。
 */

const MAX_EXPRESSION_DEPTH = 6;
const MAX_ALIAS_DEPTH = 4;

const SYMBOLIC_BUDGETS = Object.freeze({
  maxPaths: 32,
  maxSteps: 2000,
  maxLoopIterations: 2,
});

export { MAX_ALIAS_DEPTH };

/**
 * 为一次 Program 遍历创建混合解码分析器。
 *
 * CFG / 数据流 / 抽象解释按函数惰性构建；符号执行只有在真正需要证明
 * 调用点可行性时才运行。所有结果以 Babel Binding / AST 节点身份缓存，
 * 因此同一次遍历内的重复查询不会重复求解。
 */
export function createHybridAnalysis(
  programPath: NodePath,
  options: HybridAnalysisOptions = {}
) {
  if (!programPath || !programPath.isProgram()) {
    return null;
  }

  try {
    // Program.exit 可能跟在结构 pass 之后；先刷新绑定信息，避免使用
    // 已被替换节点的陈旧 scope。
    programPath.scope.crawl();

    return createAnalyzer(programPath, options);
  } catch {
    return null;
  }
}

function createAnalyzer(
  programPath: NodePath<t.Program>,
  options: HybridAnalysisOptions
) {
  const analysis = createProgramAnalysis(programPath);
  const memberWrites =
    options.memberWrites ?? collectGlobalMemberWrites(programPath);

  // 计算键全局 / 内建全局对象写入无法被静态成员集合覆盖；视为通配。
  if (hasUnsafeGlobalComputedWrite(programPath)) {
    memberWrites.add(GLOBAL_MEMBER_WILDCARD);
  }

  const context: HybridContext = {
    analysis,
    table: analysis.table,
    captured: collectCapturedBindings(programPath),
    hazards: scanObjectHazards(programPath),
    taint: collectGlobalTaint(programPath),
    // 顶层 var / hoisted 绑定可能被全局对象成员写改写；解析器在每条
    // 递归跟随的标识符上复用同一份证据，调用方可选地传入已收集结果。
    memberWrites,
    // sloppy 参数别名：函数内出现未绑定 arguments 时，参数读取点不可证明。
    argumentsFunctions: collectArgumentsFunctions(programPath),
    bundles: new Map(),
    cfgFor: (path) => cfgFor(analysis.program, path),
    bundleFor: (cfg) => bundleFor(context, cfg),
  };

  return {
    table: analysis.table,
    program: analysis.program,
    resolveConstant: (path: NodePath) => resolveConstant(context, path),
    provesBindingValue: (path: NodePath) => provesBindingValue(context, path),
    hasObjectMutation: (binding: Binding) =>
      context.hazards.written.has(hazardKey(binding)),
    hasObjectEscape: (binding: Binding) =>
      context.hazards.escaped.has(hazardKey(binding)),
    abstractIsReference: (path: NodePath) => abstractIsReference(context, path),
    symbolicReachable: (path: NodePath) => symbolicReachable(context, path),
    cfgFor: context.cfgFor,
  };
}
// ---------------------------------------------------------------------------
// CFG / 分析 bundle
// ---------------------------------------------------------------------------

function cfgFor(program: ProgramCFG, path: NodePath) {
  let current: NodePath | null = path;

  while (current) {
    if (current.isProgram()) {
      return program.program;
    }

    if (current.isFunction()) {
      const cfg = program.functionByNode.get(current.node);

      if (cfg) {
        return cfg;
      }
    }

    current = current.parentPath;
  }

  return program.program;
}

/**
 * 找到当前函数 / Program 作用域内第一个 class 的源码位置。
 *
 * class 定义可能执行 static block / static field / computed key / decorator，
 * 这些写入不被 CFG 与数据流建模。只要读取点位于任一 class 之后，就不使用
 * “唯一到达定义”结论。嵌套函数整体跳过：它们的写入通过捕获绑定检查拦截。
 */
function scanClassEffects(cfg: FunctionCFG) {
  const root = cfg.path;

  if (!root?.node) {
    return Number.POSITIVE_INFINITY;
  }

  let start = Number.POSITIVE_INFINITY;
  root.traverse({
    Function(path) {
      path.skip();
    },
    Class(path) {
      start = path.node.start == null ? 0 : Math.min(start, path.node.start);
      path.skip();
    },
  });

  return start;
}

function bundleFor(context: HybridContext, cfg: FunctionCFG) {
  const cached = context.bundles.get(cfg.id);

  if (cached) {
    return cached;
  }

  const bundle: AnalysisBundle = {
    cfg,
    analysis: context.analysis,
    taint: context.taint,
    dataflow: null,
    abstract: null,
    symbolic: null,
    cross: null,
    byId: null,
    byAst: null,
    readByAst: null,
    definitionNodesByKey: null,
    classEffectStart: Number.POSITIVE_INFINITY,
    unavailable: false,
  };

  context.bundles.set(cfg.id, bundle);

  try {
    const dataflow = context.analysis.dataflowFor(cfg);
    const abstract = context.analysis.abstractFor(cfg);

    if (!dataflow || !abstract) {
      throw new Error("analysis layer unavailable");
    }

    bundle.dataflow = dataflow;
    bundle.abstract = abstract;
    bundle.byId = new Map<string, DefinitionSite>(
      dataflow.definitions.map((definition) => [definition.id, definition])
    );

    const byAst = new Map<t.Node, CFGNode>();

    for (const node of cfg.nodes) {
      if (node.node && !byAst.has(node.node)) {
        byAst.set(node.node, node);
      }
    }

    bundle.byAst = byAst;

    const readByAst = new Map<t.Node, ReferenceAccess>();

    for (const read of dataflow.references.reads ?? []) {
      if (read.node && !readByAst.has(read.node)) {
        readByAst.set(read.node, read);
      }
    }

    bundle.readByAst = readByAst;

    // 同一 CFG 节点内（重复声明 / 序列表达式 / 多声明符）存在定义时，
    // 该节点的 before state 不再是读取点的值。
    const definitionNodesByKey = new Map<string, Set<number>>();

    for (const definition of dataflow.definitions) {
      let nodes = definitionNodesByKey.get(definition.bindingKey);

      if (!nodes) {
        nodes = new Set();
        definitionNodesByKey.set(definition.bindingKey, nodes);
      }

      nodes.add(definition.nodeId);
    }

    bundle.definitionNodesByKey = definitionNodesByKey;
    bundle.classEffectStart = scanClassEffects(cfg);
  } catch {
    bundle.unavailable = true;
  }

  return bundle;
}

function ensureSymbolic(bundle: AnalysisBundle) {
  if (bundle.unavailable) {
    return null;
  }

  if (bundle.symbolic) {
    return bundle.symbolic;
  }

  try {
    // SAFETY: symbolicFor() accepts a budgets override at runtime; its public
    // signature bakes budgets into the facade options instead.
    bundle.symbolic = bundle.analysis.symbolicFor(bundle.cfg, {
      budgets: SYMBOLIC_BUDGETS,
    } as Parameters<ProgramAnalysis["symbolicFor"]>[1]);

    if (!bundle.symbolic) {
      bundle.symbolic = { unavailable: true, paths: [], truncated: true };
    }
  } catch {
    bundle.symbolic = { unavailable: true, paths: [], truncated: true };
  }

  return bundle.symbolic;
}

function crossValidation(bundle: AnalysisBundle) {
  if (bundle.cross) {
    return bundle.cross;
  }

  const symbolic = ensureSymbolic(bundle);

  if (
    !symbolic ||
    symbolic.unavailable ||
    !bundle.abstract ||
    bundle.abstract.converged === false
  ) {
    bundle.cross = { disagreements: [{ code: "layer-disagreement" }] };

    return bundle.cross;
  }

  bundle.cross = bundle.analysis.crossValidate(
    [bundle.cfg],
    new Map([[bundle.cfg.id, bundle.abstract]]),
    new Map([[bundle.cfg.id, symbolic]])
  );

  return bundle.cross;
}

function cfgNodeFor(bundle: AnalysisBundle, path: NodePath) {
  let current: NodePath | null = path;

  while (current) {
    const node = bundle.byAst?.get(current.node);

    if (node) {
      return node;
    }

    current = current.parentPath;
  }

  return null;
}

// ---------------------------------------------------------------------------
// 数据流 / 抽象解释 / 符号执行证据
// ---------------------------------------------------------------------------

/**
 * 读取点的唯一到达定义。返回 `{ definition, reference }` 或 null。
 */
function uniqueDefinition(bundle: AnalysisBundle, readPath: NodePath) {
  if (
    bundle.unavailable ||
    !bundle.dataflow ||
    bundle.dataflow.reachingDefinitions.converged === false
  ) {
    return null;
  }

  const reference = bundle.readByAst?.get(readPath.node);

  if (!reference) {
    return null;
  }

  // 同一语句内可能先写后读（序列表达式 / 重复 `var` 声明 / 多声明符）。
  // 此时到达定义是语句前的 may 状态，不能代表读取点的值，整条语句放弃。
  if (
    bundle.definitionNodesByKey
      ?.get(reference.bindingKey)
      ?.has(reference.nodeId)
  ) {
    return null;
  }

  // class 的 static block / static field / computed key / decorator 可以在
  // 声明点执行用户代码并改写外层绑定，而 CFG 与数据流不建模这些写入。
  // 读取点之后若出现过 class，则整段读取点放弃（保守）。
  if (bundle.classEffectStart !== Number.POSITIVE_INFINITY) {
    if (
      readPath.node.start == null ||
      readPath.node.start >= bundle.classEffectStart
    ) {
      return null;
    }
  }

  const state = bundle.dataflow.reachingDefinitions.inStates.get(
    reference.nodeId
  );

  if (!state) {
    return null;
  }

  const reaching: DefinitionSite[] = [];

  for (const id of state) {
    const definition = bundle.byId?.get(id);

    if (definition && definition.bindingKey === reference.bindingKey) {
      reaching.push(definition);
    }
  }

  if (reaching.length !== 1) {
    return null;
  }

  const definition = reaching[0];

  if (!definition) {
    return null;
  }

  return { definition, reference };
}

function definitionMatchesPath(
  bundle: AnalysisBundle,
  definition: DefinitionSite,
  path: NodePath
) {
  const node = cfgNodeFor(bundle, path);

  return node != null && node.id === definition.nodeId;
}

/** 读取点的绑定值只能来自声明的初始化器。 */
function provesDeclaration(
  context: HybridContext,
  readPath: NodePath<t.Identifier>
) {
  const binding = readPath.scope.getBinding(readPath.node.name);

  if (!binding || context.captured.has(binding)) {
    return null;
  }

  const bindingPath = binding.path;

  if (!bindingPath?.isVariableDeclarator()) {
    return null;
  }

  if (
    !t.isIdentifier(bindingPath.node.id) ||
    bindingPath.node.id !== binding.identifier
  ) {
    return null;
  }

  const initPath = bindingPath.get("init");

  if (!initPath.node) {
    return null;
  }

  const bundle = context.bundleFor(context.cfgFor(readPath));

  if (bundle.unavailable) {
    return null;
  }

  // 不要求 `binding.constant`：唯一到达定义已经证明该读取点在所有路径上
  // 都来自这个声明；声明之后的写入可能根本不到达这里（例如读取发生在
  // 赋值之前）。
  const proof = uniqueDefinition(bundle, readPath);

  if (!proof) {
    return null;
  }

  if (
    proof.definition.kind !== "declaration" ||
    !definitionMatchesPath(bundle, proof.definition, bindingPath)
  ) {
    return null;
  }

  return { binding, bundle, proof, initPath };
}

const LOGICAL_ASSIGNMENT_OPERATORS = new Set(["&&=", "||=", "??="]);

/** 赋值是否位于可能被短路 / 条件跳过的表达式分支中。 */
function isShortCircuitSkipped(assignmentPath: NodePath) {
  let child: NodePath = assignmentPath;
  let parent = assignmentPath.parentPath;

  while (parent && !parent.isFunction() && !parent.isProgram()) {
    const { node } = parent;

    if (t.isLogicalExpression(node) && node.right === child.node) {
      return true;
    }

    if (
      t.isAssignmentExpression(node) &&
      LOGICAL_ASSIGNMENT_OPERATORS.has(node.operator) &&
      node.right === child.node
    ) {
      return true;
    }

    if (
      t.isConditionalExpression(node) &&
      (node.consequent === child.node || node.alternate === child.node)
    ) {
      return true;
    }

    if (t.isAssignmentPattern(node) && node.right === child.node) {
      return true;
    }

    if (
      t.isOptionalCallExpression(node) ||
      t.isOptionalMemberExpression(node)
    ) {
      return true;
    }

    child = parent;
    parent = parent.parentPath;
  }

  return false;
}

/** 读取点的绑定值只能来自唯一一次 `=` 赋值。 */
function provesAssignment(
  context: HybridContext,
  readPath: NodePath<t.Identifier>
) {
  const binding = readPath.scope.getBinding(readPath.node.name);

  if (!binding || context.captured.has(binding)) {
    return null;
  }

  // 具名函数 / 类表达式的名字绑定不可变：对它的写入不会改变读取值，
  // “唯一赋值”证明不成立。
  if (isImmutableExpressionNameBinding(binding)) {
    return null;
  }

  const violations = binding.constantViolations ?? [];

  if (violations.length !== 1) {
    return null;
  }

  const violation = violations[0];

  if (
    !violation ||
    !violation.isAssignmentExpression() ||
    violation.node.operator !== "="
  ) {
    return null;
  }

  const left = violation.get("left");

  if (
    !left.isIdentifier() ||
    left.scope.getBinding(left.node.name) !== binding
  ) {
    return null;
  }

  // `obj.x ||= (a = 2)` / 条件 / 可选链中的赋值可能在运行时被短路跳过，
  // CFG 节点级数据流无法表达该赋值是否真的执行；读取点不能据此证明
  // “唯一到达定义”一定来自这条赋值。
  if (isShortCircuitSkipped(violation)) {
    return null;
  }

  const valuePath = violation.get("right");

  if (!valuePath.node) {
    return null;
  }

  const bundle = context.bundleFor(context.cfgFor(readPath));

  if (bundle.unavailable) {
    return null;
  }

  const proof = uniqueDefinition(bundle, readPath);

  if (!proof) {
    return null;
  }

  if (
    proof.definition.kind !== "assignment" ||
    !definitionMatchesPath(bundle, proof.definition, violation)
  ) {
    return null;
  }

  return { binding, bundle, proof, valuePath };
}

function resolveKeyFor(path: NodePath, table: ProgramAnalysis["table"]) {
  return (identifier: t.Identifier) => {
    const binding = path.scope.getBinding(identifier.name);

    return binding ? table.keyOf(binding, identifier.name) : null;
  };
}

function abstractStateAt(bundle: AnalysisBundle, path: NodePath) {
  if (
    bundle.unavailable ||
    !bundle.abstract ||
    bundle.abstract.converged === false ||
    hasHazard(bundle.abstract)
  ) {
    return null;
  }

  const node = cfgNodeFor(bundle, path);

  if (!node) {
    return null;
  }

  return bundle.abstract.states.get(node.id)?.before ?? null;
}

/** 抽象解释：读取点所在 CFG 节点的 before state 必须给出同一常量。 */
function abstractAgrees(
  context: HybridContext,
  bundle: AnalysisBundle,
  path: NodePath,
  value: LiteralValue
) {
  const state = abstractStateAt(bundle, path);

  if (!state) {
    return false;
  }

  const abstractValue = evaluateAbstract(path.node, state, {
    resolveKey: resolveKeyFor(path, context.table),
  });

  return (
    abstractValue?.kind === "constant" && Object.is(abstractValue.value, value)
  );
}

/** 抽象解释：读取点的值必须是对象 / 数组一类的引用值。 */
function abstractIsReference(context: HybridContext, path: NodePath) {
  const bundle = context.bundleFor(context.cfgFor(path));
  const state = abstractStateAt(bundle, path);

  if (!state) {
    return false;
  }

  const abstractValue = evaluateAbstract(path.node, state, {
    resolveKey: resolveKeyFor(path, context.table),
  });

  return abstractValue?.kind === "object";
}

/** 符号执行：调用点必须位于至少一条可行路径上，且两层分支结论无分歧。 */
function symbolicReachable(context: HybridContext, path: NodePath) {
  const bundle = context.bundleFor(context.cfgFor(path));
  const symbolic = ensureSymbolic(bundle);

  if (!symbolic || symbolic.unavailable || symbolic.truncated) {
    return false;
  }

  if ((crossValidation(bundle).disagreements ?? []).length > 0) {
    return false;
  }

  const node = cfgNodeFor(bundle, path);

  if (!node) {
    return false;
  }

  return symbolic.paths.some(
    (candidate) =>
      candidate.feasibility === "feasible" && candidate.nodes.includes(node.id)
  );
}

/**
 * 证明 `readPath` 处的绑定值来自其声明初始化器（用于别名 / 常量池
 * 对象本身）。只做数据流证明，不要求值域是常量。
 */
function provesBindingValue(context: HybridContext, readPath: NodePath) {
  if (!readPath || !readPath.isIdentifier()) {
    return false;
  }

  if (context.taint?.hasDirectEval || context.taint?.hasWith) {
    return false;
  }

  const declaration = provesDeclaration(context, readPath);

  if (!declaration) {
    return false;
  }

  if (
    isNonWritableGlobalBinding(declaration.binding) ||
    isGlobalObjectAliasRisk(readPath, context.memberWrites) ||
    isDynamicCodeWritableBinding(declaration.binding, context.taint)
  ) {
    return false;
  }

  return symbolicReachable(context, readPath);
}

function isDynamicCodeWritableBinding(
  binding: Binding,
  taint: HybridContext["taint"]
) {
  if (isGlobalBindingWritableByDynamicCode(binding, taint)) {
    return true;
  }

  if (taint?.hasDynamicCode !== true) {
    return false;
  }

  const scopePath = binding.scope?.path;

  if (!scopePath?.isProgram?.() || scopePath.node.sourceType === "module") {
    return false;
  }

  return binding.kind === "hoisted";
}

// ---------------------------------------------------------------------------
// 常量表达式解析
// ---------------------------------------------------------------------------

const resolveConstant: (
  context: HybridContext,
  path: NodePath,
  depth?: number,
  seen?: Set<Binding>
) => ResolvedConstant | null = (context, path, depth = 0, seen = new Set()) => {
  if (!path?.node || depth > MAX_EXPRESSION_DEPTH) {
    return null;
  }

  if (context.taint?.hasDirectEval || context.taint?.hasWith) {
    return null;
  }

  const folded = syntaxConstantAllowed(context, path.node)
    ? evaluateConstant(path.node)
    : null;

  if (folded?.ok) {
    return { value: folded.value, layers: ["syntax"] };
  }

  if (path.isIdentifier()) {
    return resolveIdentifier(context, path, depth, seen);
  }

  if (path.isMemberExpression() && !optionalMember(path.node)) {
    return resolveTableMember(path, context);
  }

  if (path.isParenthesizedExpression()) {
    return resolveConstant(context, path.get("expression"), depth + 1, seen);
  }

  if (path.isUnaryExpression()) {
    if (!path.node.operator || path.node.operator === "delete") {
      return null;
    }

    const argument = resolveConstant(
      context,
      path.get("argument"),
      depth + 1,
      seen
    );

    if (!argument) {
      return null;
    }

    try {
      return {
        value: applyUnaryOperator(path.node.operator, argument.value),
        layers: [...argument.layers, "syntax"],
      };
    } catch {
      return null;
    }
  }

  if (path.isBinaryExpression()) {
    const left = resolveConstant(context, path.get("left"), depth + 1, seen);
    const right = resolveConstant(context, path.get("right"), depth + 1, seen);

    if (!left || !right) {
      return null;
    }

    try {
      return {
        value: applyBinaryOperator(path.node.operator, left.value, right.value),
        layers: [...left.layers, ...right.layers, "syntax"],
      };
    } catch {
      return null;
    }
  }

  if (path.isLogicalExpression()) {
    return resolveLogical(context, path, depth, seen);
  }

  if (path.isConditionalExpression()) {
    return resolveConditional(context, path, depth, seen);
  }

  if (path.isSequenceExpression()) {
    return resolveSequence(context, path, depth, seen);
  }

  if (path.isTemplateLiteral()) {
    return resolveTemplate(context, path, depth, seen);
  }

  return null;
};

/** Babel 8 用 OptionalMemberExpression 表示 `?.`；普通成员读取没有 optional 语义。 */
function optionalMember(node: t.Node) {
  return t.isOptionalMemberExpression(node) && node.optional;
}

/**
 * 解析 `TABLE.key` / `TABLE[静态键]`：
 * - 表必须绑定到只读字面量（`safeLiteralTableForBinding`）；
 * - 键必须静态可求值；
 * - 读取点必须可证明在声明初始化之后（避免把 TDZ 读取折成常量）。
 *
 * 只做语法 + 只读表证明，不构建 CFG；表一旦被改写 / 逃逸即失败。
 */
function resolveTableMember(
  path: NodePath<t.MemberExpression>,
  context: HybridContext
) {
  const key = getStaticPropertyKey(path.node);

  if (key == null) {
    return null;
  }

  const objectPath = path.get("object");

  if (!objectPath.isIdentifier()) {
    return null;
  }

  const binding = objectPath.scope.getBinding(objectPath.node.name);

  if (
    !binding ||
    !isBindingInitializedBeforeUse(binding, path) ||
    isNonWritableGlobalBinding(binding)
  ) {
    return null;
  }

  if (isGlobalObjectAliasRisk(objectPath, context.memberWrites)) {
    return null;
  }

  // 间接 eval / Function 能在全局作用域改写脚本的全局绑定与表内容；
  // 函数局部 / 模块绑定不可达。表被动态代码改写时静态“只读表”证明失效。
  if (context.taint?.hasDynamicCode) {
    const scopePath = binding.scope?.path;

    if (
      scopePath &&
      scopePath.isProgram() &&
      scopePath.node.sourceType !== "module"
    ) {
      return null;
    }
  }

  const table = safeLiteralTableForBinding(binding);

  if (!table) {
    return null;
  }

  // SAFETY: a safe literal table resolves static keys to AST expression nodes.
  const node = table.resolve(key) as t.Node | null;

  if (!node) {
    return null;
  }

  const evaluated = evaluateConstant(node);

  if (
    !evaluated.ok ||
    (evaluated.value !== null && typeof evaluated.value === "object")
  ) {
    return null;
  }

  return { value: evaluated.value, layers: ["syntax"] };
}

function resolveLogical(
  context: HybridContext,
  path: NodePath<t.LogicalExpression>,
  depth: number,
  seen: Set<Binding>
) {
  const left = resolveConstant(context, path.get("left"), depth + 1, seen);

  if (!left) {
    return null;
  }

  if (path.node.operator === "&&") {
    return left.value
      ? resolveConstant(context, path.get("right"), depth + 1, seen)
      : left;
  }

  if (path.node.operator === "||") {
    return left.value
      ? left
      : resolveConstant(context, path.get("right"), depth + 1, seen);
  }

  if (path.node.operator === "??") {
    return left.value !== null && left.value !== undefined
      ? left
      : resolveConstant(context, path.get("right"), depth + 1, seen);
  }

  return null;
}

function resolveConditional(
  context: HybridContext,
  path: NodePath<t.ConditionalExpression>,
  depth: number,
  seen: Set<Binding>
) {
  const test = resolveConstant(context, path.get("test"), depth + 1, seen);

  if (!test) {
    return null;
  }

  return resolveConstant(
    context,
    test.value ? path.get("consequent") : path.get("alternate"),
    depth + 1,
    seen
  );
}

function resolveSequence(
  context: HybridContext,
  path: NodePath<t.SequenceExpression>,
  depth: number,
  seen: Set<Binding>
) {
  let result: ResolvedConstant | null = null;

  for (const expression of path.get("expressions")) {
    result = resolveConstant(context, expression, depth + 1, seen);

    if (!result) {
      return null;
    }
  }

  return result;
}

function resolveTemplate(
  context: HybridContext,
  path: NodePath<t.TemplateLiteral>,
  depth: number,
  seen: Set<Binding>
) {
  const { quasis } = path.node;
  const expressions = path.get("expressions");
  let value = "";
  const layers: string[] = [];

  for (const [index, quasi] of quasis.entries()) {
    const { cooked } = quasi.value;

    if (cooked == null) {
      return null;
    }

    value += cooked;

    if (index < expressions.length) {
      const expressionPath = expressions[index];

      if (!expressionPath) {
        return null;
      }

      const expression = resolveConstant(
        context,
        expressionPath,
        depth + 1,
        seen
      );

      if (!expression) {
        return null;
      }

      layers.push(...expression.layers);
      value += String(expression.value);
    }
  }

  return { value, layers: [...layers, "syntax"] };
}

function resolveIdentifier(
  context: HybridContext,
  path: NodePath<t.Identifier>,
  depth: number,
  seen: Set<Binding>
) {
  const binding = path.scope.getBinding(path.node.name);

  if (!binding || seen.has(binding)) {
    return null;
  }

  // 程序作用域的 var undefined / NaN / Infinity 不能改写只读全局属性；
  // 初始化器不是读取点的值。
  if (isNonWritableGlobalBinding(binding)) {
    return null;
  }

  // 顶层 var / hoisted 可能被全局对象成员写改写；解析器在这里对每条
  // 递归跟随的读取统一检查，避免调用方只检查最外层标识符而漏掉别名链。
  if (isGlobalObjectAliasRisk(path, context.memberWrites)) {
    return null;
  }

  // 间接 eval / Function 在全局作用域执行，可以写脚本的全局 var / let。
  if (isDynamicCodeWritableBinding(binding, context.taint)) {
    return null;
  }

  // sloppy 模式下 arguments[i] 按索引别名参数；函数内出现未绑定
  // arguments 时，参数读取点的常量证明失效。
  if (binding.kind === "param") {
    const owner = argumentsOwner(binding.scope?.path);

    if (owner && context.argumentsFunctions.has(owner)) {
      return null;
    }
  }

  const next = new Set(seen);
  next.add(binding);

  const declaration = provesDeclaration(context, path);

  if (declaration) {
    const resolved = resolveConstant(
      context,
      declaration.initPath,
      depth + 1,
      next
    );

    if (
      !resolved ||
      !abstractAgrees(context, declaration.bundle, path, resolved.value)
    ) {
      return null;
    }

    if (!symbolicReachable(context, path)) {
      return null;
    }

    return toResult(resolved, ["dataflow", "abstract", "symbolic"]);
  }

  const assignment = provesAssignment(context, path);

  if (!assignment) {
    return null;
  }

  const resolved = resolveConstant(
    context,
    assignment.valuePath,
    depth + 1,
    next
  );

  if (
    !resolved ||
    !abstractAgrees(context, assignment.bundle, path, resolved.value)
  ) {
    return null;
  }

  if (!symbolicReachable(context, path)) {
    return null;
  }

  return toResult(resolved, ["dataflow", "abstract", "symbolic"]);
}

function toResult(resolved: ResolvedConstant, layers: string[]) {
  return { value: resolved.value, layers: [...resolved.layers, ...layers] };
}

/**
 * 原型被改写（含间接 eval / Function 动态代码）时，数组 / 对象字面量参与
 * ToPrimitive 的结果依赖被改写的方法。
 */
function syntaxConstantAllowed(context: HybridContext, node: t.Node) {
  if (
    context.taint?.hasDynamicCode !== true &&
    (context.taint?.prototypeTainted?.size ?? 0) === 0
  ) {
    return true;
  }

  return !containsAggregateLiteral(node);
}

function containsAggregateLiteral(node: t.Node) {
  const stack: t.Node[] = [node];

  while (stack.length > 0) {
    const current = stack.pop();

    if (!current) {
      continue;
    }

    if (t.isArrayExpression(current) || t.isObjectExpression(current)) {
      return true;
    }

    for (const key of t.VISITOR_KEYS[current.type] ?? []) {
      const value: unknown = Reflect.get(current, key);

      if (Array.isArray(value)) {
        for (const entry of value) {
          if (isAstNode(entry)) {
            stack.push(entry);
          }
        }
      } else if (isAstNode(value)) {
        stack.push(value);
      }
    }
  }

  return false;
}

function isAstNode(value: unknown): value is t.Node {
  return Boolean(value && typeof value === "object" && "type" in value);
}

function hasHazard(abstract: Abstract | null) {
  return (abstract?.limitations ?? []).some(
    (limitation) =>
      limitation.code === "direct-eval" || limitation.code === "with-statement"
  );
}
