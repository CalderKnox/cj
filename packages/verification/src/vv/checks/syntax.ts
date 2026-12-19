import fs from "node:fs";
import path from "node:path";

import { collectSourceFiles, rel } from "../harness/files.js";
import { errorMessage, missingRootFindings, parseSource } from "./shared.js";
import type { CheckContext, CheckLane, Finding } from "./shared.js";

const UTF8_BOM = "﻿";

/** 语法检查：所有 JS / TS / JSON 文件都必须能被解析。 */
export const syntaxLane = {
  id: "check/syntax",
  label: "语法检查",
  category: "check",
  async run(ctx: CheckContext) {
    const config = ctx.config.check.syntax;
    const { files, missingRoots } = collectSourceFiles(ctx.cwd, config.roots);
    const findings: Finding[] = missingRootFindings(missingRoots);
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
      const root = path.resolve(ctx.cwd);
      const file = path.resolve(root, relative);

      if (!isPathWithin(root, file)) {
        findings.push({
          severity: "error",
          code: "json-file-outside-cwd",
          file: relative,
          message: `JSON 文件路径逃逸工作目录: ${relative}`,
        });
        continue;
      }

      if (!fs.existsSync(file)) {
        findings.push({
          severity: "error",
          code: "json-file-missing",
          file: relative,
          message: `缺少配置要求的 JSON 文件: ${relative}`,
        });
        continue;
      }

      let realRoot = root;

      try {
        realRoot = fs.realpathSync(root);
      } catch {
        // Fall back to the lexical root; the target itself is resolved below.
      }

      try {
        const realFile = fs.realpathSync(file);

        if (!isPathWithin(realRoot, realFile)) {
          findings.push({
            severity: "error",
            code: "json-file-outside-cwd",
            file: relative,
            message: `JSON 文件的符号链接目标逃逸工作目录: ${relative}`,
          });
          continue;
        }
      } catch (error) {
        findings.push({
          severity: "error",
          code: "json-syntax-error",
          file: relative,
          message: errorMessage(error),
        });
        continue;
      }

      try {
        const raw = fs.readFileSync(file, "utf-8");
        const text = raw.startsWith(UTF8_BOM)
          ? raw.slice(UTF8_BOM.length)
          : raw;

        JSON.parse(text);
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
      status: findings.length > 0 || missingRoots.length > 0 ? "fail" : "pass",
      summary: {
        files: files.length,
        parsed,
        failed: files.length - parsed,
        jsonFiles: jsonFiles.length,
        missingRoots: missingRoots.length,
      },
      findings,
    };
  },
} satisfies CheckLane;

function isPathWithin(root: string, target: string) {
  const relative = path.relative(root, target);

  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}
