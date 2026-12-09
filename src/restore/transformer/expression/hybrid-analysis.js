import {
  createProgramAnalysis,
  evaluateAbstract,
} from "../../../insights/program-analysis.js";
import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
  isGlobalObjectAliasRisk,
} from "../../../utils/globals.js";
import {
  isGlobalBindingWritableByDynamicCode,
  isImmutableExpressionNameBinding,
  isNonWritableGlobalBinding,
} from "../../../utils/scope.js";
import { isBindingInitializedBeforeUse } from "../inline/binding-initialization.js";
import { safeLiteralTableForBinding } from "../reference/table-analysis.js";
import {
  argumentsOwner,
  collectArgumentsFunctions,
} from "./arguments-alias.js";
import { collectCapturedBindings } from "./captured-bindings.js";
import {
  applyBinaryOperator,
  applyUnaryOperator,
  evaluateConstant,
} from "./evaluator.js";
import { getStaticPropertyKey } from "./literal-lookup.js";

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
 *
 * @param {import("@babel/traverse").NodePath} programPath
 * @param {{ memberWrites?: Set<string> }} [options]
 * @returns {object | null}
 */
export function createHybridAnalysis(programPath, options = {}) {
  if (!programPath?.isProgram?.()) {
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

function createAnalyzer(programPath, options = {}) {
  const analysis = createProgramAnalysis(programPath);
  const context = {
    analysis,
    table: analysis.table,
    captured: collectCapturedBindings(programPath),
    hazards: scanObjectHazards(programPath),
    taint: collectGlobalTaint(programPath),
    // 顶层 var / hoisted 绑定可能被全局对象成员写改写；解析器在每条
    // 递归跟随的标识符上复用同一份证据，调用方可选地传入已收集结果。
    memberWrites:
      options.memberWrites ?? collectGlobalMemberWrites(programPath),
    // sloppy 参数别名：函数内出现未绑定 arguments 时，参数读取点不可证明。
    argumentsFunctions: collectArgumentsFunctions(programPath),
    bundles: new Map(),
  };

  context.cfgFor = (path) => cfgFor(analysis.program, path);
  context.bundleFor = (cfg) => bundleFor(context, cfg);

  return {
    table: analysis.table,
    program: analysis.program,
    resolveConstant: (path) => resolveConstant(context, path),
    provesBindingValue: (path) => provesBindingValue(context, path),
    hasObjectMutation: (binding) =>
      context.hazards.written.has(hazardKey(binding)),
    hasObjectEscape: (binding) =>
      context.hazards.escaped.has(hazardKey(binding)),
    abstractIsReference: (path) => abstractIsReference(context, path),
    symbolicReachable: (path) => symbolicReachable(context, path),
    cfgFor: context.cfgFor,
  };
}

/**
 * 危害集合的稳定键。
 *
 * `createHybridAnalysis` 会先 `scope.crawl()`，而调用方的 NodePath 可能是在
 * 爬取之前创建的；它随后 `getBinding` 得到的 `Binding` 对象与扫描时记录的
 * 对象身份不同（作用域已被重建）。绑定本身会换新对象，但它指向的 AST
 * 标识符节点在整个 pass 内稳定，因此以标识符节点作为键，避免危害证据
 * 因绑定对象身份不同而丢失（那会静默放行已被改写的常量池）。
 */
function hazardKey(binding) {
  return binding?.identifier ?? binding?.path?.node ?? binding;
}

// ---------------------------------------------------------------------------
// CFG / 分析 bundle
// ---------------------------------------------------------------------------

function cfgFor(program, path) {
  let current = path;

  while (current) {
    if (current.isProgram?.()) {
      return program.program;
    }

    if (current.isFunction?.()) {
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
function scanClassEffects(cfg) {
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

function bundleFor(context, cfg) {
  const cached = context.bundles.get(cfg.id);

  if (cached) {
    return cached;
  }

  const bundle = {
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
    bundle.byId = new Map(
      bundle.dataflow.definitions.map((definition) => [
        definition.id,
        definition,
      ])
    );
    bundle.byAst = new Map();

    for (const node of cfg.nodes) {
      if (node.node && !bundle.byAst.has(node.node)) {
        bundle.byAst.set(node.node, node);
      }
    }

    bundle.readByAst = new Map();

    for (const read of bundle.dataflow.references.reads) {
      if (read.node && !bundle.readByAst.has(read.node)) {
        bundle.readByAst.set(read.node, read);
      }
    }

    // 同一 CFG 节点内（重复声明 / 序列表达式 / 多声明符）存在定义时，
    // 该节点的 before state 不再是读取点的值。
    bundle.definitionNodesByKey = new Map();

    for (const definition of bundle.dataflow.definitions) {
      let nodes = bundle.definitionNodesByKey.get(definition.bindingKey);

      if (!nodes) {
        nodes = new Set();
        bundle.definitionNodesByKey.set(definition.bindingKey, nodes);
      }

      nodes.add(definition.nodeId);
    }

    bundle.classEffectStart = scanClassEffects(cfg);
  } catch {
    bundle.unavailable = true;
  }

  return bundle;
}

function ensureSymbolic(bundle) {
  if (bundle.unavailable) {
    return null;
  }

  if (bundle.symbolic) {
    return bundle.symbolic;
  }

  try {
    bundle.symbolic = bundle.analysis.symbolicFor(bundle.cfg, {
      budgets: SYMBOLIC_BUDGETS,
    });

    if (!bundle.symbolic) {
      bundle.symbolic = { unavailable: true, paths: [], truncated: true };
    }
  } catch {
    bundle.symbolic = { unavailable: true, paths: [], truncated: true };
  }

  return bundle.symbolic;
}

function crossValidation(bundle) {
  if (bundle.cross) {
    return bundle.cross;
  }

  const symbolic = ensureSymbolic(bundle);

  if (!symbolic || bundle.abstract?.converged === false) {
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

function cfgNodeFor(bundle, path) {
  let current = path;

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
function uniqueDefinition(bundle, readPath) {
  if (bundle.unavailable) {
    return null;
  }

  if (bundle.dataflow.reachingDefinitions.converged === false) {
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

  const reaching = [];

  for (const id of state) {
    const definition = bundle.byId.get(id);

    if (definition && definition.bindingKey === reference.bindingKey) {
      reaching.push(definition);
    }
  }

  if (reaching.length !== 1) {
    return null;
  }

  return { definition: reaching[0], reference };
}

function definitionMatchesPath(bundle, definition, path) {
  const node = cfgNodeFor(bundle, path);

  return node != null && node.id === definition.nodeId;
}

/** 读取点的绑定值只能来自声明的初始化器。 */
function provesDeclaration(context, readPath) {
  const binding = readPath.scope.getBinding(readPath.node.name);

  if (!binding || context.captured.has(binding)) {
    return null;
  }

  if (!binding.path?.isVariableDeclarator()) {
    return null;
  }

  if (!binding.path.get("init")?.node) {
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

  if (proof.definition.kind !== "declaration") {
    return null;
  }

  if (!definitionMatchesPath(bundle, proof.definition, binding.path)) {
    return null;
  }

  return { binding, bundle, proof, initPath: binding.path.get("init") };
}

/** 读取点的绑定值只能来自唯一一次 `=` 赋值。 */
function provesAssignment(context, readPath) {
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

  if (!violation.isAssignmentExpression() || violation.node.operator !== "=") {
    return null;
  }

  const left = violation.get("left");

  if (!left?.isIdentifier?.()) {
    return null;
  }

  if (left.scope.getBinding(left.node.name) !== binding) {
    return null;
  }

  if (!violation.get("right")?.node) {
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

  if (proof.definition.kind !== "assignment") {
    return null;
  }

  if (!definitionMatchesPath(bundle, proof.definition, violation)) {
    return null;
  }

  return { binding, bundle, proof, valuePath: violation.get("right") };
}

function resolveKeyFor(path, table) {
  return (identifier) => {
    const binding = path.scope.getBinding(identifier.name);

    return binding ? table.keyOf(binding, identifier.name) : null;
  };
}

function abstractStateAt(bundle, path) {
  if (bundle.unavailable || bundle.abstract?.converged === false) {
    return null;
  }

  if (hasHazard(bundle.abstract)) {
    return null;
  }

  const node = cfgNodeFor(bundle, path);

  if (!node) {
    return null;
  }

  return bundle.abstract.states.get(node.id)?.before ?? null;
}

/** 抽象解释：读取点所在 CFG 节点的 before state 必须给出同一常量。 */
function abstractAgrees(context, bundle, path, value) {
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
function abstractIsReference(context, path) {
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
function symbolicReachable(context, path) {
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
function provesBindingValue(context, readPath) {
  if (!readPath?.isIdentifier?.()) {
    return false;
  }

  return (
    provesDeclaration(context, readPath) != null &&
    symbolicReachable(context, readPath)
  );
}

// ---------------------------------------------------------------------------
// 常量表达式解析
// ---------------------------------------------------------------------------

function resolveConstant(context, path, depth = 0, seen = new Set()) {
  if (!path?.node || depth > MAX_EXPRESSION_DEPTH) {
    return null;
  }

  const folded = evaluateConstant(path.node);

  if (folded.ok) {
    return { value: folded.value, layers: ["syntax"] };
  }

  if (path.isIdentifier()) {
    return resolveIdentifier(context, path, depth, seen);
  }

  if (path.isMemberExpression() && !path.node.optional) {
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
}

/**
 * 解析 `TABLE.key` / `TABLE[静态键]`：
 * - 表必须绑定到只读字面量（`safeLiteralTableForBinding`）；
 * - 键必须静态可求值；
 * - 读取点必须可证明在声明初始化之后（避免把 TDZ 读取折成常量）。
 *
 * 只做语法 + 只读表证明，不构建 CFG；表一旦被改写 / 逃逸即失败。
 */
function resolveTableMember(path, context) {
  const key = getStaticPropertyKey(path.node);

  if (key == null) {
    return null;
  }

  const objectPath = path.get("object");

  if (!objectPath.isIdentifier()) {
    return null;
  }

  const binding = objectPath.scope.getBinding(objectPath.node.name);

  if (!binding || !isBindingInitializedBeforeUse(binding, path)) {
    return null;
  }

  if (isNonWritableGlobalBinding(binding)) {
    return null;
  }

  if (isGlobalObjectAliasRisk(objectPath, context.memberWrites)) {
    return null;
  }

  // 间接 eval / Function 能在全局作用域改写脚本的全局绑定与表内容；
  // 函数局部 / 模块绑定不可达。表被动态代码改写时静态“只读表”证明失效。
  if (
    context.taint?.hasDynamicCode &&
    binding.scope?.path?.isProgram?.() &&
    binding.scope.path.node?.sourceType !== "module"
  ) {
    return null;
  }

  const table = safeLiteralTableForBinding(binding);

  if (!table) {
    return null;
  }

  const node = table.resolve(key);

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

function resolveLogical(context, path, depth, seen) {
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

function resolveConditional(context, path, depth, seen) {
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

function resolveSequence(context, path, depth, seen) {
  let result = null;

  for (const expression of path.get("expressions")) {
    result = resolveConstant(context, expression, depth + 1, seen);

    if (!result) {
      return null;
    }
  }

  return result;
}

function resolveTemplate(context, path, depth, seen) {
  const { quasis } = path.node;
  const expressions = path.get("expressions");
  let value = "";
  const layers = [];

  for (let index = 0; index < quasis.length; index++) {
    const { cooked } = quasis[index].value;

    if (cooked == null) {
      return null;
    }

    value += cooked;

    if (index < expressions.length) {
      const expression = resolveConstant(
        context,
        expressions[index],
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

function resolveIdentifier(context, path, depth, seen) {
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
  if (isGlobalBindingWritableByDynamicCode(binding, context.taint)) {
    return null;
  }

  // sloppy 模式下 arguments[i] 按索引别名参数；函数内出现未绑定
  // arguments 时，参数读取点的常量证明失效。
  if (
    binding.kind === "param" &&
    context.argumentsFunctions.has(argumentsOwner(binding.scope?.path))
  ) {
    return null;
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

    if (!resolved) {
      return null;
    }

    if (!abstractAgrees(context, declaration.bundle, path, resolved.value)) {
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

  if (!resolved) {
    return null;
  }

  if (!abstractAgrees(context, assignment.bundle, path, resolved.value)) {
    return null;
  }

  if (!symbolicReachable(context, path)) {
    return null;
  }

  return toResult(resolved, ["dataflow", "abstract", "symbolic"]);
}

function toResult(resolved, layers) {
  return { value: resolved.value, layers: [...resolved.layers, ...layers] };
}

function hasHazard(abstract) {
  return (abstract?.limitations ?? []).some(
    (limitation) =>
      limitation.code === "direct-eval" || limitation.code === "with-statement"
  );
}

// ---------------------------------------------------------------------------
// 常量池危害扫描
// ---------------------------------------------------------------------------

/**
 * 扫描程序中所有可能改变常量池对象身份 / 内容的位置。
 *
 * - `written`：直接属性写入（`D.a = ...`、`D[k]++`、`delete D[k]`）以及
 *   `Object.assign` / `Object.defineProperty` / `Reflect.set` 等反射改写；
 * - `escaped`：对象被传给未知调用、被返回、被别名化或整体赋值到成员，
 *   之后任何代码都可能改写它的属性。除了“作为调用的被调对象根部”
 *   （`T.a(...)` / `A[0](...)`）以外的任何引用都保守地视为逃逸：即使只是
 *   放进另一个对象 / 数组字面量（`{ T }`、`[T]`），别名也可以经该容器
 *   继续改写属性。
 *
 * 命中任一集合的绑定都不允许用于解码候选。这里刻意保守：宁可少还原，
 * 也不能用可能已被替换的解码函数执行输入。
 *
 * @param {import("@babel/traverse").NodePath} programPath
 * @returns {{ written: Set<object>, escaped: Set<object> }}
 */
function scanObjectHazards(programPath) {
  const written = new Set();
  const escaped = new Set();

  const bindingOf = (path) => {
    if (!path?.isIdentifier?.()) {
      return null;
    }

    return path.scope.getBinding(path.node.name) ?? null;
  };

  const mark = (set, path) => {
    const binding = bindingOf(path);

    if (binding) {
      set.add(hazardKey(binding));
    }
  };

  const markMemberRoot = (path) => {
    let current = path;

    while (current?.isMemberExpression?.()) {
      current = current.get("object");
    }

    mark(written, current);
    mark(escaped, current);
  };

  const markValueAlias = (path) => {
    if (path?.isIdentifier?.()) {
      mark(escaped, path);
    }
  };

  programPath.traverse({
    ReferencedIdentifier(path) {
      // 只有“被调对象的根部”是安全引用：`T.a(...)` / `A[0](...)` 直接
      // 读取解码函数，不会把常量池对象本身交给外部。其余引用（对象 / 数组
      // 字面量、spread、实参、return、赋值）都可能产生可写别名。
      if (!isCalleeObjectRoot(path)) {
        mark(escaped, path);
      }
    },
    AssignmentExpression(path) {
      const left = path.get("left");
      const right = path.get("right");

      if (left.isMemberExpression()) {
        markMemberRoot(left);
        markValueAlias(right);
      } else if (left.isIdentifier()) {
        markValueAlias(right);
      }
    },
    UpdateExpression(path) {
      if (path.get("argument").isMemberExpression()) {
        markMemberRoot(path.get("argument"));
      }
    },
    UnaryExpression(path) {
      if (
        path.node.operator === "delete" &&
        path.get("argument").isMemberExpression()
      ) {
        markMemberRoot(path.get("argument"));
      }
    },
    VariableDeclarator(path) {
      markValueAlias(path.get("init"));
    },
    ReturnStatement(path) {
      markValueAlias(path.get("argument"));
    },
    CallExpression(path) {
      for (const argument of path.get("arguments")) {
        markValueAlias(argument);
      }

      markMutatingReceiver(path, written);
      scanReflectiveMutator(path, written);
    },
    NewExpression(path) {
      for (const argument of path.get("arguments")) {
        markValueAlias(argument);
      }
    },
  });

  return { written, escaped };
}

/**
 * 数组 / 集合的原地改写方法：即使调用本身不是属性赋值，也会改变常量池
 * 内容（`A.splice(0, 1, other)`）。接收者根部一旦命中就标记 written。
 */
const MUTATING_RECEIVER_METHODS = new Set([
  "push",
  "pop",
  "shift",
  "unshift",
  "splice",
  "sort",
  "reverse",
  "fill",
  "copyWithin",
  "set",
  "delete",
  "clear",
]);

function markMutatingReceiver(path, written) {
  const { callee } = path.node;

  if (callee?.type !== "MemberExpression") {
    return;
  }

  const method = staticMemberName(callee);

  if (method == null || !MUTATING_RECEIVER_METHODS.has(method)) {
    return;
  }

  const binding = bindingOfMemberRoot(callee.object, path.scope);

  if (binding) {
    written.add(hazardKey(binding));
  }
}

function bindingOfMemberRoot(node, scope) {
  let current = node;

  while (
    current?.type === "MemberExpression" ||
    current?.type === "ParenthesizedExpression"
  ) {
    current =
      current.type === "ParenthesizedExpression"
        ? current.expression
        : current.object;
  }

  if (current?.type !== "Identifier") {
    return null;
  }

  return scope.getBinding(current.name) ?? null;
}

/** 标识符是否是某个调用 / 可选调用被调成员链的根部对象。 */
function isCalleeObjectRoot(path) {
  let current = path;

  while (current.parentPath?.isMemberExpression?.()) {
    if (current.parentPath.node.object !== current.node) {
      return false;
    }

    current = current.parentPath;
  }

  const parent = current.parentPath;

  if (!parent) {
    return false;
  }

  if (parent.isCallExpression?.() || parent.isOptionalCallExpression?.()) {
    return parent.node.callee === current.node;
  }

  return false;
}

function staticMemberName(node) {
  if (node?.type !== "MemberExpression") {
    return null;
  }

  if (!node.computed) {
    return node.property?.type === "Identifier" ? node.property.name : null;
  }

  if (node.property?.type === "StringLiteral") {
    return node.property.value;
  }

  return null;
}

function scanReflectiveMutator(path, written) {
  const { callee } = path.node;

  if (callee?.type !== "MemberExpression" || callee.computed) {
    return;
  }

  if (
    callee.object?.type !== "Identifier" ||
    callee.property?.type !== "Identifier"
  ) {
    return;
  }

  if (path.scope.getBinding(callee.object.name)) {
    return;
  }

  const mutators =
    callee.object.name === "Object"
      ? new Set([
          "assign",
          "defineProperty",
          "defineProperties",
          "setPrototypeOf",
        ])
      : callee.object.name === "Reflect"
        ? new Set(["set", "defineProperty", "setPrototypeOf"])
        : null;

  if (!mutators?.has(callee.property.name)) {
    return;
  }

  const [target] = path.get("arguments");

  if (target?.isIdentifier?.()) {
    const binding = target.scope.getBinding(target.node.name);

    if (binding) {
      written.add(hazardKey(binding));
    }
  }
}
