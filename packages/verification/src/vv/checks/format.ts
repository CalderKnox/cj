import { runNodeBin } from "../harness/commands.js";
import { findMissingRoots } from "../harness/files.js";
import { truncate } from "../harness/stable.js";
import { missingRootFindings } from "./shared.js";
import type { CheckContext, CheckLane } from "./shared.js";

/** 格式检查：oxfmt --check，覆盖源码、测试、文档与配置。 */
export const formatLane = {
  id: "check/format",
  label: "格式检查",
  category: "check",
  async run(ctx: CheckContext) {
    const config = ctx.config.check.format;
    const missingRoots = findMissingRoots(ctx.cwd, config.roots);

    if (missingRoots.length > 0) {
      return {
        status: "fail",
        summary: {
          tool: "oxfmt",
          exitCode: null,
          files: 0,
          missingRoots: missingRoots.length,
          durationMs: 0,
          error: null,
        },
        findings: missingRootFindings(missingRoots),
      };
    }

    const result = runNodeBin(ctx, "oxfmt", ["--check", ...config.roots], {
      timeoutMs: config.timeoutMs,
    });

    const output = `${result.stdout}\n${result.stderr}`.trim();
    const files = parseFileCount(output);
    const { ok } = result;

    return {
      status: ok ? "pass" : "fail",
      summary: {
        tool: "oxfmt",
        exitCode: result.status,
        files,
        missingRoots: 0,
        durationMs: result.durationMs,
        error: result.error,
      },
      findings: ok
        ? []
        : [
            {
              severity: "error",
              code: "format-diff",
              message: truncate(
                output || "oxfmt reported formatting differences",
                4000
              ),
            },
          ],
    };
  },
} satisfies CheckLane;

function parseFileCount(output: string) {
  const match = /on (\d+) files/.exec(output);

  return match ? Number(match[1]) : null;
}
