import * as t from "@babel/types";

import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
} from "../../../utils/globals.js";
import { canReplaceWithStringLiteral } from "../statement/directive.js";
import { analyzeSandboxCall } from "./decoder-eligibility.js";
import { analyzeReplayCall } from "./decoder-prelude.js";
import { createHybridAnalysis } from "./hybrid-analysis.js";
import { toLiteralNode } from "./literal-node.js";
import { collectNativeSourceReads } from "./native-source-read.js";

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
 * 候选识别在 `native-source-read.js`；原型改写或动态作用域会整体禁用。
 */
export function executeDecoderCalls(sandbox, options = {}) {
  const maxSourceLength =
    options.maxSourceLength ?? sandbox.limits?.maxSourceLength ?? 50_000;

  return {
    name: "execute-decoder-calls",
    visitor: {
      Program: {
        exit(programPath) {
          const candidates = collectSandboxCandidates(
            programPath,
            maxSourceLength,
            sandbox.limits?.maxReplaySourceLength ?? maxSourceLength
          );

          if (typeof options.onSources === "function") {
            options.onSources(candidates);
          }

          const cache = new Map();

          for (const candidate of candidates) {
            const target = candidate.callPath ?? candidate.nodePath;

            if (!target?.node || target.removed) {
              continue;
            }

            let outcome = cache.get(candidate.source);

            if (!outcome) {
              outcome = sandbox.evaluate(candidate.source);
              cache.set(candidate.source, outcome);
            }

            if (!outcome.ok) {
              continue;
            }

            const replacement = toLiteralNode(outcome.value);

            if (!replacement) {
              continue;
            }

            // 原生源码读取只产生单字符；其它形状不替换，避免误折叠。
            if (
              candidate.nodePath &&
              (!t.isStringLiteral(replacement) ||
                replacement.value.length !== 1)
            ) {
              continue;
            }

            if (!canReplaceWithStringLiteral(target, replacement)) {
              continue;
            }

            target.replaceWith(replacement);
          }
        },
      },
    },
  };
}

/**
 * 收集当前 AST 中所有可交给沙箱执行的调用。
 *
 * 异步编排层（`deobfuscateAsync`）会在同步 Babel pass 之前先用它做一次
 * 预扫描，把候选源码交给 `sandbox.prepare()`；真正的 pass 再用同一组
 * 判定逻辑读取预计算结果。
 *
 * 混合分析器只在遇到字面量以外的候选时才惰性创建；因此普通“纯函数 +
 * 直接字面量”调用不会承担 CFG / 数据流的构建成本。
 *
 * @param {import("@babel/traverse").NodePath} programPath
 * @param {number} maxSourceLength
 * @param {number} [replayMaxSourceLength]
 * @returns {Array<{ callPath: import("@babel/traverse").NodePath, source: string, kind: "direct" | "replay" }>}
 */
export function collectSandboxCandidates(
  programPath,
  maxSourceLength,
  replayMaxSourceLength = maxSourceLength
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
  for (const read of collectNativeSourceReads(
    programPath,
    taint,
    maxSourceLength
  )) {
    candidates.push(read);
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
        candidates.push({ ...direct, kind: "direct" });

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
        candidates.push({ ...replay, kind: "replay" });
      }
    },
  });

  return candidates;
}
