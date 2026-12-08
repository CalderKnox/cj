import * as t from "@babel/types";

import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
} from "../../../utils/globals.js";
import { canReplaceWithStringLiteral } from "../statement/directive.js";
import { collectClosedExpressionCandidates } from "./closed-expression.js";
import { analyzeSandboxCall } from "./decoder-eligibility.js";
import { analyzeReplayCall } from "./decoder-prelude.js";
import { createHybridAnalysis } from "./hybrid-analysis.js";
import { toLiteralNode } from "./literal-node.js";
import { collectNativeSourceReads } from "./native-source-read.js";

/**
 * @typedef {object} DecoderExecutor
 * @property {{maxSourceLength?: number, maxReplaySourceLength?: number}} [limits] 候选源码的长度预算。
 * @property {(source: string) => {ok: boolean, value?: unknown}} evaluate 同步读取已准备的结果。
 */

/**
 * 在 QuickJS 沙箱中执行“纯函数 + 常量实参”的解码调用。
 *
 * 它用于第 1 阶段内联无法处理的多语句函数（循环 XOR、RC4、自定义编码等）：
 *
 *     function dec(s, k) { ...循环... }
 *     var out = dec("\x10\x1d...", 0x78);   →   var out = "hello";
 *
 * 实参与被调既可以是直接字面量 / 直接函数，也可以由混合数据流分析
 * （到达定义 + 抽象解释 + 符号可达性）证明为常量或常量池条目：
 *
 *     var s = "\x10\x1d...";  var k = 0x78;  var d = dec;
 *     var out = d(s, k);                    →   var out = "hello";
 *     var T = { a: dec };  var out = T.a(s, k);
 *
 * 安全门禁：
 * - 函数绑定已初始化（复用 TDZ / 顺序检查）；
 * - 函数自包含：只引用局部绑定和确定性标准内建；
 * - 无 this / arguments / eval / with / async / generator；
 * - 无全局 / 外部 mutation，无非确定性来源（Math.random / Date 等）；
 * - 实参全部是常量（由语法或混合分析证明）；
 * - 常量池对象不得被属性写入 / 反射改写；
 * - 沙箱有超时、内存、结果长度上限。
 *
 * 同一个 pass 还折叠 JSFuck 一类的“原生函数源码字符”读取：
 *
 *     ([].fill + [])[3]   →   "c"
 *
 * 以及在封闭沙箱中求值“封闭纯表达式”（不含自由标识符、没有副作用）：
 *
 *     "aGVsbG8=".split("").reverse().join("")
 *     atob("aGVsbG8=".replace("GVs", "GVs"))
 *
 * 原生源码读取的候选识别在 `native-source-read.js`；封闭表达式的候选识别
 * 在 `closed-expression.js`。三类候选共用同一次 `Program.exit` 收集，
 * 保证预扫描与真实 pass 看到同一份替换前 AST，缓存键逐字节一致。
 *
 * @param {DecoderExecutor} sandbox
 */
export function executeDecoderCalls(sandbox, options = {}) {
  const maxSourceLength =
    options.maxSourceLength ?? sandbox.limits?.maxSourceLength ?? 50_000;
  const dynamicEval = options.dynamicEval !== false;
  const expressionStats = options.expressionStats ?? null;

  return {
    name: "execute-decoder-calls",
    visitor: {
      Program: {
        exit(programPath) {
          if (expressionStats) {
            expressionStats.rounds += 1;
          }

          const candidates = collectSandboxCandidates(
            programPath,
            maxSourceLength,
            sandbox.limits?.maxReplaySourceLength ?? maxSourceLength,
            { dynamicEval }
          );

          if (typeof options.onSources === "function") {
            options.onSources(candidates);
          }

          if (expressionStats) {
            expressionStats.candidates += candidates.filter(
              (candidate) => candidate.category === "expression"
            ).length;
          }

          applySandboxCandidates(candidates, sandbox, expressionStats);
        },
      },
    },
  };
}

/** 封闭表达式先替换（它是被调 / 实参的读取点），解码调用最后替换。 */
const CATEGORY_ORDER = new Map([
  ["expression", 0],
  ["native-source", 1],
  ["decoder", 2],
]);

/** @param {DecoderExecutor} sandbox */
function applySandboxCandidates(candidates, sandbox, stats) {
  const cache = new Map();
  const ordered = [...candidates].sort(
    (left, right) => categoryOrder(left) - categoryOrder(right)
  );

  for (const candidate of ordered) {
    const target = candidate.callPath ?? candidate.nodePath;

    if (!target?.node || target.removed) {
      continue;
    }

    const isExpression = candidate.category === "expression";
    let outcome = cache.get(candidate.source);

    if (!outcome) {
      outcome = sandbox.evaluate(candidate.source);
      cache.set(candidate.source, outcome);
    }

    if (!outcome.ok) {
      if (isExpression && stats) {
        stats.failed += 1;
      }

      continue;
    }

    const replacement = toLiteralNode(outcome.value);

    if (!replacement) {
      if (isExpression && stats) {
        stats.refused += 1;
      }

      continue;
    }

    // 原生源码读取只产生单字符；其它形状不替换，避免误折叠。
    if (
      candidate.category === "native-source" &&
      (!t.isStringLiteral(replacement) || replacement.value.length !== 1)
    ) {
      continue;
    }

    if (!canReplaceWithStringLiteral(target, replacement)) {
      if (isExpression && stats) {
        stats.refused += 1;
      }

      continue;
    }

    target.replaceWith(replacement);

    if (isExpression && stats) {
      stats.replaced += 1;
    }
  }
}

function categoryOrder(candidate) {
  return CATEGORY_ORDER.get(candidate.category) ?? CATEGORY_ORDER.size;
}

/**
 * 收集当前 AST 中所有可交给沙箱执行的候选。
 *
 * 异步编排层（`deobfuscateAsync`）会在同步 Babel pass 之前先用它做一次
 * 预扫描，把候选源码交给 `sandbox.prepare()`；真正的 pass 再用同一组
 * 判定逻辑读取预计算结果。
 *
 * 候选顺序固定为原生源码读取 → 解码调用 → 封闭表达式，且全部从同一份
 * 替换前 AST 生成；封闭表达式会跳过原生源码读取的子树，避免同一节点被
 * 两个候选重复替换。
 *
 * 混合分析器只在遇到字面量以外的候选时才惰性创建；因此普通“纯函数 +
 * 直接字面量”调用不会承担 CFG / 数据流的构建成本。
 *
 * @param {import("@babel/traverse").NodePath} programPath
 * @param {number} maxSourceLength
 * @param {number} [replayMaxSourceLength]
 * @param {{ dynamicEval?: boolean }} [options]
 * @returns {Array<{
 *   callPath?: import("@babel/traverse").NodePath,
 *   nodePath?: import("@babel/traverse").NodePath,
 *   source: string,
 *   kind: "direct" | "replay",
 *   category: "decoder" | "native-source" | "expression",
 * }>}
 */
export function collectSandboxCandidates(
  programPath,
  maxSourceLength,
  replayMaxSourceLength = maxSourceLength,
  options = {}
) {
  const taint = collectGlobalTaint(programPath);

  if (taint.hasDirectEval) {
    return [];
  }

  // 每个 Program 只收集一次；所有候选共用同一份全局别名证据。
  const memberWrites = collectGlobalMemberWrites(programPath);

  let analysis;

  const getAnalysis = () => {
    if (analysis === undefined) {
      analysis = createHybridAnalysis(programPath);
    }

    return analysis;
  };

  const candidates = [];

  // 原生源码读取先收集：替换后祖先调用节点仍然有效，反之会让它们脱离
  // AST；两阶段都从同一份替换前 AST 生成源码，缓存键保持一致。
  const nativeReads = collectNativeSourceReads(
    programPath,
    taint,
    maxSourceLength
  );

  for (const read of nativeReads) {
    candidates.push({ ...read, category: "native-source" });
  }

  programPath.traverse({
    CallExpression(callPath) {
      const direct = analyzeSandboxCall(
        callPath,
        taint,
        maxSourceLength,
        getAnalysis,
        memberWrites
      );

      if (direct) {
        candidates.push({ ...direct, kind: "direct", category: "decoder" });

        return;
      }

      const replay = analyzeReplayCall(
        callPath,
        taint,
        memberWrites,
        getAnalysis,
        replayMaxSourceLength
      );

      if (replay) {
        candidates.push({ ...replay, kind: "replay", category: "decoder" });
      }
    },
  });

  if (options.dynamicEval !== false) {
    // 原生源码读取的整个表达式祖先链都保留给 native-source 候选：否则外层
    // 封闭表达式会连带替换同一子树，让后续 native-source 替换落在已脱离的
    // 路径上。
    const reservedNodes = new Set();

    for (const read of nativeReads) {
      reservedNodes.add(read.nodePath?.node);

      let parent = read.nodePath?.parentPath;

      while (parent?.isExpression?.()) {
        reservedNodes.add(parent.node);
        parent = parent.parentPath;
      }
    }

    reservedNodes.delete(undefined);

    candidates.push(
      ...collectClosedExpressionCandidates(programPath, {
        taint,
        memberWrites,
        reservedNodes,
        maxSourceLength,
      })
    );
  }

  // 候选列表同样有上界：不可信输入可以包含任意多个调用点，而每个候选
  // 都会驱动一次（或两次）VM 执行。超出部分按遍历顺序丢弃，优先级最低的
  // 封闭表达式位于末尾。
  const maxCandidates =
    Number.isInteger(options.maxCandidates) && options.maxCandidates > 0
      ? options.maxCandidates
      : 512;

  return candidates.length > maxCandidates
    ? candidates.slice(0, maxCandidates)
    : candidates;
}
