import { parse } from "@babel/parser";
import traverseModule from "@babel/traverse";
import * as t from "@babel/types";

import { sha256, stableStringify, verifyEquivalence } from "../engine/index.js";
import { isDeadBinding, isDirectFunctionBody } from "../insights/references.js";
import { ROUND_BUDGETS } from "../shared/budgets.js";
import { transformSync } from "../utils/babel.js";
import { dynamicScopeReason as globalDynamicScopeReason } from "../utils/globals.js";
import {
  analyzeIife,
  buildHoistedBlock,
  buildIifeBlock,
  hoistableIifeAssignment,
  hoistableIifeInitializer,
  iifeOverhead,
  inlineIifeExpression,
  isPrimitiveLiteral,
} from "./iife-reduction.js";
import { recordDecision } from "./model/decision.js";
import {
  collectUnobservableEffectStarts,
  rangeContainsUnobservableWrite,
} from "./reduction-observability.js";
import { inlineSimpleFunctions } from "./transformer/inline/index.js";

const traverse = traverseModule.default ?? traverseModule;

const DEFAULT_REDUCTION = Object.freeze({
  maxCandidates: 48,
  maxAccepted: 16,
  maxRounds: ROUND_BUDGETS.reduction,
  minBodyBytes: 40,
  minLiteralEntries: 8,
  maxAttemptsInAudit: 128,
});

/**
 * 原型状态、非枚举 / accessor 描述符、__proto__ 与原型链替换都不在封闭运行时
 * 指纹的观测范围内（`observable.state` 记录全局自有字符串 / 符号键、受监控的
 * 环境描述符、存储、位置与定时器）。删除或改写范围覆盖这类写入的候选即使
 * 重放等价也不得接受：运行时一致不构成隐藏通道的证明。
 *
 * Phase 2/3 审计补充：
 * - `hoist-iife-initializer` / `hoist-iife-assignment` / `unwrap-iife` /
 *   `unwrap-iife-return` 会把 IIFE body 搬到外层作用域；虽然 body 语句被保留，
 *   但候选范围覆盖隐藏写入时仍按 fail-closed 拒绝（保守，不尝试证明搬移
 *   是否改变隐藏写入的触发时机）。
 * - `strip-initializer` 只删除 primitive literal 初始化器，不可能包含隐藏
 *   写入，因此不加入集合。
 * - `inline-simple-functions` 是整程序候选（span 为 null）；它只内联单 return
 *   纯表达式体 + 常量 / 纯实参，隐藏写入既无法通过函数体纯度守卫，也无法
 *   通过实参纯度守卫，因此不会删除 / 改写隐藏写入。该理由由
 *   `tests/restore/reduction.test.js` 的 targeted test 覆盖。
 */
const UNOBSERVABLE_SENSITIVE_KINDS = new Set([
  "inline-iife-expression",
  "remove-declarator",
  "remove-statement",
  "stub-function-body",
  "stub-initializer",
  "unwrap-if-assignment",
  "hoist-iife-initializer",
  "hoist-iife-assignment",
  "unwrap-iife",
  "unwrap-iife-return",
]);

/** 裁决日志里标识本 pass 的稳定名字。 */
const REDUCTION_PASS = "verifiedReduction";

/**
 * 为一次候选尝试记录一条 A0 裁决。
 *
 * 只有调用方显式传入 `options.decisions` 时才写入；日志是纯数据，
 * 不参与接受判断，因此不影响候选、预算、状态或返回码。
 *
 * @param {ReturnType<typeof import("./model/decision.js").createDecisionLog> | null} decisions
 * @param {object} candidate
 * @param {{
 *   verdict: "accept" | "reject" | "defer",
 *   check: string,
 *   code?: string | null,
 *   kind?: string,
 *   evidenceHash?: string,
 * }} outcome
 */
function recordReductionDecision(decisions, candidate, outcome) {
  if (!decisions) {
    return;
  }

  recordDecision(decisions, {
    ...reductionAnchor(candidate, outcome.kind ?? candidate.kind),
    verdict: outcome.verdict,
    check: outcome.check,
    code: outcome.code ?? null,
    ...(outcome.evidenceHash === undefined
      ? {}
      : { evidenceHash: normalizeEvidenceHash(outcome.evidenceHash) }),
  });
}

/**
 * 裁决的 `evidenceHash` 统一为 `sha256:<hex>`；`verifyEquivalence()` 的
 * `evidenceHash` 是裸 hex，直接透传会与 fuzz / scalar 裁决的格式不一致。
 * 只规范化裁决字段，不改变 `audit.equivalence.evidenceHash` 的既有格式。
 */
function normalizeEvidenceHash(value) {
  if (typeof value !== "string" || value.length === 0) {
    return value;
  }

  return value.startsWith("sha256:") ? value : `sha256:${value}`;
}

/**
 * 候选的稳定 anchor：kind + span + ordinal，绝不写入 AST。
 *
 * `collectCandidates()` 以 `kind:nodeType:start:end` 去重，因此同一轮里
 * span 已能唯一区分候选；ordinal 固定为 0 只是满足契约的整数要求，
 * 不引入跨轮次波动的排序位置。缺少 span 时退化为稳定 path。
 *
 * `kind` 可被调用方覆盖：no-change 的 defer 使用独立 kind，避免其 anchor
 * 与同一候选后续的 accept/reject 相同而被 A0 的 accept < defer < reject
 * 优先级收敛掉。
 */
function reductionAnchor(candidate, kind = candidate.kind) {
  const start =
    Number.isInteger(candidate.start) && candidate.start >= 0
      ? candidate.start
      : null;
  const end =
    Number.isInteger(candidate.end) &&
    candidate.end >= 0 &&
    start !== null &&
    candidate.end >= start
      ? candidate.end
      : null;

  if (start !== null && end !== null) {
    return {
      pass: REDUCTION_PASS,
      kind,
      nodeType: candidate.nodeType,
      start,
      end,
      ordinal: 0,
    };
  }

  return {
    pass: REDUCTION_PASS,
    kind,
    nodeType: candidate.nodeType,
    start: null,
    end: null,
    ordinal: 0,
    path: candidate.path ?? `${kind}:${candidate.label ?? "candidate"}`,
  };
}

/**
 * 验证驱动的激进重建（verified reduction）。
 *
 * 只在 `restoreProgram()` / `cleanBundle()` 的封闭运行时门禁内运行：
 *
 * 1. 从当前**已验证**的候选（通常是 rebuild 输出）生成确定性的删除 / 桩化
 *    候选；
 * 2. 每个候选都与**原始输入**在 quickjs 封闭运行时中做重放等价（replays >= 2）；
 * 3. 只有 `equivalent` 才接受；`different` / `unstable` / `inconclusive` /
 *    异常一律拒绝；
 * 4. 接受后重新收集候选（引用关系已变），直到预算耗尽或不再有收益。
 *
 * 这不是 `rebuildBundle()` 的一部分：`rebuild` 仍然从不执行输入。本模块只
 * 能被 restore / clean 调用。预算全部是**计数**而不是墙钟时间，保证同样的
 * 输入 + 选项得到确定的输出与审计。
 *
 * @param {string} code 已验证的候选源码
 * @param {{
 *   original?: string,
 *   sourceType?: "script" | "module" | "unambiguous",
 *   parserPlugins?: string[],
 *   replays?: number,
 *   profile?: string,
 *   seed?: number | string,
 *   clock?: object,
 *   limits?: object,
 *   reduction?: Partial<typeof DEFAULT_REDUCTION>,
 * }} [options]
 */
export async function reduceVerified(code, options = {}) {
  if (typeof code !== "string") {
    throw new TypeError("reduceVerified() expects source code as a string");
  }

  const original = options.original ?? code;
  const decisions = options.decisions ?? null;
  const settings = { ...DEFAULT_REDUCTION, ...options.reduction };
  const dynamicReason =
    dynamicScopeReason(code, options) ??
    (original === code ? null : dynamicScopeReason(original, options));

  if (dynamicReason) {
    return {
      code,
      changed: false,
      audit: skippedAudit(code, original, settings, dynamicReason),
    };
  }

  const attempts = [];
  const stats = {
    staticRefused: 0,
    replayOnlyStub: false,
    unresolvedHiddenEdge: false,
  };
  let current = code;
  let tried = 0;
  let accepted = 0;
  let rounds = 0;
  let progressed = true;
  let stopReason = null;

  while (
    progressed &&
    rounds < settings.maxRounds &&
    tried < settings.maxCandidates &&
    accepted < settings.maxAccepted
  ) {
    progressed = false;
    rounds += 1;

    const candidates = collectCandidates(current, options, stats);

    for (const candidate of candidates) {
      if (accepted >= settings.maxAccepted) {
        stopReason = "accepted-budget";
        break;
      }

      if (tried >= settings.maxCandidates) {
        stopReason = "candidate-budget";
        break;
      }

      tried += 1;

      let next;

      try {
        next = applyCandidate(current, candidate, options);
      } catch (error) {
        recordReductionDecision(decisions, candidate, {
          verdict: "reject",
          check: "apply",
          code: "error",
        });
        attempts.push({
          ...summarizeCandidate(candidate),
          status: "error",
          reason: error?.message ?? String(error),
        });
        continue;
      }

      if (!next || next === current || sameProgram(current, next, options)) {
        // 变换没有产生新程序：没有发生等价判定，记 defer 而不是伪造
        // reject/error。使用独立 kind，防止该 anchor 与同一候选后续的
        // accept/reject 冲突后被 A0 的优先级吞掉。
        recordReductionDecision(decisions, candidate, {
          verdict: "defer",
          check: "apply",
          code: null,
          kind: "no-change",
        });
        attempts.push({
          ...summarizeCandidate(candidate),
          status: "no-change",
        });
        continue;
      }

      let equivalence;

      try {
        equivalence = await verifyEquivalence(
          original,
          next,
          verificationOptions(original, next, options)
        );
      } catch (error) {
        recordReductionDecision(decisions, candidate, {
          verdict: "reject",
          check: "equivalence",
          code: "error",
        });
        attempts.push({
          ...summarizeCandidate(candidate),
          status: "error",
          reason: error?.message ?? String(error),
        });
        continue;
      }

      if (equivalence.status !== "equivalent") {
        recordReductionDecision(decisions, candidate, {
          verdict: "reject",
          check: "equivalence",
          code: equivalence.status,
          evidenceHash: equivalence.evidenceHash,
        });
        attempts.push({
          ...summarizeCandidate(candidate),
          status: "rejected",
          reason: equivalence.status,
        });
        continue;
      }

      current = next;
      accepted += 1;
      progressed = true;

      if (
        candidate.kind === "stub-function-body" &&
        !candidate.staticallyDead
      ) {
        stats.replayOnlyStub = true;
      }

      if (candidate.unresolvedHiddenCall) {
        stats.unresolvedHiddenEdge = true;
      }

      recordReductionDecision(decisions, candidate, {
        verdict: "accept",
        check: "equivalence",
        code: null,
        evidenceHash: equivalence.evidenceHash,
      });
      attempts.push({
        ...summarizeCandidate(candidate),
        status: "accepted",
        equivalence: "equivalent",
      });
      break;
    }

    if (stopReason) {
      break;
    }
  }

  if (!stopReason) {
    if (!progressed) {
      stopReason = "fixed-point";
    } else if (accepted >= settings.maxAccepted) {
      stopReason = "accepted-budget";
    } else if (tried >= settings.maxCandidates) {
      stopReason = "candidate-budget";
    } else {
      stopReason = "round-budget";
    }
  }

  return {
    code: current,
    changed: current !== code,
    audit: {
      schemaVersion: 1,
      engine: "cj-verified-reduction",
      status: current === code ? "unchanged" : "verified",
      inputHash: sha256(code),
      outputHash: sha256(current),
      originalHash: sha256(original),
      rounds,
      candidatesTried: tried,
      accepted,
      rejected: tried - accepted,
      staticRefused: stats.staticRefused,
      limitations: reductionLimitations(stats),
      converged: stopReason === "fixed-point",
      stopReason,
      reduction: settings,
      attempts: attempts.slice(0, settings.maxAttemptsInAudit),
    },
  };
}

/** 动态作用域会重定向标识符解析：与其它结构 pass 一样，整体 fail closed。 */
function dynamicScopeReason(code, options) {
  const ast = parse(code, parseOptions(options));
  let reason = null;

  traverse(ast, {
    Program(path) {
      reason = globalDynamicScopeReason(path);
      path.stop();
    },
  });

  return reason;
}

function skippedAudit(code, original, settings, reason) {
  return {
    schemaVersion: 1,
    engine: "cj-verified-reduction",
    status: "skipped",
    reason,
    inputHash: sha256(code),
    outputHash: sha256(code),
    originalHash: sha256(original),
    rounds: 0,
    candidatesTried: 0,
    accepted: 0,
    rejected: 0,
    staticRefused: 0,
    limitations: ["dynamic-scope"],
    converged: false,
    stopReason: "dynamic-scope",
    reduction: settings,
    attempts: [],
  };
}

/** 收集确定性的删除 / 桩化候选，按预计收益降序、源码位置升序排列。 */
export function collectCandidates(code, options = {}, stats = null) {
  const settings = { ...DEFAULT_REDUCTION, ...options.reduction };
  const decisions = options.decisions ?? null;
  const ast = parse(code, parseOptions(options));
  const { starts: unobservableWrites, unresolvedStarts } =
    collectUnobservableEffectStarts(ast);
  const candidates = new Map();
  let callCount = 0;
  let staticRefused = 0;

  const add = (candidate) => {
    if (
      UNOBSERVABLE_SENSITIVE_KINDS.has(candidate.kind) &&
      rangeContainsUnobservableWrite(unobservableWrites, candidate)
    ) {
      staticRefused += 1;
      recordReductionDecision(decisions, candidate, {
        verdict: "reject",
        check: "observable-write",
        code: "observable-write",
      });

      return;
    }

    if (
      UNOBSERVABLE_SENSITIVE_KINDS.has(candidate.kind) &&
      rangeContainsUnobservableWrite(unresolvedStarts, candidate)
    ) {
      candidate.unresolvedHiddenCall = true;
    }

    const key = `${candidate.kind}:${candidate.nodeType}:${candidate.start}:${candidate.end}`;

    if (!candidates.has(key)) {
      candidates.set(key, candidate);
    }
  };

  traverse(ast, {
    Function(path) {
      if (
        !path.isFunctionDeclaration() &&
        !path.isFunctionExpression() &&
        !path.isArrowFunctionExpression()
      ) {
        return;
      }

      const { body, start, end } = path.node;

      if (!body || start == null || end == null) {
        return;
      }

      const bodyLength = body.end - body.start;

      if (bodyLength < settings.minBodyBytes) {
        return;
      }

      if (body.type === "BlockStatement" && body.body.length === 0) {
        return;
      }

      add({
        kind: "stub-function-body",
        nodeType: path.node.type,
        start,
        end,
        estimate: Math.max(0, bodyLength - 2),
        label: path.node.id?.name ?? "<anonymous>",
        staticallyDead: isStaticallyDeadFunction(path),
      });
    },
    VariableDeclarator(path) {
      const { init, id, start, end } = path.node;

      if (!init || start == null || end == null || !t.isIdentifier(id)) {
        return;
      }

      const binding = path.scope.getBinding(id.name);
      const initLength = init.end - init.start;

      if (isDeadBinding(binding)) {
        add({
          kind: "remove-declarator",
          nodeType: path.node.type,
          start,
          end,
          estimate: Math.max(0, end - start),
          label: id.name,
        });
      }

      if (
        t.isArrayExpression(init) &&
        init.elements.length >= settings.minLiteralEntries
      ) {
        add({
          kind: "stub-initializer",
          nodeType: path.node.type,
          start,
          end,
          estimate: Math.max(0, initLength - 2),
          label: id.name,
          literalKind: "array",
        });
      }

      if (
        t.isObjectExpression(init) &&
        init.properties.length >= settings.minLiteralEntries
      ) {
        add({
          kind: "stub-initializer",
          nodeType: path.node.type,
          start,
          end,
          estimate: Math.max(0, initLength - 2),
          label: id.name,
          literalKind: "object",
        });
      }

      if (isPrimitiveLiteral(init) && path.parentPath.node.kind !== "const") {
        add({
          kind: "strip-initializer",
          nodeType: path.node.type,
          start,
          end,
          estimate: Math.max(0, initLength + 3),
          label: id.name,
        });
      }

      if (hoistableIifeInitializer(path)) {
        add({
          kind: "hoist-iife-initializer",
          nodeType: path.node.type,
          start,
          end,
          estimate: Math.max(0, initLength),
          label: id.name,
        });
      }
    },
    AssignmentExpression(path) {
      const statementPath = path.parentPath;

      if (!statementPath?.isExpressionStatement()) {
        return;
      }

      if (!hoistableIifeAssignment(path.node)) {
        return;
      }

      add({
        kind: "hoist-iife-assignment",
        nodeType: statementPath.node.type,
        start: statementPath.node.start,
        end: statementPath.node.end,
        estimate: Math.max(0, path.node.right.end - path.node.right.start),
        label: "iife-assign",
      });
    },
    IfStatement(path) {
      const statement = unwrapIfAssignment(path.node);

      if (!statement) {
        return;
      }

      add({
        kind: "unwrap-if-assignment",
        nodeType: path.node.type,
        start: path.node.start,
        end: path.node.end,
        estimate: Math.max(
          0,
          path.node.end - path.node.start - (statement.end - statement.start)
        ),
        label: "if-assignment",
      });
    },
    ExpressionStatement(path) {
      const allowVar = !path.parentPath?.isProgram();
      const analysis = analyzeIife(path.node, {
        allowVar,
        allowTopLevelVar: true,
        allowTrailingReturn: true,
      });

      if (analysis) {
        add({
          kind: analysis.trailingReturn ? "unwrap-iife-return" : "unwrap-iife",
          nodeType: "ExpressionStatement",
          start: path.node.start,
          end: path.node.end,
          estimate: iifeOverhead(path.node, {
            allowVar,
            allowTopLevelVar: true,
          }),
          label: "iife",
        });

        return;
      }

      if (!path.parentPath?.isProgram()) {
        return;
      }

      if (!isRemovableTopLevelStatement(path.node)) {
        return;
      }

      add({
        kind: "remove-statement",
        nodeType: path.node.type,
        start: path.node.start,
        end: path.node.end,
        estimate: Math.max(0, path.node.end - path.node.start - 1),
        label: "top-level-statement",
      });
    },
    CallExpression(path) {
      callCount += 1;

      const argument = inlineIifeExpression(path.node);

      if (argument) {
        add({
          kind: "inline-iife-expression",
          nodeType: "CallExpression",
          start: path.node.start,
          end: path.node.end,
          estimate: Math.max(
            0,
            path.node.end - path.node.start - (argument.end - argument.start)
          ),
          label: "iife-call",
        });
      }
    },
  });

  if (callCount > 0) {
    add({
      kind: "inline-simple-functions",
      nodeType: "Program",
      start: null,
      end: null,
      path: "inline-simple-functions",
      estimate: 500,
      label: "inline",
    });
  }

  if (stats) {
    stats.staticRefused += staticRefused;
  }

  const evidence = options.evidence ?? null;

  return [...candidates.values()].sort(
    (left, right) =>
      evidenceHint(right, evidence) - evidenceHint(left, evidence) ||
      right.estimate - left.estimate ||
      left.start - right.start
  );
}

/**
 * 用洞察证据给 reduction 候选排序。证据只影响**尝试顺序**，不改变任何
 * 静态守卫或封闭运行时等价判定。
 *
 * @param {object} candidate
 * @param {object | null} evidence
 * @returns {number}
 */
function evidenceHint(candidate, evidence) {
  const label = candidate.label ?? null;

  if (!label || !evidence?.candidates) {
    return candidate.staticallyDead === true ? 1 : 0;
  }

  let score = candidate.staticallyDead === true ? 1 : 0;

  if (
    (evidence.candidates.unreachableFunctions ?? []).some(
      (entry) => entry.name === label
    )
  ) {
    score += 3;
  }

  if (
    (evidence.candidates.deadBindings ?? []).some(
      (entry) => entry.bindingKey === label || entry.accessPath === label
    )
  ) {
    score += 2;
  }

  if (
    (evidence.candidates.nonCallableCalls ?? []).some(
      (entry) => entry.bindingKey === label || entry.name === label
    )
  ) {
    score += 1;
  }

  return score;
}

function isRemovableTopLevelStatement(node) {
  const expression = node.expression;

  if (!expression) {
    return false;
  }

  if (
    expression.type === "CallExpression" &&
    (expression.callee.type === "FunctionExpression" ||
      expression.callee.type === "ArrowFunctionExpression")
  ) {
    return true;
  }

  return false;
}

function unwrapIfAssignment(node) {
  if (node.alternate || !t.isIdentifier(node.test)) {
    return null;
  }

  let statement = node.consequent;

  if (t.isBlockStatement(statement)) {
    if (statement.body.length !== 1) {
      return null;
    }

    statement = statement.body[0];
  }

  if (
    !t.isExpressionStatement(statement) ||
    !t.isAssignmentExpression(statement.expression)
  ) {
    return null;
  }

  return statement;
}

function applyCandidate(code, candidate, options) {
  if (candidate.kind === "inline-simple-functions") {
    const result = transformSync(code, {
      ...baseTransformOptions(options),
      plugins: [inlineSimpleFunctions()],
    });

    return result?.code ?? null;
  }

  const result = transformSync(code, {
    ...baseTransformOptions(options),
    plugins: [
      {
        visitor: {
          Function(path) {
            tryApply(path, candidate);
          },
          CallExpression(path) {
            tryApply(path, candidate);
          },
          VariableDeclarator(path) {
            tryApply(path, candidate);
          },
          IfStatement(path) {
            tryApply(path, candidate);
          },
          ExpressionStatement(path) {
            tryApply(path, candidate);
          },
        },
      },
    ],
  });

  return result?.code ?? null;
}

function tryApply(path, candidate) {
  if (
    path.node.start !== candidate.start ||
    path.node.end !== candidate.end ||
    path.node.type !== candidate.nodeType
  ) {
    return;
  }

  if (applyTransform(path, candidate)) {
    path.stop();
  }
}

function applyTransform(path, candidate) {
  if (candidate.kind === "stub-function-body") {
    path.node.body = t.blockStatement([]);

    return true;
  }

  if (candidate.kind === "stub-initializer") {
    path.node.init =
      candidate.literalKind === "array"
        ? t.arrayExpression([])
        : t.objectExpression([]);

    return true;
  }

  if (candidate.kind === "remove-declarator") {
    const declaration = path.parentPath;

    path.remove();

    if (
      declaration?.isVariableDeclaration() &&
      declaration.node.declarations.length === 0
    ) {
      declaration.remove();
    }

    return true;
  }

  if (candidate.kind === "remove-statement") {
    path.replaceWith(t.emptyStatement());

    return true;
  }

  if (
    candidate.kind === "unwrap-iife" ||
    candidate.kind === "unwrap-iife-return"
  ) {
    const analysis = analyzeIife(path.node, {
      allowVar: !path.parentPath?.isProgram(),
      allowTopLevelVar: true,
      allowTrailingReturn: true,
    });

    if (!analysis) {
      return false;
    }

    path.replaceWith(buildIifeBlock(analysis));

    return true;
  }

  if (candidate.kind === "inline-iife-expression") {
    const argument = inlineIifeExpression(path.node);

    if (!argument) {
      return false;
    }

    path.replaceWith(t.cloneNode(argument, true));

    return true;
  }

  if (candidate.kind === "hoist-iife-initializer") {
    const hoisted = hoistableIifeInitializer(path);
    const declarationPath = path.parentPath;

    if (!hoisted || !declarationPath?.isVariableDeclaration()) {
      return false;
    }

    const declaration = t.variableDeclaration(declarationPath.node.kind, [
      t.variableDeclarator(t.cloneNode(path.node.id, true)),
    ]);

    declarationPath.replaceWithMultiple([
      declaration,
      buildHoistedBlock(hoisted.analysis, path.node.id, {
        assignUndefined: false,
      }),
    ]);

    return true;
  }

  if (candidate.kind === "hoist-iife-assignment") {
    const hoisted = hoistableIifeAssignment(path.node.expression);

    if (!hoisted) {
      return false;
    }

    path.replaceWith(
      buildHoistedBlock(hoisted.analysis, hoisted.target, {
        assignUndefined: true,
      })
    );

    return true;
  }

  if (candidate.kind === "strip-initializer") {
    path.node.init = null;

    return true;
  }

  if (candidate.kind === "unwrap-if-assignment") {
    const statement = unwrapIfAssignment(path.node);

    if (!statement) {
      return false;
    }

    path.replaceWith(t.cloneNode(statement, true));

    return true;
  }

  return false;
}

function parseOptions(options) {
  return {
    sourceType: options.sourceType ?? "unambiguous",
    plugins: options.parserPlugins ?? [],
    allowReturnOutsideFunction: true,
    attachComment: false,
  };
}

function baseTransformOptions(options) {
  return {
    filename: options.filename,
    configFile: false,
    babelrc: false,
    sourceType: options.sourceType ?? "unambiguous",
    parserOpts: {
      plugins: options.parserPlugins ?? [],
      allowReturnOutsideFunction: true,
    },
    generatorOpts: {
      comments: true,
      compact: options.compact === true,
      retainLines: false,
    },
  };
}

function verificationOptions(original, candidate, options) {
  const maxSource = Math.max(original.length, candidate.length) + 8_192;

  return {
    replays: Math.max(options.replays ?? 2, 2),
    runtime: "quickjs",
    profile: options.profile,
    seed: options.seed,
    clock: options.clock,
    limits: {
      ...options.limits,
      timeoutMs: options.limits?.timeoutMs ?? 5_000,
      maxStringLength: options.limits?.maxStringLength ?? 2_000_000,
      maxSourceLength: Math.max(
        options.limits?.maxSourceLength ?? 0,
        maxSource,
        50_000
      ),
      maxReplaySourceLength: Math.max(
        options.limits?.maxReplaySourceLength ?? 0,
        maxSource,
        262_144
      ),
      maxReplayExecutions: options.limits?.maxReplayExecutions ?? 256,
      maxReplayTotalBytes: options.limits?.maxReplayTotalBytes ?? 64_000_000,
    },
  };
}

/** 审计披露的、无法由静态证明消除的减缩不确定性。 */
function reductionLimitations(stats) {
  const limitations = [];

  if (stats.replayOnlyStub) {
    limitations.push("replay-only-stub-reachability");
  }

  if (stats.unresolvedHiddenEdge) {
    limitations.push("unresolved-hidden-effect-edge");
  }

  return limitations;
}

/**
 * 与 dead-bindings 相同的静态死绑定证明：非 Program 作用域、零引用、零写入、
 * 直接函数体。Program 作用域函数可经全局名到达，不能据此证明不可达。
 */
function isStaticallyDeadFunction(path) {
  if (path.isFunctionDeclaration()) {
    const { id } = path.node;

    if (!id) {
      return false;
    }

    const binding = path.scope.getBinding(id.name);

    return (
      isDeadBinding(binding) &&
      !path.scope.path.isProgram() &&
      isDirectFunctionBody(path)
    );
  }

  if (path.isFunctionExpression() || path.isArrowFunctionExpression()) {
    const declarator = path.parentPath;

    if (
      !declarator?.isVariableDeclarator() ||
      !t.isIdentifier(declarator.node.id)
    ) {
      return false;
    }

    const binding = declarator.scope.getBinding(declarator.node.id.name);

    return isDeadBinding(binding) && !declarator.scope.path.isProgram();
  }

  return false;
}

function summarizeCandidate(candidate) {
  return {
    kind: candidate.kind,
    nodeType: candidate.nodeType,
    label: candidate.label,
    start: candidate.start,
    end: candidate.end,
    estimate: candidate.estimate,
  };
}

const STRUCTURAL_SKIP_KEYS = new Set([
  "loc",
  "start",
  "end",
  "range",
  "extra",
  "comments",
  "tokens",
  "leadingComments",
  "trailingComments",
  "innerComments",
  "errors",
]);

/** 只比较结构，忽略位置 / 原始文本 / 注释；避免把纯格式化当成候选。 */
function sameProgram(leftCode, rightCode, options) {
  try {
    const left = parse(leftCode, parseOptions(options)).program;
    const right = parse(rightCode, parseOptions(options)).program;

    return (
      stableStringify(structuralKey(left)) ===
      stableStringify(structuralKey(right))
    );
  } catch {
    return false;
  }
}

function structuralKey(node) {
  if (Array.isArray(node)) {
    return node.map((entry) => structuralKey(entry));
  }

  if (!node || typeof node !== "object") {
    return node;
  }

  const output = {};

  for (const [key, value] of Object.entries(node)) {
    if (STRUCTURAL_SKIP_KEYS.has(key)) {
      continue;
    }

    output[key] = structuralKey(value);
  }

  return output;
}
