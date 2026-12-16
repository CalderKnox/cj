import fs from "node:fs";
import path from "node:path";

import { listSourceFiles, readJson, rel } from "../harness/files.js";
import { errorMessage, parseSource } from "./shared.js";
import type { CheckContext, CheckLane, Finding } from "./shared.js";

/** 语法检查：所有 JS / TS / JSON 文件都必须能被解析。 */
export const syntaxLane = {
  id: "check/syntax",
  label: "语法检查",
  category: "check",
  async run(ctx: CheckContext) {
    const config = ctx.config.check.syntax;
    const files = listSourceFiles(ctx.cwd, config.roots);
    const findings: Finding[] = [];
    let parsed = 0;

    for (const file of files) {
      const code = fs.readFileSync(file, "utf-8");
      const result = parseSource(code, {
        sourceType: "unambiguous",
        filename: file,
      });

      if (result.ok) {
        parsed++;
        continue;
      }

      findings.push({
        severity: "error",
        code: "syntax-error",
        file: rel(ctx.cwd, file),
        line: result.error.line ?? null,
        message: result.error.message,
      });
    }

    const jsonFiles = config.jsonFiles ?? [];

    for (const relative of jsonFiles) {
      const file = path.resolve(ctx.cwd, relative);

      if (!fs.existsSync(file)) {
        findings.push({
          severity: "error",
          code: "json-file-missing",
          file: relative,
          message: `缺少配置要求的 JSON 文件: ${relative}`,
        });
        continue;
      }

      try {
        readJson(file);
      } catch (error) {
        findings.push({
          severity: "error",
          code: "json-syntax-error",
          file: relative,
          message: errorMessage(error),
        });
      }
    }

    return {
      status: findings.length > 0 ? "fail" : "pass",
      summary: {
        files: files.length,
        parsed,
        failed: files.length - parsed,
        jsonFiles: jsonFiles.length,
      },
      findings,
    };
  },
} satisfies CheckLane;
