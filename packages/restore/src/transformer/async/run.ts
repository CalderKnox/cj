import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import { isAlive } from "@cj/core/utils/path.js";

import type { DecisionVerdict, JsonObject } from "../../model/decision.js";
import { createStats, recordDecision, refuse } from "../../model/stats.js";
import type { TransformStats } from "../../model/stats.js";
import { decisionPath } from "../analysis/indirect-shared.js";
import { collectCandidates } from "./chain.js";
import type { AsyncCandidate } from "./chain.js";
import {
  ASYNC_AWAIT_CHECKS,
  ASYNC_AWAIT_PASS,
  ASYNC_AWAIT_PLUGIN_NAME,
  KIND,
} from "./constants.js";
import { validateMicrotask } from "./microtasks.js";
import {
  analyzeProgram,
  validateLexical,
  validateRoot,
} from "./promise-safety.js";
import { buildRewrittenBody } from "./rewrite.js";
import { validateUsage } from "./usage.js";

const CHECK = ASYNC_AWAIT_CHECKS;

/**
 * 构造 async/await pass。
 *
 */
export function asyncAwaitPass({ stats }: { stats?: TransformStats } = {}) {
  const decisionStats = stats ?? createStats();

  return {
    name: ASYNC_AWAIT_PLUGIN_NAME,
    visitor: {
      Program: {
        exit(programPath: NodePath<t.Program>) {
          runAsyncAwait(programPath, decisionStats);
        },
      },
    },
  };
}

/**
 * 在给定 Program 路径上运行 pass。拆出独立函数便于直接测试。
 *
 */
export function runAsyncAwait(
  programPath: NodePath<t.Program>,
  stats: TransformStats
) {
  if (!programPath?.node) {
    return;
  }

  programPath.scope?.crawl?.();

  const candidates = collectCandidates(programPath);

  if (candidates.length === 0) {
    return;
  }

  const context = analyzeProgram(programPath);

  // 内层优先：外层候选若被接受，其回调内不可能还有候选（否则会因
  // 其它 microtask 被拒绝）；仍按 start 倒序处理，避免路径失效。
  candidates.sort(
    (left, right) =>
      (right.start ?? -1) - (left.start ?? -1) || left.ordinal - right.ordinal
  );

  for (const candidate of candidates) {
    if (!isAlive(candidate.path)) {
      continue;
    }

    try {
      processCandidate(candidate, context, stats);
    } catch {
      // fail-closed：实现缺陷不得破坏整趟变换，也不得静默跳过。
      record(candidate, "reject", "resolver", "resolver-threw", stats);
    }
  }
}

/** 处理单个候选：守卫全部通过才改写，并记录一条裁决。 */
function processCandidate(
  candidate: AsyncCandidate,
  context: ReturnType<typeof analyzeProgram>,
  stats: TransformStats
) {
  const { path, located } = candidate;

  if (context.dynamic) {
    reject(candidate, CHECK.dynamicScope, context.dynamic, stats);
    return;
  }

  if (path.node.generator) {
    reject(candidate, CHECK.generatorInterop, "generator", stats);
    return;
  }

  if (located.kind === "helper") {
    reject(candidate, CHECK.generatorInterop, "ts-helper-interop", stats);
    return;
  }

  if (!located.singleReturn) {
    reject(candidate, CHECK.supportedBody, "unsupported-body", stats);
    return;
  }

  const chain = located.chain;

  if (chain.invalid) {
    reject(candidate, chain.invalid.check, chain.invalid.code, stats);
    return;
  }

  if (context.promiseTampered) {
    reject(candidate, CHECK.nativePromise, context.promiseTampered, stats);
    return;
  }

  if (context.customThenable) {
    reject(candidate, CHECK.nativePromise, "custom-thenable", stats);
    return;
  }

  const rootError = validateRoot(chain.rootPath);

  if (rootError) {
    reject(candidate, CHECK.nativePromise, rootError, stats);
    return;
  }

  const lexicalError = validateLexical(chain);

  if (lexicalError) {
    reject(candidate, lexicalError.check, lexicalError.code, stats);
    return;
  }

  const usageError = validateUsage(path);

  if (usageError) {
    reject(candidate, usageError.check, usageError.code, stats);
    return;
  }

  const microtaskError = validateMicrotask(chain, path);

  if (microtaskError) {
    reject(candidate, CHECK.microtaskOrder, microtaskError, stats);
    return;
  }

  const rewritten = buildRewrittenBody(path, chain);

  if (!rewritten) {
    reject(candidate, CHECK.supportedBody, "unsupported-body", stats);
    return;
  }

  record(candidate, "accept", CHECK.accept, null, stats, {
    links: chain.links.length,
  });

  path.node.async = true;
  path.node.body = rewritten;
}

function record(
  candidate: AsyncCandidate,
  verdict: DecisionVerdict,
  check: string,
  code: string | null,
  stats: TransformStats,
  evidence?: JsonObject
) {
  const hasSpan =
    Number.isInteger(candidate.start) && Number.isInteger(candidate.end);

  recordDecision(stats, {
    pass: ASYNC_AWAIT_PASS,
    kind: KIND,
    nodeType: candidate.nodeType,
    start: hasSpan ? candidate.start : null,
    end: hasSpan ? candidate.end : null,
    ...(hasSpan ? {} : { path: decisionPath(candidate.path) }),
    ordinal: candidate.ordinal,
    verdict,
    check,
    code,
    ...(evidence ? { evidence } : {}),
  });
}

function reject(
  candidate: AsyncCandidate,
  check: string,
  code: string,
  stats: TransformStats
) {
  refuse(stats, code, "control", "async/await 还原被拒绝");
  record(candidate, "reject", check, code, stats);
}
