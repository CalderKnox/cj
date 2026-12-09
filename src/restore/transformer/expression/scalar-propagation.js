import { createHash } from "node:crypto";

import { isWritePosition } from "../../../shared/ast-predicates.js";
import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
  isGlobalObjectAliasRisk,
} from "../../../utils/globals.js";
import { isAlive } from "../../../utils/path.js";
import { recordDecision, refuse } from "../../model/stats.js";
import { createAnalysisFacts, FACT_RESULTS } from "../analysis/facts.js";
import { createOpFacts } from "../analysis/op-facts.js";
import { canReplaceWithStringLiteral } from "../statement/directive.js";
import {
  argumentsOwner,
  collectArgumentsFunctions,
} from "./arguments-alias.js";
import { collectCapturedBindings } from "./captured-bindings.js";
import { toLiteralNode } from "./literal-node.js";

const DEFAULT_MAX_REPLACEMENTS = 256;

/** 精细化裁决的稳定身份；accept 与 reject 共用同一 kind。 */
const PASS = "scalarPropagation";
const KIND = "replace-identifier";
const PROGRAM_KIND = "program";

/** 事实来源决定 accept 的 check；两者都要求唯一到达定义。 */
const ACCEPT_CHECK_FACTS = "single-reaching-definition";
const ACCEPT_CHECK_OP_FACTS = "op-facts";

/**
 * 裁决约定（C1 统一）：`check` 是守卫族，`code` 是具体拒绝码
 * （与 `refuse()` 写入 refusal ledger 的 code 相同）。
 * - 动态作用域：`dynamic-scope`；
 * - 顶层成员写别名：`observable-write`；
 * - 定义 / 事实未证明（含闭包写、arguments 别名、预算与重叠）：
 *   `single-reaching-definition`；
 * - 常量无法字面量化：`representability`；
 * - directive / 字符串语义：`directive-prologue`。
 */
const GUARD_DYNAMIC_SCOPE = "dynamic-scope";
const GUARD_OBSERVABLE_WRITE = "observable-write";
const GUARD_SINGLE_DEFINITION = "single-reaching-definition";
const GUARD_REPRESENTABILITY = "representability";
const GUARD_DIRECTIVE_PROLOGUE = "directive-prologue";

/**
 * 事实驱动的标量常量传播（SCCP 风格的读取点替换）。
 *
 * 与 `foldLocalConstants` 的直线 AST 环境不同，本 pass 把读取点交给
 * `createAnalysisFacts()`：抽象解释在 CFG 汇合点上证明 binding 只有唯一
 * 常量值时才提交替换。因此它能处理 `switch` / 多层条件汇合等局部直线
 * 传播已经放弃、但程序分析仍能证明的位置。
 *
 * 安全边界：
 * - 只替换读取位置；写入 / shorthand / 模块说明符保持原样；
 * - 依赖缺失、未收敛、预算耗尽、位置歧义、矛盾事实一律拒绝；
 * - `toLiteralNode` 无法安全表示的 `NaN` / `Infinity` / `-0` 拒绝；
 * - 提交按源码位置稳定排序；重叠候选留给下一轮固定点重新分析。
 *
 * @param {{ stats?: object, sourceHash?: string, maxReplacements?: number }} [options]
 * @returns {{ name: string, visitor: object }}
 */
export function scalarPropagation(options = {}) {
  return {
    name: "scalar-propagation",
    visitor: {
      Program: {
        exit(programPath) {
          runScalarPropagation(programPath, options.stats ?? null, options);
        },
      },
    },
  };
}

/**
 * 执行一次传播。返回本次提交的诊断，便于直接测试。
 *
 * @param {import("@babel/traverse").NodePath} programPath
 * @param {object | null} stats
 * @param {{ sourceHash?: string, maxReplacements?: number }} [options]
 * @returns {{ candidates: number, committed: number, facts: object }}
 */
export function runScalarPropagation(programPath, stats = null, options = {}) {
  const maxReplacements = options.maxReplacements ?? DEFAULT_MAX_REPLACEMENTS;
  const taint = collectGlobalTaint(programPath);

  markRun(stats);

  if (taint.hasDirectEval || taint.hasWith) {
    record(
      stats,
      "scalar-dynamic-scope",
      "scalar",
      "直接 eval / with 使传播不可靠",
      programAnchor(0, GUARD_DYNAMIC_SCOPE)
    );

    return result(stats, 0, 0);
  }

  programPath.scope.crawl();

  const astVersion = stats?.scalarAstVersion ?? 0;
  const facts = options.opFacts
    ? createOpFacts(programPath, {
        sourceHash: options.sourceHash,
        astVersion,
      })
    : createAnalysisFacts(programPath, {
        sourceHash: options.sourceHash,
        astVersion,
      });

  if (stats) {
    stats.scalarAstVersion = astVersion + 1;
  }
  const memberWrites = collectGlobalMemberWrites(programPath);
  const captured = capturedIdentifierSet(programPath);
  const argumentsFunctions = collectArgumentsFunctions(programPath);
  const candidates = [];
  let budgetExceeded = false;
  let ordinal = 0;

  programPath.traverse({
    ReferencedIdentifier(path) {
      if (candidates.length >= maxReplacements) {
        budgetExceeded = true;

        return;
      }

      if (!isReplaceableIdentifier(path)) {
        return;
      }

      // 每个参与裁决的标识符按源码遍历顺序取得稳定 ordinal；同一标识符
      // 名称的多次出现得到连续序号，固定点重跑时序号不变，锚点可去重。
      const decisionOrdinal = ordinal++;

      if (isGlobalObjectAliasRisk(path, memberWrites)) {
        record(
          stats,
          "scalar-global-alias",
          "scalar",
          "脚本顶层绑定可能被成员写入改写",
          identifierAnchor(path, decisionOrdinal, GUARD_OBSERVABLE_WRITE)
        );

        return;
      }

      const fact = facts.queryConstant(path);
      const binding = path.scope.getBinding(path.node.name);

      if (fact.result === FACT_RESULTS.PROVEN) {
        // sloppy 模式下 arguments[i] 与简单参数列表按索引别名；函数里出现
        // arguments 时，参数读取点的常量证明不再可靠。
        if (
          binding?.kind === "param" &&
          argumentsFunctions.has(argumentsOwner(binding.scope?.path))
        ) {
          record(
            stats,
            "scalar-arguments-alias",
            "scalar",
            "arguments 可能按索引别名参数绑定",
            identifierAnchor(path, decisionOrdinal, GUARD_SINGLE_DEFINITION)
          );

          return;
        }

        // 被嵌套函数捕获的绑定可由任意调用 / getter / setter 在不被抽象
        // 解释建模的时机改写；即使当前节点证明了常量也不提交。
        if (binding && captured.has(binding.identifier)) {
          record(
            stats,
            "scalar-closure-write",
            "scalar",
            "闭包捕获使绑定值不可证明",
            identifierAnchor(path, decisionOrdinal, GUARD_SINGLE_DEFINITION),
            true
          );

          return;
        }

        candidates.push({ path, fact, ordinal: decisionOrdinal });

        return;
      }

      record(
        stats,
        `scalar-${fact.reasonCode ?? "not-proven"}`,
        "scalar",
        fact.reason ?? "当前快照无法证明该读取点是常量",
        identifierAnchor(path, decisionOrdinal, GUARD_SINGLE_DEFINITION),
        Boolean(binding && captured.has(binding.identifier))
      );
    },
  });

  if (budgetExceeded) {
    record(
      stats,
      "scalar-replacement-budget",
      "scalar",
      `候选超过 ${maxReplacements} 个，剩余候选留给下一轮`,
      programAnchor(0, GUARD_SINGLE_DEFINITION)
    );
  }

  candidates.sort(compareCandidates);

  let replacements = 0;

  for (const candidate of candidates) {
    if (!isAlive(candidate.path)) {
      continue;
    }

    const literal = toLiteralNode(candidate.fact.value);

    if (!literal) {
      record(
        stats,
        "scalar-unrepresentable",
        "scalar",
        "常量无法用 AST 字面量安全表示",
        identifierAnchor(
          candidate.path,
          candidate.ordinal,
          GUARD_REPRESENTABILITY
        )
      );

      continue;
    }

    if (!canReplaceWithStringLiteral(candidate.path, literal)) {
      record(
        stats,
        "scalar-string-literal",
        "scalar",
        "替换会暴露 directive / 字符串字面量语义",
        identifierAnchor(
          candidate.path,
          candidate.ordinal,
          GUARD_DIRECTIVE_PROLOGUE
        )
      );

      continue;
    }

    const acceptCheck = options.opFacts
      ? ACCEPT_CHECK_OP_FACTS
      : ACCEPT_CHECK_FACTS;

    recordAccept(stats, candidate, acceptCheck);

    candidate.path.replaceWith(literal);
    replacements += 1;

    if (stats) {
      stats.scalarReplacement = (stats.scalarReplacement ?? 0) + 1;
    }
  }

  // 提交后推进快照；本 pass 不再使用旧事实，下一轮固定点会重新分析。
  const committedSnapshot = facts.snapshotId();
  const factStats = facts.stats();
  facts.advance();

  if (stats) {
    stats.scalarCandidates += candidates.length;
    stats.scalarSnapshot = committedSnapshot;
    stats.scalarFactStats = mergeFactStats(stats.scalarFactStats, factStats);
  }

  return result(stats, candidates.length, replacements);
}

function markRun(stats) {
  if (stats) {
    stats.scalarRan = true;
    stats.scalarCandidates ??= 0;
    stats.scalarReplacement ??= 0;
  }
}

function result(stats, candidates, committed) {
  return {
    candidates,
    committed,
    facts: stats?.scalarFactStats ?? null,
  };
}

function record(stats, code, category, reason, anchor, capturedHere = false) {
  if (!stats) {
    return;
  }

  const effectiveCode = capturedHere ? "scalar-closure-write" : code;

  if (capturedHere) {
    refuse(stats, effectiveCode, category, "闭包捕获使绑定值不可证明");
  } else {
    refuse(stats, code, category, reason);
  }

  recordDecision(stats, makeDecision(anchor, "reject", effectiveCode));
}

/**
 * 记录一次提交的接受裁决。
 *
 * 证据哈希只摘要事实数据（结果 / 原因 / 值 / 依赖 / 覆盖），不包含任何
 * AST 节点或 NodePath；因此裁决可被稳定序列化并跨进程复现。
 */
function recordAccept(stats, candidate, check) {
  if (!stats) {
    return;
  }

  recordDecision(
    stats,
    makeDecision(
      identifierAnchor(candidate.path, candidate.ordinal, check),
      "accept",
      null,
      evidenceHashFor(candidate.fact, check)
    )
  );
}

function identifierAnchor(path, ordinal, check) {
  return {
    node: path.node,
    path,
    ordinal,
    nodeType: "Identifier",
    kind: KIND,
    check,
  };
}

/**
 * pass 级拒绝固定使用 `Program` + null span + 稳定 path，与其它 pass 的
 * pass 级 anchor 一致；Program 的真实 span 会随中间源码变化，不能作为
 * 跨固定点轮次的稳定身份。
 */
function programAnchor(ordinal, check) {
  return {
    node: { type: "Program" },
    path: "Program",
    ordinal,
    nodeType: "Program",
    kind: PROGRAM_KIND,
    check,
  };
}

function spanStart(node) {
  return Number.isInteger(node?.start) && node.start >= 0 ? node.start : null;
}

function spanEnd(node, start) {
  return Number.isInteger(node?.end) && node.end >= start ? node.end : null;
}

function makeDecision(anchor, verdict, code, evidenceHash) {
  const start = spanStart(anchor.node);
  const end = start === null ? null : spanEnd(anchor.node, start);
  const decision = {
    pass: PASS,
    kind: anchor.kind,
    nodeType: anchor.nodeType,
    start,
    end,
    ordinal: anchor.ordinal,
    verdict,
    check: anchor.check,
    code: code ?? null,
  };

  if (start === null || end === null) {
    decision.path = pathLocation(anchor.path);
  }

  if (evidenceHash) {
    decision.evidenceHash = evidenceHash;
  }

  return decision;
}

/** 缺少 span 时使用 Babel 的稳定遍历路径，满足 A0 的锚点要求。 */
function pathLocation(path) {
  if (typeof path === "string" && path.length > 0) {
    return path;
  }

  const location = path?.getPathLocation?.();

  if (typeof location === "string" && location.length > 0) {
    return location;
  }

  return path?.node?.type ?? "unknown";
}

/**
 * 候选事实的确定性摘要。
 *
 * pass 运行在 transformer 层，不能直接依赖 engine 的 `hashJson`；这里按
 * 固定字段顺序构造 canonical 文本再哈希，避免引入 AST 对象或依赖遍历
 * 顺序不稳定的通用序列化。
 */
function evidenceHashFor(fact, check) {
  const opFacts = check === ACCEPT_CHECK_OP_FACTS;
  const fields = [
    PASS,
    check,
    textOf(fact?.result),
    textOf(fact?.reasonCode),
    encodeFactValue(fact?.value),
    opFacts ? "" : textOf(fact?.snapshotId),
    ...(opFacts ? [] : digestDependencies(fact?.dependencies)),
    opFacts ? "" : digestCoverage(fact?.coverage),
  ];

  return `sha256:${createHash("sha256")
    .update(fields.join("\u0000"), "utf-8")
    .digest("hex")}`;
}

function digestDependencies(dependencies) {
  if (!Array.isArray(dependencies)) {
    return [];
  }

  return dependencies.map((dependency) =>
    [
      textOf(dependency?.id),
      textOf(dependency?.kind),
      textOf(dependency?.nodeId),
    ].join(":")
  );
}

function digestCoverage(coverage) {
  if (!coverage || typeof coverage !== "object") {
    return "";
  }

  return [
    textOf(coverage.cfgId),
    textOf(coverage.functionName),
    textOf(coverage.nodes),
    coverage.converged === true ? "1" : "0",
    coverage.complete === true ? "1" : "0",
  ].join(":");
}

function encodeFactValue(value) {
  if (value === null) {
    return "null";
  }

  switch (typeof value) {
    case "undefined": {
      return "undefined";
    }

    case "bigint": {
      return `bigint:${value.toString()}`;
    }

    case "symbol": {
      return `symbol:${value.description ?? ""}`;
    }

    case "function": {
      return "function";
    }

    case "number": {
      return Object.is(value, -0) ? "number:-0" : `number:${String(value)}`;
    }

    case "string": {
      return `string:${JSON.stringify(value)}`;
    }

    case "boolean": {
      return `boolean:${String(value)}`;
    }

    default: {
      return Array.isArray(value) ? "array" : "object";
    }
  }
}

function textOf(value) {
  if (typeof value === "string") {
    return value;
  }

  return value == null ? "" : String(value);
}

function capturedIdentifierSet(programPath) {
  const identifiers = new Set();

  for (const binding of collectCapturedBindings(programPath)) {
    if (binding?.identifier) {
      identifiers.add(binding.identifier);
    }
  }

  return identifiers;
}

/**
 * 收集引用了 `arguments` 的非箭头函数节点。
 *
 * 箭头函数没有自己的 `arguments`，因此沿父链找到最近的非箭头函数。
 *
 * @param {import("@babel/traverse").NodePath} programPath
 * @returns {Set<object>}
 */
function isReplaceableIdentifier(path) {
  if (!path.isIdentifier()) {
    return false;
  }

  if (!path.isReferencedIdentifier()) {
    return false;
  }

  if (isWritePosition(path)) {
    return false;
  }

  if (isShorthandValue(path)) {
    return false;
  }

  if (isModuleSpecifier(path)) {
    return false;
  }

  return true;
}

function isShorthandValue(path) {
  const parent = path.parentPath;

  return Boolean(
    parent?.isObjectProperty?.() &&
    parent.node.shorthand &&
    parent.node.value === path.node
  );
}

function isModuleSpecifier(path) {
  const parent = path.parentPath;

  return Boolean(
    parent?.isExportSpecifier?.() ||
    parent?.isExportDefaultSpecifier?.() ||
    parent?.isImportSpecifier?.() ||
    parent?.isImportDefaultSpecifier?.() ||
    parent?.isImportNamespaceSpecifier?.()
  );
}

function compareCandidates(left, right) {
  const leftNode = left.path.node;
  const rightNode = right.path.node;

  return (
    (leftNode.start ?? 0) - (rightNode.start ?? 0) ||
    (leftNode.end ?? 0) - (rightNode.end ?? 0) ||
    compareText(leftNode.name ?? "", rightNode.name ?? "")
  );
}

function mergeFactStats(previous, next) {
  if (!previous) {
    return next;
  }

  const reasons = { ...previous.reasons };

  for (const [code, count] of Object.entries(next.reasons ?? {})) {
    reasons[code] = (reasons[code] ?? 0) + count;
  }

  return {
    version: next.version,
    snapshotId: next.snapshotId,
    queries: previous.queries + next.queries,
    cacheHits: previous.cacheHits + next.cacheHits,
    facts: previous.facts + next.facts,
    proven: previous.proven + next.proven,
    unknown: previous.unknown + next.unknown,
    contradicted: previous.contradicted + next.contradicted,
    reasons: Object.fromEntries(
      Object.entries(reasons).sort(([left], [right]) =>
        compareText(left, right)
      )
    ),
  };
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}
