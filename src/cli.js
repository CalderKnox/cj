#!/usr/bin/env node

import { readFileSync } from "node:fs";
import process from "node:process";

import { investigate } from "./insights/insight.js";
import {
  ANALYSIS_IDS,
  analyzeProgram,
  cleanBundle,
  rebuildBundle,
  restoreProgram,
} from "./restore/index.js";
import { deobfuscateAsync } from "./utils/deobfuscate.js";
import {
  assertNoPathCollision,
  readTextFile,
  writeTextFile,
} from "./utils/fs.js";

/**
 * verified 模式（clean / restore）默认的虚拟定时器排空窗口：10 分钟。
 *
 * 库 API 保持引擎默认（`DEFAULT_LIMITS.maxTimerHorizonMs = 1000`）；CLI 作为
 * 交互式入口把窗口放大，避免真实 SDK 的 5 分钟心跳类定时器让等价性永远
 * 停在 `inconclusive`。虚拟时钟跳转不消耗墙钟，回调数仍受
 * `maxTimerCallbacks` / `maxTimerDrainRounds` 约束；预算耗尽仍按截断
 * fail-closed。显式 `--timer-horizon` 覆盖此默认值。
 */
const DEFAULT_TIMER_HORIZON_MS = 600_000;

/** 读取 package.json 的版本号（`--version`）。 */
function readPackageVersion() {
  const manifest = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf-8")
  );

  return manifest.version;
}

export const HELP = `Usage: cj <input.js> [options]

Clean or deobfuscate a JavaScript bundle.

By default runs the one-stop fail-closed clean pipeline: strict rebuild +
closed-runtime equivalence verification (>= 2 replays) + output lint gate.
Use --deobfuscate for the fast, unverified transform.

Options:
  -o, --output <file>       Write result to <file> (default: stdout)
      --deobfuscate         Fast deobfuscation without rebuild/verification
      --source-type <type>  script | module | unambiguous (default: unambiguous)
      --jsx                 Enable the JSX parser plugin
      --typescript          Enable the TypeScript parser plugin
      --compact             Generate compact output
      --decode-strings      Enable heuristic Base64/URL/HTML decoding (implies --deobfuscate)
      --sandbox             Execute decoders in the QuickJS sandbox, including
                            deterministic prelude replay (implies --deobfuscate)
      --sandbox-timeout <ms> Sandbox timeout per call (default: 1000)
      --timer-horizon <ms>  Closed-runtime virtual timer drain horizon for
                            restore/clean modes (default: 600000)
      --max-passes <n>      Maximum merge iterations (default: 10)
      --max-rounds <n>      Maximum whole-pipeline iterations (default: 4; rebuild/restore/clean: 8)
      --rebuild             Side-effect-free whole-program rebuild (fixpoint + audit)
      --restore             Rebuild + closed-runtime equivalence verification
      --clean               One-stop fail-closed clean (default; explicit form).
                            Combine with --sandbox to run the deterministic
                            sandbox pre-pass before rebuild + verification.
      --analyze             Static analysis only: write a JSON model report
      --analyses <list>     Comma-separated analyses for --analyze
                            (${ANALYSIS_IDS.join(", ")}; default: all static)
      --dynamic <file>      Runtime observations JSON for hybrid static/dynamic
                            cross-validation (--analyze only; never executes input)
      --trace <file>        Runtime trace JSON (calls / values / taint) for
                            insight cross-validation; requires --insight
      --cpg                 Emit the fused code property graph JSON
                            (--analyze only)
      --insight             With --analyze: emit the insight engine JSON.
                            With --rebuild/--restore/--clean: attach read-only
                            audit.insight evidence (probes, candidates,
                            contradictions); never changes transformation or
                            equivalence decisions.
      --runtime-trace       Restore/clean only: instrument an in-memory copy,
                            execute it in the closed runtime, and record calls,
                            branches, values and value-flow taint in
                            audit.runtimeTrace
      --fuzz                Restore/clean only: execute the concolic fuzz
                            campaign in the closed runtime and record crashes /
                            coverage in audit.fuzz
      --replays <n>         Replay count per side for --restore/--clean (default 2)
      --reduce              Closed-runtime verified reduction: delete / stub
                            unobserved code, accept only replayed equivalence
      --reduce-candidates <n> Maximum reduction candidates to try (default 48)
      --reduce-rounds <n>     Maximum reduction rounds (default 8)
      --audit <file>        Write the restore/rebuild/clean audit manifest
      --no-strict           Keep a rebuild/restore that failed verification (audited)
  -v, --version             Print the cj version
  -h, --help                Show this help
`;

/**
 * 解析 CLI 参数。不产生任何 IO / 进程退出副作用：
 * 需要帮助时返回 `{ help: true }`，参数错误时抛出异常。
 */
export function parseArgs(argv) {
  const options = {
    parserPlugins: [],
    compact: false,
  };

  let input = null;
  let output = null;

  // 支持 `--option=value`（与 `--option value` 等价）；只拆分长选项，
  // 值里可以继续包含 `=`。
  const tokens = [];

  for (const token of argv) {
    const inline = /^(--[^=]+)=(.*)$/s.exec(token);

    if (inline) {
      tokens.push(inline[1], inline[2]);
    } else {
      tokens.push(token);
    }
  }

  for (let i = 0; i < tokens.length; i++) {
    const arg = tokens[i];

    switch (arg) {
      case "-h":
      case "--help": {
        return { help: true };
      }

      case "-v":
      case "--version": {
        options.version = true;
        break;
      }

      case "-o":
      case "--output": {
        output = requireValue(tokens, ++i, arg, "a file path");
        break;
      }

      case "--source-type": {
        options.sourceType = requireValue(tokens, ++i, arg);
        break;
      }

      case "--jsx":
      case "--typescript": {
        options.parserPlugins.push(arg.slice(2));
        break;
      }

      case "--compact": {
        options.compact = true;
        break;
      }

      case "--decode-strings": {
        options.decodeStrings = true;
        break;
      }

      case "--sandbox": {
        options.sandbox = true;
        break;
      }

      case "--sandbox-timeout": {
        options.sandboxOptions = {
          ...options.sandboxOptions,
          timeoutMs: parsePositiveInteger(tokens, ++i, arg),
        };
        break;
      }

      case "--timer-horizon": {
        options.limits = {
          ...options.limits,
          maxTimerHorizonMs: parsePositiveInteger(tokens, ++i, arg),
        };
        break;
      }

      case "--max-passes": {
        options.maxPasses = parsePositiveInteger(tokens, ++i, arg);
        break;
      }

      case "--max-rounds": {
        options.maxRounds = parsePositiveInteger(tokens, ++i, arg);
        break;
      }

      case "--rebuild":
      case "--restore":
      case "--clean": {
        options[arg.slice(2)] = true;
        break;
      }

      case "--analyze": {
        options.analyze = true;
        break;
      }

      case "--analyses": {
        options.analyses = parseAnalysisList(tokens, ++i, arg);
        break;
      }

      case "--dynamic": {
        options.dynamicFile = requireValue(
          tokens,
          ++i,
          arg,
          "a JSON file path"
        );
        break;
      }

      case "--trace": {
        options.traceFile = requireValue(tokens, ++i, arg, "a JSON file path");
        break;
      }

      case "--cpg": {
        options.cpg = true;
        break;
      }

      case "--insight": {
        options.insight = true;
        break;
      }

      case "--runtime-trace": {
        options.runtimeTrace = true;
        break;
      }

      case "--fuzz": {
        options.fuzz = true;
        break;
      }

      case "--deobfuscate": {
        options.deobfuscate = true;
        break;
      }

      case "--replays": {
        options.replays = parsePositiveInteger(tokens, ++i, arg);
        break;
      }

      case "--reduce": {
        options.reduce = true;
        break;
      }

      case "--reduce-candidates": {
        options.reduction = {
          ...options.reduction,
          maxCandidates: parsePositiveInteger(tokens, ++i, arg),
        };
        break;
      }

      case "--reduce-rounds": {
        options.reduction = {
          ...options.reduction,
          maxRounds: parsePositiveInteger(tokens, ++i, arg),
        };
        break;
      }

      case "--audit": {
        options.audit = requireValue(tokens, ++i, arg, "a file path");
        break;
      }

      case "--no-strict": {
        options.strict = false;
        break;
      }

      default: {
        if (arg.startsWith("-")) {
          throw new Error(`Unknown option: ${arg}`);
        }

        if (input) {
          throw new Error(`Unexpected argument: ${arg}`);
        }
        input = arg;
      }
    }
  }

  if (!input && !options.version) {
    throw new Error("Missing input file");
  }

  validateAnalyzeOptions(options);
  validateModeOptions(options);

  return { input, output, options };
}

/** 校验各模式的互斥关系与语义变换选项的适用范围。 */
function validateModeOptions(options) {
  if (options.audit && options.deobfuscate) {
    throw new Error(
      "--audit requires a verified mode (default clean, --rebuild, --restore or --clean)"
    );
  }

  // 没有显式模式开关时，CLI 默认走 clean；闭环境选项必须按这个默认判断。
  const closedRuntimeMode =
    options.restore ||
    options.clean ||
    (!options.deobfuscate && !options.rebuild && !options.analyze);

  if ((options.runtimeTrace || options.fuzz) && !closedRuntimeMode) {
    throw new Error(
      "--runtime-trace / --fuzz require --restore or --clean (closed runtime)"
    );
  }

  // trace 证据只由 insight 引擎消费；静默忽略会让用户以为已经做了交叉验证。
  if (options.traceFile) {
    if (options.deobfuscate) {
      throw new Error("--trace is not supported on the fast deobfuscate path");
    }

    if (!options.insight) {
      throw new Error("--trace requires --insight");
    }
  }

  if (options.insight && options.deobfuscate) {
    throw new Error("--insight is not supported on the fast deobfuscate path");
  }

  if (options.rebuild && options.restore) {
    throw new Error("--rebuild and --restore are mutually exclusive");
  }

  if (options.clean && (options.rebuild || options.restore)) {
    throw new Error(
      "--clean is mutually exclusive with --rebuild and --restore"
    );
  }

  if (
    options.deobfuscate &&
    (options.rebuild || options.restore || options.clean)
  ) {
    throw new Error(
      "--deobfuscate is mutually exclusive with --rebuild, --restore and --clean"
    );
  }

  if (options.sandbox && (options.rebuild || options.restore)) {
    throw new Error(
      "--sandbox is a semantics-changing option; only supported with --deobfuscate or --clean"
    );
  }

  if (
    options.decodeStrings &&
    (options.clean || options.rebuild || options.restore)
  ) {
    throw new Error(
      "--decode-strings is a semantics-changing option; only supported on the fast deobfuscate path"
    );
  }

  if (options.reduce && (options.rebuild || options.deobfuscate)) {
    throw new Error(
      "--reduce requires the closed-runtime path: use --restore or --clean"
    );
  }

  if (options.reduction && !options.reduce) {
    throw new Error("--reduce-candidates / --reduce-rounds require --reduce");
  }
}

function requireValue(tokens, index, option, what = "a value") {
  const value = tokens[index];

  if (value === undefined || (value.startsWith("-") && value !== "-")) {
    throw new Error(`${option} requires ${what}`);
  }

  return value;
}

function parseAnalysisList(tokens, index, option) {
  const value = requireValue(
    tokens,
    index,
    option,
    "a comma-separated analysis list"
  );

  const analyses = [
    ...new Set(
      value
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean)
    ),
  ];

  if (analyses.length === 0) {
    throw new Error(`${option} requires at least one analysis`);
  }

  const unknown = analyses.filter((entry) => !ANALYSIS_IDS.includes(entry));

  if (unknown.length > 0) {
    throw new Error(
      `${option} has unknown analyses: ${unknown.join(", ")} (expected ${ANALYSIS_IDS.join(", ")})`
    );
  }

  return analyses;
}

/**
 * `--analyze` 是只读模式：只接受影响解析 / 报告的选项，拒绝任何变换或
 * 验证选项，避免用户误以为分析会顺带清洁代码。
 */
function validateAnalyzeOptions(options) {
  if (!options.analyze) {
    if (options.analyses) {
      throw new Error("--analyses requires --analyze");
    }

    if (options.dynamicFile) {
      throw new Error("--dynamic requires --analyze");
    }

    if (options.cpg) {
      throw new Error("--cpg requires --analyze");
    }

    // --insight 也适用于默认 clean（无显式模式开关）。
    if (options.insight && options.deobfuscate) {
      throw new Error(
        "--insight requires --analyze, --rebuild, --restore, or --clean"
      );
    }

    return;
  }

  const unsupported = [
    options.deobfuscate && "--deobfuscate",
    options.rebuild && "--rebuild",
    options.restore && "--restore",
    options.clean && "--clean",
    options.sandbox && "--sandbox",
    options.decodeStrings && "--decode-strings",
    options.sandboxOptions && "--sandbox-timeout",
    options.limits !== undefined && "--timer-horizon",
    options.maxPasses !== undefined && "--max-passes",
    options.maxRounds !== undefined && "--max-rounds",
    options.replays !== undefined && "--replays",
    options.reduce && "--reduce",
    options.reduction && "--reduce-candidates/--reduce-rounds",
    options.audit && "--audit",
    options.strict === false && "--no-strict",
  ].filter(Boolean);

  if (unsupported.length > 0) {
    throw new Error(
      `--analyze cannot be combined with ${unsupported.join(", ")}`
    );
  }
}

function parsePositiveInteger(tokens, index, option) {
  const value = Number(tokens[index]);

  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${option} requires a positive integer`);
  }

  return value;
}

/**
 * CLI 的业务编排：参数解析 -> 读文件 -> 去混淆 -> 写文件 / stdout。
 *
 * 通过注入 stdout / stderr 保持可测试；返回进程退出码，不直接调用
 * `process.exit()`。使用异步入口是为了支持可选的 QuickJS 沙箱。
 *
 * @param {string[]} argv
 * @param {{ stdout?: { write(chunk: string): void }, stderr?: { write(chunk: string): void } }} [io]
 * @returns {Promise<number>} exit code
 */
export async function runCli(argv, io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;

  let parsed;

  try {
    parsed = parseArgs(argv);
  } catch (error) {
    stderr.write(`cj: ${error.message}\n\n${HELP}`);

    return 1;
  }

  if (parsed.help) {
    stdout.write(HELP);

    return 0;
  }

  if (parsed.options?.version) {
    stdout.write(`${readPackageVersion()}\n`);

    return 0;
  }

  const { input, output, options } = parsed;

  try {
    assertNoPathCollision(
      input,
      [output, options.audit],
      [options.traceFile, options.dynamicFile]
    );
  } catch (error) {
    stderr.write(`cj: ${error.message}\n`);

    return 1;
  }

  let code;

  try {
    code = readTextFile(input);
  } catch (error) {
    stderr.write(`cj: cannot read ${input}: ${error.message}\n`);

    return 1;
  }

  if (options.traceFile) {
    try {
      options.trace = JSON.parse(readTextFile(options.traceFile));

      if (
        !options.trace ||
        typeof options.trace !== "object" ||
        Array.isArray(options.trace)
      ) {
        throw new Error("trace must be a JSON object");
      }
    } catch (error) {
      stderr.write(`cj: cannot read ${options.traceFile}: ${error.message}\n`);

      return 1;
    }
  }

  if (options.analyze) {
    return runAnalyzeCli(code, output, options, { stdout, stderr });
  }

  if (options.clean) {
    return runCleanCli(code, input, output, options, { stdout, stderr });
  }

  if (options.restore) {
    return runRestoreCli(code, input, output, options, { stdout, stderr });
  }

  if (options.rebuild) {
    return runRebuildCli(code, input, output, options, { stdout, stderr });
  }

  // 默认入口是 fail-closed 的一站式 clean；只有显式 --deobfuscate（或
  // 只有 deobfuscate 路径支持的 --sandbox / --decode-strings）才走快速路径。
  if (options.deobfuscate || options.sandbox || options.decodeStrings) {
    return runDeobfuscateCli(code, input, output, options, { stdout, stderr });
  }

  return runCleanCli(code, input, output, options, { stdout, stderr });
}

/** JSON 序列化 BigInt 时输出带 `n` 后缀的字符串，而不是抛 TypeError。 */
function jsonReplacer(_key, value) {
  return typeof value === "bigint" ? `${value}n` : value;
}

/**
 * 只读分析入口：输出 `analyzeProgram()` 的稳定 JSON 报告。
 *
 * 不执行输入、不修改 AST；`complete:false` / `truncated:true` 表示分析
 * 置信度，不是 CLI 失败，因此仍返回 0，除非解析或分析本身抛错。
 */
function runAnalyzeCli(code, output, options, io) {
  let dynamic;

  if (options.dynamicFile) {
    try {
      dynamic = JSON.parse(readTextFile(options.dynamicFile));

      if (!dynamic || typeof dynamic !== "object" || Array.isArray(dynamic)) {
        throw new Error("observations must be a JSON object");
      }
    } catch (error) {
      io.stderr.write(
        `cj: cannot read ${options.dynamicFile}: ${error.message}\n`
      );

      return 1;
    }
  }

  const trace = options.trace ?? null;

  let report;

  try {
    report = options.insight
      ? investigate(code, {
          analyses: options.analyses,
          sourceType: options.sourceType ?? "unambiguous",
          parserPlugins: options.parserPlugins,
          dynamic,
          trace,
          insight: { includeReport: options.cpg === true },
        })
      : analyzeProgram(code, {
          analyses: options.analyses,
          sourceType: options.sourceType ?? "unambiguous",
          parserPlugins: options.parserPlugins,
          dynamic,
          cpg: options.cpg,
        });
  } catch (error) {
    io.stderr.write(`cj: ${error.message}\n`);

    return 1;
  }

  let text;

  try {
    text = `${JSON.stringify(report, jsonReplacer, options.compact ? 0 : 2)}\n`;
  } catch (error) {
    io.stderr.write(`cj: cannot serialize analysis report: ${error.message}\n`);

    return 1;
  }

  if (!output) {
    io.stdout.write(text);

    return 0;
  }

  try {
    writeTextFile(output, text);
  } catch (error) {
    io.stderr.write(`cj: cannot write ${output}: ${error.message}\n`);

    return 1;
  }

  return 0;
}

async function runDeobfuscateCli(code, input, output, options, io) {
  let result;

  try {
    result = await deobfuscateAsync(code, { ...options, filename: input });
  } catch (error) {
    io.stderr.write(`cj: ${error.message}\n`);

    return 1;
  }

  if (!output) {
    io.stdout.write(result);

    return 0;
  }

  try {
    writeTextFile(output, result);
  } catch (error) {
    io.stderr.write(`cj: cannot write ${output}: ${error.message}\n`);

    return 1;
  }

  return 0;
}

/**
 * verified 路径的默认 limits：CLI 默认排空 10 分钟虚拟时间，显式
 * `--timer-horizon` 覆盖该值，其余 limits 原样透传。
 */
function verifiedLimits(limits) {
  return { maxTimerHorizonMs: DEFAULT_TIMER_HORIZON_MS, ...limits };
}

/**
 * 还原路径：无副作用重建 + 封闭运行时等价验证，fail-closed。
 *
 * - `status === "verified"`：写输出 / stdout；
 * - `status === "unverified"`（显式 `--no-strict`）：写输出并在 stderr 提示；
 * - `status === "reverted"`：不写输出，返回退出码 1。
 */
async function runRestoreCli(code, input, output, options, io) {
  const {
    restore: _restore,
    rebuild: _rebuild,
    audit: auditPath,
    strict,
    ...rest
  } = options;

  return runVerifiedCli({
    kind: "restore",
    output,
    io,
    auditPath,
    produce: () =>
      restoreProgram(code, {
        ...rest,
        strict: strict ?? true,
        filename: input,
        limits: verifiedLimits(rest.limits),
      }),
  });
}

/**
 * 一站式清洁入口：强制 strict + verify + replays >= 2。
 *
 * `--no-strict` / `--replays 1` 等请求不会被采纳，但会作为
 * `audit.clean.overrides` 出现在审计里，而不是被静默忽略。
 */
async function runCleanCli(code, input, output, options, io) {
  const {
    clean: _clean,
    rebuild: _rebuild,
    restore: _restore,
    audit: auditPath,
    strict,
    verify,
    replays,
    ...rest
  } = options;

  return runVerifiedCli({
    kind: "clean",
    output,
    io,
    auditPath,
    produce: () =>
      cleanBundle(code, {
        ...rest,
        filename: input,
        strict,
        verify,
        replays,
        limits: verifiedLimits(rest.limits),
      }),
  });
}

async function runRebuildCli(code, input, output, options, io) {
  const {
    rebuild: _rebuild,
    restore: _restore,
    audit: auditPath,
    strict,
    ...rest
  } = options;

  return runVerifiedCli({
    kind: "rebuild",
    output,
    io,
    auditPath,
    produce: async () =>
      rebuildBundle(code, {
        ...rest,
        strict: strict ?? true,
        filename: input,
      }),
  });
}

/**
 * 重建 / 还原共用的 fail-closed 输出路径。
 *
 * - `status === "verified"`：写输出 / stdout；
 * - `status === "unverified"`（显式 `--no-strict`）：写输出并在 stderr 提示；
 * - `status === "reverted"`：不写输出，返回退出码 1。
 */
async function runVerifiedCli({ kind, output, io, auditPath, produce }) {
  let result;

  try {
    result = await produce();
  } catch (error) {
    io.stderr.write(`cj: ${error.message}\n`);

    return 1;
  }

  if (auditPath) {
    try {
      writeTextFile(
        auditPath,
        `${JSON.stringify(result.audit, jsonReplacer, 2)}\n`
      );
    } catch (error) {
      io.stderr.write(`cj: cannot write ${auditPath}: ${error.message}\n`);

      return 1;
    }
  }

  if (result.audit.status === "reverted") {
    const { rejection } = result.audit;
    io.stderr.write(
      `cj: ${kind} reverted (${rejection.code}: ${rejection.message}); input is unchanged\n`
    );

    return 1;
  }

  if (result.audit.status === "unverified") {
    io.stderr.write(
      `cj: warning: ${kind} kept an unverified result (${result.audit.rejection.code})\n`
    );
  }

  if (!output) {
    io.stdout.write(result.code);

    return 0;
  }

  try {
    writeTextFile(output, result.code);
  } catch (error) {
    io.stderr.write(`cj: cannot write ${output}: ${error.message}\n`);

    return 1;
  }

  return 0;
}

// 只有作为可执行入口时才运行；被测试 import 时不产生副作用。
if (import.meta.main) {
  process.exitCode = await runCli(process.argv.slice(2));
}
