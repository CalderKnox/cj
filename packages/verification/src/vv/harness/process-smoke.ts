/* oxlint-disable landmines/no-explicit-return-types -- process smoke contracts pin explicit spawn evidence */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

/** 真实子进程 smoke 选项。 */
export interface ProcessSmokeOptions {
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly env?: Readonly<Record<string, string>>;
}

/** 真实子进程 smoke 结果。 */
export interface ProcessSmokeResult {
  readonly ok: boolean;
  readonly script: string;
  readonly args: readonly string[];
  readonly status: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly error: string | null;
}

/** 运行 Node 脚本做真实进程级 smoke；缺失脚本 / 超时 / 非零退出都失败。 */
export function runNodeScriptSmoke(
  script: string,
  args: readonly string[] = [],
  options: ProcessSmokeOptions = {}
): ProcessSmokeResult {
  const resolved = path.resolve(options.cwd ?? process.cwd(), script);
  const base = {
    script: resolved,
    args,
    status: null,
    signal: null,
    timedOut: false,
    durationMs: 0,
    stdout: "",
    stderr: "",
  };

  if (!fs.existsSync(resolved)) {
    return {
      ...base,
      ok: false,
      error: `smoke script not found: ${resolved}`,
    };
  }

  const started = performance.now();
  const child = spawnSync(process.execPath, [resolved, ...args], {
    cwd: options.cwd ?? process.cwd(),
    encoding: "utf-8",
    timeout: options.timeoutMs ?? 60_000,
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      NO_COLOR: "1",
      FORCE_COLOR: "0",
      ...options.env,
    },
  });
  const durationMs = Math.round((performance.now() - started) * 1000) / 1000;
  const timedOut =
    (child.error &&
      "code" in child.error &&
      child.error.code === "ETIMEDOUT") ||
    child.signal === "SIGTERM";
  const error = child.error
    ? child.error.message
    : timedOut
      ? "smoke script timed out"
      : child.status === 0
        ? null
        : `smoke script exited with code ${String(child.status)}`;

  return {
    ...base,
    ok: error === null && !timedOut && child.status === 0,
    status: child.status,
    signal: child.signal ?? null,
    timedOut: Boolean(timedOut),
    durationMs,
    stdout: child.stdout ?? "",
    stderr: child.stderr ?? "",
    error,
  };
}
