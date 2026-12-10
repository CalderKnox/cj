import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { performance } from "node:perf_hooks";

const require = createRequire(import.meta.url);

/** 解析 npm 包的 bin 入口（兼容 pnpm 的深层 node_modules 布局）。 */
export function resolvePackageBin(name) {
  const packagePath = require.resolve(`${name}/package.json`);
  const packageJson = JSON.parse(fs.readFileSync(packagePath, "utf-8"));

  const bin =
    typeof packageJson.bin === "string"
      ? packageJson.bin
      : (packageJson.bin?.[name] ?? Object.values(packageJson.bin ?? {})[0]);

  if (!bin) {
    throw new Error(`Package ${name} has no bin entry`);
  }

  return path.resolve(path.dirname(packagePath), bin);
}

/**
 * 用当前 Node 进程启动一个 npm bin，避免直接依赖可执行位 / shebang。
 * 返回统一的命令结果；不抛错，交给 lane 决定 pass/fail。
 */
export function runNodeBin(ctx, name, args, options = {}) {
  const started = performance.now();

  let bin;

  try {
    bin = resolvePackageBin(name);
  } catch (error) {
    return {
      ok: false,
      status: null,
      stdout: "",
      stderr: "",
      error: { code: "bin-not-found", message: error.message },
      durationMs: 0,
    };
  }

  const result = spawnSync(process.execPath, [bin, ...args], {
    cwd: options.cwd ?? ctx.cwd,
    encoding: "utf-8",
    timeout: options.timeoutMs ?? 60_000,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, CI: "1", FORCE_COLOR: "0", NO_COLOR: "1" },
  });

  return {
    ok: !result.error && result.status === 0,
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error
      ? {
          code: result.error.code ?? "spawn-error",
          message: result.error.message,
        }
      : null,
    durationMs: Math.round((performance.now() - started) * 1000) / 1000,
  };
}
