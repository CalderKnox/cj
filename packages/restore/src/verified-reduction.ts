import type { InputOptions, PluginItem } from "@babel/core";
/* oxlint-disable anti-slop/no-chained-type-assertions -- Babel's InputOptions type models config targets, not already-resolved visitor plugin objects */
import { parse } from "@babel/parser";
import type { ParserPlugin } from "@babel/parser";
import traverseModule from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { ROUND_BUDGETS } from "@cj/core/shared/budgets.js";
import { transformSync } from "@cj/core/utils/babel.js";
import { dynamicScopeReason as globalDynamicScopeReason } from "@cj/core/utils/globals.js";
import { sha256, stableStringify, verifyEquivalence } from "@cj/engine";
import type { ClosedClockOptions } from "@cj/engine/closed.js";
import type {
  EquivalenceResult,
  ReplayOptions,
} from "@cj/engine/equivalence.js";
import type { JsonObject, JsonSerializable } from "@cj/engine/hash.js";
import type { RuntimeLimits } from "@cj/engine/runtime/limits.js";

import {
  analyzeIife,
  buildHoistedBlock,
  buildIifeBlock,
  hoistableIifeAssignment,
  hoistableIifeInitializer,
  inlineIifeExpression,
} from "./iife-reduction.js";
import type { DecisionLog } from "./model/decision.js";
import { recordDecision } from "./model/decision.js";
import {
  collectUnobservableEffectStarts,
  rangeContainsUnobservableWrite,
} from "./reduction-observability.js";
import { inlineSimpleFunctions } from "./transformer/inline/index.js";
import {
  discoverCandidates,
  evidenceHint,
  reductionEffectPolicy,
  unwrapIfAssignment,
} from "./verified-reduction-candidates.js";
import type {
  ReductionCandidate,
  ReductionEvidence,
  ReductionSettings,
} from "./verified-reduction-candidates.js";

export type { ReductionEvidence } from "./verified-reduction-candidates.js";
export {
  REDUCTION_EFFECT_MATRIX,
  reductionEffectPolicy,
} from "./verified-reduction-candidates.js";
export type {
  ReductionEffectPolicy,
  UnobservableEffectClass,
} from "./verified-reduction-candidates.js";

const traverse = traverseModule;

const DEFAULT_REDUCTION = Object.freeze({
  maxCandidates: 48,
  maxAccepted: 16,
  maxRounds: ROUND_BUDGETS.reduction,
  minBodyBytes: 40,
  minLiteralEntries: 8,
  maxAttemptsInAudit: 128,
});

/**
 * 不可观测副作用的门禁统一由 `REDUCTION_EFFECT_MATRIX` 决定：
 * - `static-guard-required` 候选在覆盖不可观测写入 / 未解析隐藏调用时拒绝；
 * - `opaque` 候选一律失败关闭；
 * - `observed` / `partial` 候选依赖内部守卫，不把 limitation 文案当作门禁。
 */

/** 裁决日志里标识本 pass 的稳定名字。 */
const REDUCTION_PASS = "verifiedReduction";

/** 封闭运行时验证使用的资源上限（含沙箱专用的 replay 预算）。 */
export interface VerificationLimits extends Partial<RuntimeLimits> {
  maxReplaySourceLength?: number;
  maxReplayExecutions?: number;
  maxReplayTotalBytes?: number;
}

/** 一条删除 / 桩化候选的裁决结果。 */
interface ReductionOutcome {
  verdict: "accept" | "reject" | "defer";
  check: string;
  code?: string | null;
  kind?: string;
  evidenceHash?: string;
}

/** 一次候选尝试的结果状态。 */
type AttemptStatus = "accepted" | "rejected" | "no-change" | "error";

interface ReductionAttempt {
  kind: string;
  nodeType: string;
  label?: string;
  start: number | null;
  end: number | null;
  estimate: number;
  status: AttemptStatus;
  reason?: string;
  equivalence?: "equivalent";
}

interface ReductionStats {
  staticRefused: number;
  replayOnlyStub: boolean;
  unresolvedHiddenEdge: boolean;
}

/** 验证驱动的归约选项。 */
export interface ReduceVerifiedOptions {
  original?: string;
  sourceType?: "script" | "module" | "unambiguous";
  parserPlugins?: readonly string[];
  replays?: number;
  profile?: string;
  seed?: number | string;
  clock?: ClosedClockOptions;
  limits?: VerificationLimits;
  reduction?: Partial<ReductionSettings>;
  decisions?: DecisionLog | null;
  evidence?: ReductionEvidence | null;
  filename?: string;
  compact?: boolean;
  /** 显式 opt-in：单次运行内共享 parse AST（默认关闭）。 */
  parseCache?: boolean;
  /** 显式 opt-in：在结果上附带遍历测量计数（默认关闭，不进入 audit）。 */
  metrics?: boolean;
}

/** 重复 parse 测量计数。 */
export interface ReductionTraversalMetrics {
  readonly parses: number;
  readonly cacheHits: number;
  readonly rounds: number;
}

type ParseSource = (
  code: string,
  options: ReduceVerifiedOptions
) => ReturnType<typeof parse>;

interface ReductionProvenance {
  readonly sourceHash: string | null;
  readonly binding: "not-applicable";
  readonly truncated: boolean;
  readonly conflicts: readonly string[];
  readonly limitations: readonly string[];
  readonly state: "complete" | "degraded" | "contradictory";
}

const reductionProvenance: (input: {
  readonly sourceHash: string;
  readonly complete: boolean;
  readonly truncated: boolean;
  readonly limitations: readonly string[];
}) => ReductionProvenance = (input) => {
  const state: ReductionProvenance["state"] =
    input.complete && !input.truncated && input.limitations.length === 0
      ? "complete"
      : "degraded";

  return {
    sourceHash: input.sourceHash,
    binding: "not-applicable",
    truncated: input.truncated,
    conflicts: [],
    limitations: [...input.limitations].sort(),
    state,
  } satisfies ReductionProvenance;
};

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
function recordReductionDecision(
  decisions: DecisionLog | null,
  candidate: ReductionCandidate,
  outcome: ReductionOutcome
) {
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
function normalizeEvidenceHash(value: string) {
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
function reductionAnchor(candidate: ReductionCandidate, kind = candidate.kind) {
  const start =
    candidate.start != null &&
    Number.isInteger(candidate.start) &&
    candidate.start >= 0
      ? candidate.start
      : null;
  const end =
    candidate.end != null &&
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
 * @param {string} code - 已验证的候选源码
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
export async function reduceVerified(
  code: string,
  options: ReduceVerifiedOptions = {}
) {
  if (typeof code !== "string") {
    throw new TypeError("reduceVerified() expects source code as a string");
  }

  const original = options.original ?? code;
  const decisions = options.decisions ?? null;
  const settings: ReductionSettings = {
    ...DEFAULT_REDUCTION,
    ...options.reduction,
  };
  const metrics = { parses: 0, cacheHits: 0, rounds: 0 };
  const parseCache = new Map<string, ReturnType<typeof parse>>();
  const parseSource: ParseSource = (source, parseOptionsInput) => {
    const cacheKey = parseCacheKey(source, parseOptionsInput);

    if (options.parseCache === true) {
      const cached = parseCache.get(cacheKey);

      if (cached) {
        metrics.cacheHits += 1;

        return cached;
      }
    }

    metrics.parses += 1;

    const ast = parse(source, parseOptions(parseOptionsInput));

    if (options.parseCache === true) {
      parseCache.set(cacheKey, ast);
    }

    return ast;
  };
  const withMetrics = <T extends object>(result: T) => ({
    ...result,
    ...(options.metrics === true
      ? {
          metrics: {
            parses: metrics.parses,
            cacheHits: metrics.cacheHits,
            rounds: metrics.rounds,
          } satisfies ReductionTraversalMetrics,
        }
      : {}),
  });
  const dynamicReason =
    dynamicScopeReason(code, options, parseSource) ??
    (original === code
      ? null
      : dynamicScopeReason(original, options, parseSource));

  if (dynamicReason) {
    return withMetrics({
      code,
      changed: false,
      audit: skippedAudit(code, original, settings, dynamicReason),
    });
  }

  const attempts: ReductionAttempt[] = [];
  const stats: ReductionStats = {
    staticRefused: 0,
    replayOnlyStub: false,
    unresolvedHiddenEdge: false,
  };
  let current = code;
  let tried = 0;
  let accepted = 0;
  let rounds = 0;
  let progressed = true;
  let stopReason: string | null = null;

  while (
    progressed &&
    rounds < settings.maxRounds &&
    tried < settings.maxCandidates &&
    accepted < settings.maxAccepted
  ) {
    progressed = false;
    rounds += 1;
    metrics.rounds = rounds;

    const candidates = collectCandidates(current, options, stats, parseSource);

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

      const outcome = await attemptCandidate(current, candidate, {
        original,
        options,
        decisions,
        stats,
        attempts,
        parseSource,
      });

      if (!outcome.accepted) {
        continue;
      }

      const { next, equivalence } = outcome;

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

  const inputHash = sha256(code);
  const outputHash = sha256(current);
  const originalHash = sha256(original);
  const limitations = reductionLimitations(stats);
  const provenance = reductionProvenance({
    sourceHash: originalHash,
    complete: stopReason === "fixed-point" && limitations.length === 0,
    truncated: stopReason !== "fixed-point",
    limitations,
  });
  const state = provenance.state;
  const complete = state === "complete";
  const changed = current !== code;
  // 失败关闭：只有完整（无 limitation / 截断）的归约才能标记 verified；
  // 任何 degraded / contradictory 状态都不能沿用旧 status。
  const status = changed ? (complete ? "verified" : "unverified") : "unchanged";

  return withMetrics({
    code: current,
    changed,
    audit: {
      schemaVersion: 1,
      engine: "cj-verified-reduction",
      status,
      state,
      verified: status === "verified" && complete,
      complete,
      provenance,
      inputHash,
      outputHash,
      originalHash,
      rounds,
      candidatesTried: tried,
      accepted,
      rejected: tried - accepted,
      staticRefused: stats.staticRefused,
      limitations,
      converged: stopReason === "fixed-point",
      stopReason,
      reduction: settings,
      attempts: attempts.slice(0, settings.maxAttemptsInAudit),
    },
  });
}

interface CandidateAttemptContext {
  original: string;
  options: ReduceVerifiedOptions;
  decisions: DecisionLog | null;
  stats: ReductionStats;
  attempts: ReductionAttempt[];
  parseSource: ParseSource;
}

type CandidateAttemptOutcome =
  | { accepted: false }
  | {
      accepted: true;
      next: string;
      equivalence: EquivalenceResult;
    };

const attemptCandidate: (
  current: string,
  candidate: ReductionCandidate,
  context: CandidateAttemptContext
) => Promise<CandidateAttemptOutcome> = async (current, candidate, context) => {
  const { original, options, decisions, stats, attempts, parseSource } =
    context;

  if (candidate.unresolvedHiddenCall) {
    stats.unresolvedHiddenEdge = true;

    if (candidate.kind === "stub-function-body" && !candidate.staticallyDead) {
      stats.replayOnlyStub = true;
    }

    recordReductionDecision(decisions, candidate, {
      verdict: "reject",
      check: "unresolved-hidden-effect",
      code: "unresolved-hidden-effect",
    });
    attempts.push({
      ...summarizeCandidate(candidate),
      status: "rejected",
      reason: "unresolved-hidden-effect",
    });
    return { accepted: false };
  }

  let next: string | null;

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
      reason: errorMessage(error),
    });
    return { accepted: false };
  }

  if (
    !next ||
    next === current ||
    sameProgram(current, next, options, parseSource)
  ) {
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
    return { accepted: false };
  }

  let equivalence: EquivalenceResult | null = null;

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
      reason: errorMessage(error),
    });
    return { accepted: false };
  }

  if (!equivalence) {
    return { accepted: false };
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
    return { accepted: false };
  }

  return { accepted: true, next, equivalence };
};

/** 动态作用域会重定向标识符解析：与其它结构 pass 一样，整体 fail closed。 */
function dynamicScopeReason(
  code: string,
  options: ReduceVerifiedOptions,
  parseSource: ParseSource = defaultParseSource
) {
  const ast = parseSource(code, options);
  let reason: string | null = null;

  traverse(ast, {
    Program(path) {
      reason = globalDynamicScopeReason(path);
      path.stop();
    },
  });

  return reason;
}

function skippedAudit(
  code: string,
  original: string,
  settings: ReductionSettings,
  reason: string
) {
  const inputHash = sha256(code);
  const originalHash = sha256(original);
  const provenance = reductionProvenance({
    sourceHash: originalHash,
    complete: false,
    truncated: false,
    limitations: ["dynamic-scope"],
  });

  return {
    schemaVersion: 1,
    engine: "cj-verified-reduction",
    status: "skipped",
    state: provenance.state,
    verified: false,
    complete: false,
    provenance,
    reason,
    inputHash,
    outputHash: inputHash,
    originalHash,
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
export function collectCandidates(
  code: string,
  options: ReduceVerifiedOptions = {},
  stats: ReductionStats | null = null,
  parseSource: ParseSource = defaultParseSource
) {
  const settings: ReductionSettings = {
    ...DEFAULT_REDUCTION,
    ...options.reduction,
  };
  const decisions = options.decisions ?? null;
  const ast = parseSource(code, options);
  const { starts: unobservableWrites, unresolvedStarts } =
    collectUnobservableEffectStarts(ast);
  const candidates = new Map<string, ReductionCandidate>();
  let staticRefused = 0;

  for (const candidate of discoverCandidates(ast, settings)) {
    const policy = reductionEffectPolicy(candidate.kind);
    candidate.unobservableEffect = policy.classification;
    candidate.staticGuard = policy.staticGuard;

    if (policy.classification === "opaque") {
      staticRefused += 1;
      recordReductionDecision(decisions, candidate, {
        verdict: "reject",
        check: "unobservable-effect-matrix",
        code: "opaque-unobservable-effect",
      });

      continue;
    }

    if (
      policy.classification === "static-guard-required" &&
      rangeContainsUnobservableWrite(unobservableWrites, candidate)
    ) {
      staticRefused += 1;
      recordReductionDecision(decisions, candidate, {
        verdict: "reject",
        check: "observable-write",
        code: "observable-write",
      });

      continue;
    }

    if (
      policy.classification === "static-guard-required" &&
      rangeContainsUnobservableWrite(unresolvedStarts, candidate)
    ) {
      candidate.unresolvedHiddenCall = true;
    }

    const key = `${candidate.kind}:${candidate.nodeType}:${candidate.start}:${candidate.end}`;

    if (!candidates.has(key)) {
      candidates.set(key, candidate);
    }
  }

  if (stats) {
    stats.staticRefused += staticRefused;
  }

  const evidence = options.evidence ?? null;

  return [...candidates.values()].sort(
    (left, right) =>
      evidenceHint(right, evidence) - evidenceHint(left, evidence) ||
      right.estimate - left.estimate ||
      (left.start ?? 0) - (right.start ?? 0)
  );
}

function applyCandidate(
  code: string,
  candidate: ReductionCandidate,
  options: ReduceVerifiedOptions
) {
  if (candidate.kind === "inline-simple-functions") {
    const input: InputOptions = {
      ...baseTransformOptions(options),
      // SAFETY: Babel accepts resolved visitor plugins at runtime; InputOptions only models config targets.
      plugins: [inlineSimpleFunctions()] as unknown as PluginItem[],
    };
    const result = transformSync(code, input);

    return result?.code ?? null;
  }

  const input: InputOptions = {
    ...baseTransformOptions(options),
    // SAFETY: Babel accepts resolved visitor plugins at runtime; InputOptions only models config targets.
    plugins: [
      {
        visitor: {
          Function(path: NodePath) {
            tryApply(path, candidate);
          },
          CallExpression(path: NodePath) {
            tryApply(path, candidate);
          },
          VariableDeclarator(path: NodePath) {
            tryApply(path, candidate);
          },
          IfStatement(path: NodePath) {
            tryApply(path, candidate);
          },
          ExpressionStatement(path: NodePath) {
            tryApply(path, candidate);
          },
        },
      },
    ] as unknown as PluginItem[],
  };
  const result = transformSync(code, input);

  return result?.code ?? null;
}

function tryApply(path: NodePath, candidate: ReductionCandidate) {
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

function applyTransform(path: NodePath, candidate: ReductionCandidate) {
  if (candidate.kind === "stub-function-body") {
    if (!t.isFunction(path.node)) {
      return false;
    }

    path.node.body = t.blockStatement([]);

    return true;
  }

  if (candidate.kind === "stub-initializer") {
    if (!t.isVariableDeclarator(path.node)) {
      return false;
    }

    path.node.init =
      candidate.literalKind === "array"
        ? t.arrayExpression([])
        : t.objectExpression([]);

    return true;
  }

  if (candidate.kind === "remove-declarator") {
    if (!path.isVariableDeclarator()) {
      return false;
    }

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
    if (!path.isVariableDeclarator()) {
      return false;
    }

    const hoisted = hoistableIifeInitializer(path);
    const declarationPath = path.parentPath;
    const id = path.node.id;

    if (
      !hoisted ||
      !t.isIdentifier(id) ||
      !declarationPath?.isVariableDeclaration()
    ) {
      return false;
    }

    const declaration = t.variableDeclaration(declarationPath.node.kind, [
      t.variableDeclarator(t.cloneNode(id, true)),
    ]);

    declarationPath.replaceWithMultiple([
      declaration,
      buildHoistedBlock(hoisted.analysis, id, {
        assignUndefined: false,
      }),
    ]);

    return true;
  }

  if (candidate.kind === "hoist-iife-assignment") {
    if (!t.isExpressionStatement(path.node)) {
      return false;
    }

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
    if (!t.isVariableDeclarator(path.node)) {
      return false;
    }

    path.node.init = null;

    return true;
  }

  if (candidate.kind === "unwrap-if-assignment") {
    if (!t.isIfStatement(path.node)) {
      return false;
    }

    const statement = unwrapIfAssignment(path.node);

    if (!statement) {
      return false;
    }

    path.replaceWith(t.cloneNode(statement, true));

    return true;
  }

  return false;
}

function parseOptions(options: ReduceVerifiedOptions) {
  return {
    sourceType: options.sourceType ?? ("unambiguous" as const),
    // SAFETY: parser plugin names are validated by Babel at the parser boundary.
    plugins: [...(options.parserPlugins ?? [])] as ParserPlugin[],
    allowReturnOutsideFunction: true,
    attachComment: false,
  };
}

function baseTransformOptions(options: ReduceVerifiedOptions) {
  const base: InputOptions = {
    filename: options.filename,
    configFile: false,
    babelrc: false,
    sourceType: options.sourceType ?? "unambiguous",
    parserOpts: {
      // SAFETY: parser plugin names are validated by Babel at the parser boundary.
      plugins: [...(options.parserPlugins ?? [])] as ParserPlugin[],
      allowReturnOutsideFunction: true,
    },
    generatorOpts: {
      comments: true,
      compact: options.compact === true,
      retainLines: false,
    },
  };

  return base;
}

function verificationOptions(
  original: string,
  candidate: string,
  options: ReduceVerifiedOptions
) {
  const maxSource = Math.max(original.length, candidate.length) + 8_192;
  const limits: VerificationLimits = {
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
  };
  const verification: ReplayOptions = {
    replays: Math.max(options.replays ?? 2, 2),
    runtime: "quickjs",
    profile: options.profile,
    seed: options.seed,
    clock: options.clock,
    limits,
  };

  return verification;
}

/** 审计披露的、无法由静态证明消除的减缩不确定性。 */
function reductionLimitations(stats: ReductionStats) {
  const limitations: string[] = [];

  if (stats.replayOnlyStub) {
    limitations.push("replay-only-stub-reachability");
  }

  if (stats.unresolvedHiddenEdge) {
    limitations.push("unresolved-hidden-effect-edge");
  }

  return limitations;
}

const defaultParseSource: ParseSource = (source, options) =>
  parse(source, parseOptions(options));

function parseCacheKey(code: string, options: ReduceVerifiedOptions) {
  return JSON.stringify([
    code,
    options.sourceType ?? "unambiguous",
    options.parserPlugins ?? [],
  ]);
}

function summarizeCandidate(candidate: ReductionCandidate) {
  return {
    kind: candidate.kind,
    nodeType: candidate.nodeType,
    label: candidate.label,
    start: candidate.start,
    end: candidate.end,
    estimate: candidate.estimate,
    unobservableEffect: candidate.unobservableEffect ?? "opaque",
    staticGuard: candidate.staticGuard ?? null,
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

type StructuralInput = t.Node | JsonSerializable | null | undefined;

/** 只比较结构，忽略位置 / 原始文本 / 注释；避免把纯格式化当成候选。 */
function sameProgram(
  leftCode: string,
  rightCode: string,
  options: ReduceVerifiedOptions,
  parseSource: ParseSource = defaultParseSource
) {
  try {
    const left = parseSource(leftCode, options).program;
    const right = parseSource(rightCode, options).program;

    return (
      stableStringify(structuralKey(left)) ===
      stableStringify(structuralKey(right))
    );
  } catch {
    return false;
  }
}

const structuralKey: (node: StructuralInput) => JsonSerializable = (node) => {
  if (Array.isArray(node)) {
    return node.map((entry) => structuralKey(entry));
  }

  if (node === undefined || node === null) {
    return null;
  }

  if (typeof node !== "object") {
    return node;
  }

  const output: JsonObject = {};

  for (const [key, value] of Object.entries(node)) {
    if (STRUCTURAL_SKIP_KEYS.has(key) || value === undefined) {
      continue;
    }

    output[key] = structuralKey(value);
  }

  return output;
};

function errorMessage(cause: unknown) {
  if (
    cause &&
    typeof cause === "object" &&
    Reflect.get(cause, "message") != null
  ) {
    return String(Reflect.get(cause, "message"));
  }

  return String(cause);
}
