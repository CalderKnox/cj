import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
  isGlobalObjectAliasRisk,
} from "../../../utils/globals.js";
import { isAlive } from "../../../utils/path.js";
import { refuse } from "../../model/stats.js";
import { createAnalysisFacts, FACT_RESULTS } from "../analysis/facts.js";
import { canReplaceWithStringLiteral } from "../statement/directive.js";
import { collectCapturedBindings } from "./captured-bindings.js";
import { toLiteralNode } from "./literal-node.js";

const DEFAULT_MAX_REPLACEMENTS = 256;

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
      "直接 eval / with 使传播不可靠"
    );

    return result(stats, 0, 0);
  }

  programPath.scope.crawl();

  const astVersion = stats?.scalarAstVersion ?? 0;
  const facts = createAnalysisFacts(programPath, {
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

  programPath.traverse({
    ReferencedIdentifier(path) {
      if (candidates.length >= maxReplacements) {
        budgetExceeded = true;

        return;
      }

      if (!isReplaceableIdentifier(path)) {
        return;
      }

      if (isGlobalObjectAliasRisk(path, memberWrites)) {
        record(
          stats,
          "scalar-global-alias",
          "scalar",
          "脚本顶层绑定可能被成员写入改写"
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
            "arguments 可能按索引别名参数绑定"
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
            true
          );

          return;
        }

        candidates.push({ path, fact });

        return;
      }

      record(
        stats,
        `scalar-${fact.reasonCode ?? "not-proven"}`,
        "scalar",
        fact.reason ?? "当前快照无法证明该读取点是常量",
        Boolean(binding && captured.has(binding.identifier))
      );
    },
  });

  if (budgetExceeded) {
    record(
      stats,
      "scalar-replacement-budget",
      "scalar",
      `候选超过 ${maxReplacements} 个，剩余候选留给下一轮`
    );
  }

  candidates.sort(compareCandidates);

  const committed = [];
  let replacements = 0;

  for (const candidate of candidates) {
    if (!isAlive(candidate.path)) {
      continue;
    }

    if (overlapsAny(candidate.path.node, committed)) {
      record(
        stats,
        "scalar-overlapping-candidate",
        "scalar",
        "候选与其他已提交改写重叠，留给下一轮重新分析"
      );

      continue;
    }

    const literal = toLiteralNode(candidate.fact.value);

    if (!literal) {
      record(
        stats,
        "scalar-unrepresentable",
        "scalar",
        "常量无法用 AST 字面量安全表示"
      );

      continue;
    }

    if (!canReplaceWithStringLiteral(candidate.path, literal)) {
      record(
        stats,
        "scalar-string-literal",
        "scalar",
        "替换会暴露 directive / 字符串字面量语义"
      );

      continue;
    }

    candidate.path.replaceWith(literal);
    committed.push(candidate.path.node);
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

function record(stats, code, category, reason, capturedHere = false) {
  if (!stats) {
    return;
  }

  if (capturedHere) {
    refuse(stats, "scalar-closure-write", category, "闭包捕获使绑定值不可证明");

    return;
  }

  refuse(stats, code, category, reason);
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
function collectArgumentsFunctions(programPath) {
  const functions = new Set();

  programPath.traverse({
    ReferencedIdentifier(path) {
      if (path.node.name !== "arguments") {
        return;
      }

      const owner = argumentsOwner(path.getFunctionParent());

      if (owner) {
        functions.add(owner);
      }
    },
  });

  return functions;
}

/**
 * @param {import("@babel/traverse").NodePath | null | undefined} functionPath
 * @returns {object | null}
 */
function argumentsOwner(functionPath = null) {
  let current = functionPath;

  while (current?.isArrowFunctionExpression?.()) {
    current = current.getFunctionParent?.() ?? null;
  }

  return current?.isFunction?.() ? current.node : null;
}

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

function isWritePosition(path) {
  const parent = path.parentPath;

  if (!parent?.node) {
    return false;
  }

  if (parent.isAssignmentExpression() && parent.node.left === path.node) {
    return true;
  }

  if (parent.isUpdateExpression() && parent.node.argument === path.node) {
    return true;
  }

  if (
    parent.isUnaryExpression({ operator: "delete" }) &&
    parent.node.argument === path.node
  ) {
    return true;
  }

  if (
    (parent.isForInStatement() || parent.isForOfStatement()) &&
    parent.node.left === path.node
  ) {
    return true;
  }

  return false;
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

function overlapsAny(node, committed) {
  if (!node || node.start == null || node.end == null) {
    return false;
  }

  return committed.some(
    (other) =>
      other?.start != null &&
      other?.end != null &&
      node.start < other.end &&
      other.start < node.end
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
