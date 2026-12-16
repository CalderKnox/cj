import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
} from "@cj/core/utils/globals.js";

import type { ConstantAnalysis } from "../inline/constant-arguments.js";
import { canReplaceWithStringLiteral } from "../statement/directive.js";
import { hasUnsafeGlobalComputedWrite } from "./closed-expression-safety.js";
import { collectDynamicConstantCandidates } from "./closed-expression.js";
import { analyzeSandboxCall } from "./decoder-eligibility.js";
import { analyzeReplayCall } from "./decoder-prelude.js";
import type { DecoderTaint } from "./decoder-safety-constants.js";
import { createHybridAnalysis } from "./hybrid-analysis.js";
import { toLiteralNode } from "./literal-node.js";
import type { LiteralValue } from "./literal-node.js";
import { collectNativeSourceReads } from "./native-source-read.js";
import type { DecoderAnalysis } from "./resolve-decoder.js";

/**
 * 沙箱执行器的可注入接口。
 *
 * - `limits`：候选源码的长度预算；
 * - `evaluate`：同步读取已准备的结果。
 */
interface DecoderExecutor {
  readonly limits?: {
    readonly maxSourceLength?: number;
    readonly maxReplaySourceLength?: number;
  };
  readonly evaluate: (source: string) => SandboxOutcome;
}

interface SandboxOutcome {
  readonly ok: boolean;
  readonly value?: LiteralValue;
}

/** 表达式证据桶：封闭表达式沿用顶层计数，动态常量使用独立子桶。 */
interface ExpressionCounter {
  candidates: number;
  replaced: number;
  failed: number;
  refused: number;
}

interface ExpressionStats extends ExpressionCounter {
  rounds: number;
  dynamicConstants?: ExpressionCounter | null;
}

const SANDBOX_CATEGORIES = Object.freeze([
  "decoder",
  "native-source",
  "expression",
  "dynamic-constant",
] as const);

type SandboxCategory = (typeof SANDBOX_CATEGORIES)[number];

interface SandboxCandidate {
  readonly callPath?: NodePath;
  readonly nodePath?: NodePath;
  readonly source: string;
  readonly kind: "direct" | "replay";
  readonly category: SandboxCategory;
}

interface ExecuteDecoderOptions {
  readonly maxSourceLength?: number;
  readonly dynamicEval?: boolean;
  readonly dynamicConstants?: boolean;
  readonly expressionStats?: ExpressionStats | null;
  readonly maxCandidates?: number;
  readonly onSources?: (candidates: SandboxCandidate[]) => void;
}

interface CollectSandboxCandidatesOptions {
  readonly dynamicEval?: boolean;
  readonly dynamicConstants?: boolean;
  readonly maxCandidates?: number;
}

type SandboxAnalysis = ConstantAnalysis & DecoderAnalysis;

interface DecoderSandboxTaint extends DecoderTaint {
  readonly tainted: Set<string>;
  readonly prototypeTainted: Set<string>;
  readonly unobservableWrites: readonly (number | null | undefined)[];
  readonly hasDirectEval: boolean;
}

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
 * 原生源码读取的候选识别在 `native-source-read.ts`；封闭表达式的候选识别
 * 在 `closed-expression.js`。三类候选共用同一次 `Program.exit` 收集，
 * 保证预扫描与真实 pass 看到同一份替换前 AST，缓存键逐字节一致。
 */
export function executeDecoderCalls(
  sandbox: DecoderExecutor,
  options: ExecuteDecoderOptions = {}
) {
  const maxSourceLength =
    options.maxSourceLength ?? sandbox.limits?.maxSourceLength ?? 50_000;
  const dynamicEval = options.dynamicEval !== false;
  const dynamicConstants = options.dynamicConstants !== false;
  const expressionStats = options.expressionStats ?? null;

  return {
    name: "execute-decoder-calls",
    visitor: {
      Program: {
        exit(programPath: NodePath<t.Program>) {
          if (expressionStats) {
            expressionStats.rounds += 1;
          }

          const candidates = collectSandboxCandidates(
            programPath,
            maxSourceLength,
            sandbox.limits?.maxReplaySourceLength ?? maxSourceLength,
            {
              dynamicConstants,
              dynamicEval,
              maxCandidates: options.maxCandidates,
            }
          );

          if (typeof options.onSources === "function") {
            options.onSources(candidates);
          }

          if (expressionStats) {
            for (const candidate of candidates) {
              if (candidate.category === "expression") {
                expressionStats.candidates += 1;
              } else if (candidate.category === "dynamic-constant") {
                const counters = expressionStats.dynamicConstants;

                if (counters) {
                  counters.candidates += 1;
                }
              }
            }
          }

          applySandboxCandidates(candidates, sandbox, expressionStats);
        },
      },
    },
  };
}

/** 封闭 / 动态常量表达式先替换（它们是被调 / 实参的读取点），解码调用最后替换。 */
const CATEGORY_ORDER: ReadonlyMap<string, number> = new Map([
  ["dynamic-constant", 0],
  ["expression", 0],
  ["native-source", 1],
  ["decoder", 2],
]);

function applySandboxCandidates(
  candidates: readonly SandboxCandidate[],
  sandbox: DecoderExecutor,
  stats: ExpressionStats | null
) {
  const cache = new Map<string, SandboxOutcome>();
  const ordered = [...candidates].sort(
    (left, right) => categoryOrder(left) - categoryOrder(right)
  );

  for (const candidate of ordered) {
    const target = candidate.callPath ?? candidate.nodePath;

    if (!target?.node || target.removed) {
      continue;
    }

    const counters = expressionCounters(stats, candidate.category);
    let outcome = cache.get(candidate.source);

    if (!outcome) {
      outcome = sandbox.evaluate(candidate.source);
      cache.set(candidate.source, outcome);
    }

    if (!outcome.ok) {
      if (counters) {
        counters.failed += 1;
      }

      continue;
    }

    const replacement = toLiteralNode(outcome.value);

    if (!replacement) {
      if (counters) {
        counters.refused += 1;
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
      if (counters) {
        counters.refused += 1;
      }

      continue;
    }

    target.replaceWith(replacement);

    if (counters) {
      counters.replaced += 1;
    }
  }
}

/**
 * 表达式类候选的统计桶：封闭表达式沿用顶层计数；动态常量使用独立桶，
 * 便于审计区分“闭世界”与“常量环境”两条路径。
 */
function expressionCounters(stats: ExpressionStats | null, category: string) {
  if (!stats) {
    return null;
  }

  if (category === "expression") {
    return stats;
  }

  if (category === "dynamic-constant") {
    return stats.dynamicConstants ?? null;
  }

  return null;
}

function categoryOrder(candidate: { readonly category: string }) {
  return CATEGORY_ORDER.get(candidate.category) ?? CATEGORY_ORDER.size;
}

/**
 * 收集当前 AST 中所有可交给沙箱执行的候选。
 *
 * 异步编排层（`deobfuscateAsync`）会在同步 Babel pass 之前先用它做一次
 * 预扫描，把候选源码交给 `sandbox.prepare()`；真正的 pass 再用同一组
 * 判定逻辑读取预计算结果。
 *
 * 候选顺序固定为原生源码读取 → 解码调用 → 表达式（封闭 / 动态常量），
 * 且全部从同一份替换前 AST 生成；表达式候选会跳过原生源码读取的子树，
 * 避免同一节点被两个候选重复替换。
 *
 * 混合分析器只在遇到字面量以外的候选时才惰性创建；因此普通“纯函数 +
 * 直接字面量”调用不会承担 CFG / 数据流的构建成本。动态常量类别额外用
 * 同一混合分析解析自由标识符，且每个读取点只解析一次、总次数有预算。
 */
export function collectSandboxCandidates(
  programPath: NodePath<t.Program>,
  maxSourceLength: number,
  replayMaxSourceLength = maxSourceLength,
  options: CollectSandboxCandidatesOptions = {}
) {
  // Program.exit 可能跟在结构还原 pass 之后；先刷新绑定信息，避免用陈旧
  // 作用域收集 taint / 成员写 / 解码器依赖证据。
  programPath.scope.crawl();

  const taint = collectGlobalTaint(programPath);

  if (taint.hasDirectEval || taint.hasDynamicCode || taint.hasWith) {
    return [];
  }

  // 计算键改写内建全局对象无法由静态 taint / 成员名集合命名，沙箱干净
  // realm 会与宿主分叉；这里与封闭表达式一致地整体拒绝候选。
  if (hasUnsafeGlobalComputedWrite(programPath)) {
    return [];
  }

  // 每个 Program 只收集一次；所有候选共用同一份全局别名证据。
  const memberWrites = collectGlobalMemberWrites(programPath);

  // 解码沙箱门禁消费可变的成员集合接口；这里复制只读证据中的集合，
  // 成员关系完全一致，避免把只读视图泄漏给下游。
  const sandboxTaint: DecoderSandboxTaint = {
    tainted: new Set(taint.tainted),
    prototypeTainted: new Set(taint.prototypeTainted),
    hasDirectEval: taint.hasDirectEval,
    hasDynamicCode: taint.hasDynamicCode,
    hasWith: taint.hasWith,
    unobservableWrites: taint.unobservableWrites,
  };

  let analysis: SandboxAnalysis | null | undefined;

  const getAnalysis = () => {
    if (analysis === undefined) {
      // SAFETY: createHybridAnalysis() exposes the documented resolver surface.
      analysis = createHybridAnalysis(programPath, {
        memberWrites,
      }) as SandboxAnalysis;
    }

    return analysis ?? null;
  };

  const candidates: SandboxCandidate[] = [];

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
    CallExpression(callPath: NodePath<t.CallExpression>) {
      const direct = analyzeSandboxCall(
        callPath,
        sandboxTaint,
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
        sandboxTaint,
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
    const reservedNodes = new Set<t.Node>();

    for (const read of nativeReads) {
      if (read.nodePath.node) {
        reservedNodes.add(read.nodePath.node);
      }

      let parent: NodePath | null = read.nodePath.parentPath;

      while (parent?.isExpression?.()) {
        if (parent.node) {
          reservedNodes.add(parent.node);
        }

        parent = parent.parentPath;
      }
    }

    // 动态常量类别：自由标识符必须由混合分析证明为可字面量化常量。
    // 全局别名 / 只读全局 / 动态代码 / arguments 别名等策略都在解析器
    // （hybrid-analysis.resolveIdentifier）内统一执行，调用方只负责接线。
    const resolveBinding =
      options.dynamicConstants === false
        ? null
        : (identifierPath: NodePath) =>
            getAnalysis()?.resolveConstant(identifierPath) ?? null;

    candidates.push(
      ...collectDynamicConstantCandidates(programPath, {
        taint,
        memberWrites,
        reservedNodes,
        maxSourceLength,
        resolveBinding: resolveBinding ?? undefined,
      })
    );
  }

  // 候选列表同样有上界：不可信输入可以包含任意多个调用点，而每个候选
  // 都会驱动一次（或两次）VM 执行。超出部分按遍历顺序丢弃，优先级最低的
  // 表达式候选位于末尾。
  const configuredLimit = options.maxCandidates;
  const maxCandidates =
    typeof configuredLimit === "number" &&
    Number.isInteger(configuredLimit) &&
    configuredLimit > 0
      ? configuredLimit
      : 512;

  return candidates.length > maxCandidates
    ? candidates.slice(0, maxCandidates)
    : candidates;
}
