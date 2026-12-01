import { mergeDeclarationAndAssignment } from "../transformer/declaration/index.js";
import { restoreSwitchDispatchers } from "../transformer/control-flow/index.js";
import {
  decodeStringLiterals,
  desugarRegExp,
  foldConstants,
  foldDecoderCalls,
  normalizeLiterals,
  resolveMemberAccess,
} from "../transformer/expression/index.js";
import { inlineSimpleFunctions } from "../transformer/inline/index.js";
import { resolveLiteralTables } from "../transformer/reference/index.js";
import { executeDecoderCalls } from "../transformer/sandbox/execute-decoder.js";
import { convertExpressionsToIf, protectDirectives } from "../transformer/statement/index.js";
import { transformSync } from "./babel.js";

/**
 * 构造默认的去混淆 pass 列表。
 *
 * 顺序说明：
 * 1. 字面量规范化 / 常量折叠：先降低表达式复杂度，为后续查表准备常量键；
 * 2. 已知全局解码调用（atob / URI / fromCharCode）；
 * 3. 字面量对象 / 数组 / 字符串的成员访问解析；
 * 4. RegExp 字面量化；
 * 5. 受限函数内联 / 特化；
 * 6. 表达式语句转 if（逻辑短路 / 三元 → 分支语句）；
 * 7. （可选）启发式字符串解码；
 * 8. 字符串数组 / 对象常量池还原（Program.exit）；
 * 9. （可选）QuickJS 沙箱执行解码调用（Program.exit）；
 * 10. switch dispatcher 还原（Program.exit）；
 * 11. 声明与赋值合并（Program.exit）；
 * 12. directive 保护（Program.exit，必须最后执行）。
 */
export function buildPlugins(options = {}) {
  const plugins = [
    normalizeLiterals(),
    foldConstants(),
    foldDecoderCalls(),
    resolveMemberAccess(),
    desugarRegExp(),
    inlineSimpleFunctions(),
    convertExpressionsToIf(),
  ];

  if (options.decodeStrings) {
    plugins.push(decodeStringLiterals());
  }

  plugins.push(resolveLiteralTables());

  if (options.sandbox) {
    plugins.push(executeDecoderCalls(options.sandbox));
  }

  plugins.push(
    restoreSwitchDispatchers(),
    mergeDeclarationAndAssignment({ maxPasses: options.maxPasses }),
    protectDirectives(),
  );

  return plugins;
}

/**
 * 重复执行整组 pass，直到输出稳定或达到 maxRounds。
 *
 * 每轮都重新 parse / generate，保证后一轮看到前一轮产生的完整 AST。
 */
export function runPipeline(code, options) {
  const {
    sourceType = "unambiguous",
    parserPlugins = [],
    compact = false,
    comments = true,
    maxPasses = 10,
    maxRounds = 4,
    decodeStrings = false,
    filename,
    sourceMaps = false,
    sandbox,
  } = options;

  let current = code;

  for (let round = 0; round < maxRounds; round++) {
    const result = transformSync(current, {
      filename,
      configFile: false,
      babelrc: false,
      sourceType,
      sourceMaps,
      parserOpts: {
        plugins: parserPlugins,
        allowReturnOutsideFunction: true,
      },
      generatorOpts: {
        comments,
        compact,
        retainLines: false,
      },
      plugins: buildPlugins({ maxPasses, decodeStrings, sandbox }),
    });

    if (!result || typeof result.code !== "string") {
      throw new Error("Babel did not produce any output for this input");
    }

    if (result.code === current) return current;

    current = result.code;
  }

  return current;
}

/**
 * 同步去混淆。
 *
 * 安全原因，沙箱执行只能通过 `deobfuscateAsync()` 使用（QuickJS 的 WASM
 * 初始化是异步的）。同步调用时传入 sandbox 会直接报错。
 *
 * @param {string} code
 * @param {object} [options]
 * @param {"script"|"module"|"unambiguous"} [options.sourceType="unambiguous"]
 * @param {string[]} [options.parserPlugins=[]] 例如 ["jsx"] / ["typescript"]
 * @param {boolean} [options.compact=false]
 * @param {boolean} [options.comments=true]
 * @param {number} [options.maxPasses=10] 声明合并 pass 的迭代上限
 * @param {number} [options.maxRounds=4] 整组 pass 的迭代上限
 * @param {boolean} [options.decodeStrings=false] 启用启发式 Base64/URL/HTML 解码
 * @param {string} [options.filename]
 * @returns {string}
 */
export function deobfuscate(code, options = {}) {
  if (options.sandbox) {
    throw new Error(
      "Sandbox execution requires deobfuscateAsync(); the sync API cannot await QuickJS initialization",
    );
  }

  return runPipeline(code, options);
}

/**
 * 异步去混淆（支持 QuickJS 沙箱执行）。
 *
 * @param {string} code
 * @param {object} [options] 与 `deobfuscate` 相同，额外支持：
 * @param {boolean} [options.sandbox=false] 启用 QuickJS 沙箱执行解码调用
 * @param {object} [options.sandboxOptions] 沙箱资源限制
 *   （timeoutMs / memoryLimitBytes / maxStackSizeBytes / maxStringLength）
 * @returns {Promise<string>}
 */
export async function deobfuscateAsync(code, options = {}) {
  if (!options.sandbox) {
    return runPipeline(code, options);
  }

  const { createQuickJSSandbox } = await import("../transformer/sandbox/quickjs.js");
  const sandbox = await createQuickJSSandbox(options.sandboxOptions ?? {});

  return runPipeline(code, { ...options, sandbox });
}
