import { toLiteralNode } from "./literal-node.js";
import { canReplaceWithStringLiteral } from "../statement/directive.js";
import { collectGlobalTaint } from "../../../utils/globals.js";
import { analyzeSandboxCall } from "./decoder-eligibility.js";

/**
 * 在 QuickJS 沙箱中执行“纯函数 + 常量实参”的解码调用。
 *
 * 它用于第 1 阶段内联无法处理的多语句函数（循环 XOR、RC4、自定义编码等）：
 *
 *     function dec(s, k) { ...循环... }
 *     var out = dec("\x10\x1d...", 0x78);   →   var out = "hello";
 *
 * 安全门禁：
 * - 函数绑定已初始化（复用 TDZ / 顺序检查）；
 * - 函数自包含：只引用局部绑定和确定性标准内建；
 * - 无 this / arguments / eval / with / async / generator；
 * - 无全局 / 外部 mutation，无非确定性来源（Math.random / Date 等）；
 * - 实参全部是常量；
 * - 沙箱有超时、内存、结果长度上限。
 */
export function executeDecoderCalls(sandbox, options = {}) {
  const maxSourceLength = options.maxSourceLength ?? sandbox.limits?.maxSourceLength ?? 50_000;

  return {
    name: "execute-decoder-calls",
    visitor: {
      Program: {
        exit(programPath) {
          const candidates = collectSandboxCandidates(programPath, maxSourceLength);
          const cache = new Map();

          for (const { callPath, source } of candidates) {
            if (!callPath.node || callPath.removed) continue;

            let outcome = cache.get(source);
            if (!outcome) {
              outcome = sandbox.evaluate(source);
              cache.set(source, outcome);
            }

            if (!outcome.ok) continue;

            const replacement = toLiteralNode(outcome.value);
            if (!replacement) continue;
            if (!canReplaceWithStringLiteral(callPath, replacement)) continue;

            callPath.replaceWith(replacement);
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
 * @param {import("@babel/traverse").NodePath} programPath
 * @param {number} maxSourceLength
 * @returns {Array<{ callPath: import("@babel/traverse").NodePath, source: string }>}
 */
export function collectSandboxCandidates(programPath, maxSourceLength) {
  const taint = collectGlobalTaint(programPath);
  if (taint.hasDirectEval) return [];

  const candidates = [];

  programPath.traverse({
    CallExpression(callPath) {
      const candidate = analyzeSandboxCall(callPath, taint, maxSourceLength);
      if (candidate) candidates.push(candidate);
    },
  });

  return candidates;
}
