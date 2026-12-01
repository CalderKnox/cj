#!/usr/bin/env node

import process from "node:process";

import { deobfuscateAsync } from "./utils/deobfuscate.js";
import { readTextFile, writeTextFile } from "./utils/fs.js";

export const HELP = `Usage: cj <input.js> [options]

Deobfuscate a JavaScript bundle with Babel.

Options:
  -o, --output <file>       Write result to <file> (default: stdout)
      --source-type <type>  script | module | unambiguous (default: unambiguous)
      --jsx                 Enable the JSX parser plugin
      --typescript          Enable the TypeScript parser plugin
      --compact             Generate compact output
      --decode-strings      Enable heuristic Base64/URL/HTML decoding
      --sandbox             Execute decoders in the QuickJS sandbox
      --sandbox-timeout <ms> Sandbox timeout per call (default: 1000)
      --max-passes <n>      Maximum merge iterations (default: 10)
      --max-rounds <n>      Maximum whole-pipeline iterations (default: 4)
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

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    switch (arg) {
      case "-h":
      case "--help":
        return { help: true };

      case "-o":
      case "--output":
        output = argv[++i];
        if (!output) throw new Error(`${arg} requires a file path`);
        break;

      case "--source-type":
        options.sourceType = argv[++i];
        if (!options.sourceType) {
          throw new Error("--source-type requires a value");
        }
        break;

      case "--jsx":
        options.parserPlugins.push("jsx");
        break;

      case "--typescript":
        options.parserPlugins.push("typescript");
        break;

      case "--compact":
        options.compact = true;
        break;

      case "--decode-strings":
        options.decodeStrings = true;
        break;

      case "--sandbox":
        options.sandbox = true;
        break;

      case "--sandbox-timeout": {
        const value = Number(argv[++i]);
        if (!Number.isInteger(value) || value <= 0) {
          throw new Error("--sandbox-timeout requires a positive integer");
        }
        options.sandboxOptions = { ...options.sandboxOptions, timeoutMs: value };
        break;
      }

      case "--max-passes": {
        const value = Number(argv[++i]);
        if (!Number.isInteger(value) || value <= 0) {
          throw new Error("--max-passes requires a positive integer");
        }
        options.maxPasses = value;
        break;
      }

      case "--max-rounds": {
        const value = Number(argv[++i]);
        if (!Number.isInteger(value) || value <= 0) {
          throw new Error("--max-rounds requires a positive integer");
        }
        options.maxRounds = value;
        break;
      }

      default:
        if (arg.startsWith("-")) {
          throw new Error(`Unknown option: ${arg}`);
        }
        if (input) throw new Error(`Unexpected argument: ${arg}`);
        input = arg;
    }
  }

  if (!input) throw new Error("Missing input file");

  return { input, output, options };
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

  const { input, output, options } = parsed;

  let code;
  try {
    code = readTextFile(input);
  } catch (error) {
    stderr.write(`cj: cannot read ${input}: ${error.message}\n`);
    return 1;
  }

  let result;
  try {
    result = await deobfuscateAsync(code, { ...options, filename: input });
  } catch (error) {
    stderr.write(`cj: ${error.message}\n`);
    return 1;
  }

  if (!output) {
    stdout.write(result);
    return 0;
  }

  try {
    writeTextFile(output, result);
  } catch (error) {
    stderr.write(`cj: cannot write ${output}: ${error.message}\n`);
    return 1;
  }

  return 0;
}

// 只有作为可执行入口时才运行；被测试 import 时不产生副作用。
if (import.meta.main) {
  process.exitCode = await runCli(process.argv.slice(2));
}
