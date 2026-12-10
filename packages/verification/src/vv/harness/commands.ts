import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { performance } from "node:perf_hooks";

import type { JsonSerializable } from "@cj/engine/hash.js";

const require = createRequire(import.meta.url);

type JsonRecord = Record<string, JsonSerializable>;

/** 运行命令的最小上下文：仅读取工作目录。 */
export interface CommandContext {
  readonly cwd?: string;
}

/** `runNodeBin` 的可选执行参数。 */
export interface RunNodeBinOptions {
  readonly cwd?: string;
  readonly timeoutMs?: number;
}

/** `runNodeBin` 的统一结果；失败不抛错，交由 lane 判定。 */
export interface CommandResult {
  ok: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
  error: { code: string; message: string } | null;
  durationMs: number;
}

/** 解析 npm 包的 bin 入口（兼容 pnpm 的深层 node_modules 布局）。 */
export function resolvePackageBin(name: string) {
  const packagePath = require.resolve(`${name}/package.json`);
  const parsed: unknown = JSON.parse(fs.readFileSync(packagePath, "utf-8"));
  const packageJson = isRecord(parsed) ? parsed : {};
  const binEntry = packageJson.bin;

  let bin: unknown;

  if (typeof binEntry === "string") {
    bin = binEntry;
  } else if (isRecord(binEntry)) {
    bin = binEntry[name] ?? firstString(Object.values(binEntry));
  }

  if (typeof bin !== "string" || bin === "") {
    throw new Error(`Package ${name} has no bin entry`);
  }

  return path.resolve(path.dirname(packagePath), bin);
}

/**
 * 用当前 Node 进程启动一个 npm bin，避免直接依赖可执行位 / shebang。
 * 返回统一的命令结果；不抛错，交给 lane 决定 pass/fail。
 */
export function runNodeBin(
  ctx: CommandContext,
  name: string,
  args: readonly string[],
  options: RunNodeBinOptions = {}
) {
  const started = performance.now();

  let bin: string;

  try {
    bin = resolvePackageBin(name);
  } catch (error) {
    const failure: CommandResult = {
      ok: false,
      status: null,
      stdout: "",
      stderr: "",
      error: { code: "bin-not-found", message: errorMessage(error) },
      durationMs: 0,
    };

    return failure;
  }

  const result = spawnSync(process.execPath, [bin, ...args], {
    cwd: options.cwd ?? ctx.cwd,
    encoding: "utf-8",
    timeout: options.timeoutMs ?? 60_000,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, CI: "1", FORCE_COLOR: "0", NO_COLOR: "1" },
  });

  const commandResult: CommandResult = {
    ok: !result.error && result.status === 0,
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error
      ? {
          code: spawnErrorCode(result.error),
          message: result.error.message,
        }
      : null,
    durationMs: Math.round((performance.now() - started) * 1000) / 1000,
  };

  return commandResult;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstString(values: readonly unknown[]) {
  return values.find(
    (value): value is string => typeof value === "string" && value !== ""
  );
}

function spawnErrorCode(error: Error) {
  return "code" in error && typeof error.code === "string"
    ? error.code
    : "spawn-error";
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
