import fs from "node:fs";
import path from "node:path";

import traverseModule from "@babel/traverse";

import { listFiles, listSourceFiles, rel } from "../harness/files.js";
import { parseCode } from "../harness/static-analysis.js";

const traverse = traverseModule.default ?? traverseModule;

/** 文档检查：必需文档、Markdown 相对链接、导出函数的 JSDoc。 */
export const documentationLane = {
  id: "check/documentation",
  label: "文档检查",
  category: "check",
  async run(ctx) {
    const config = ctx.config.check.docs;
    const findings = [];

    for (const required of config.required) {
      if (!fs.existsSync(path.resolve(ctx.cwd, required))) {
        findings.push({
          severity: "error",
          code: "missing-document",
          file: required,
          message: `缺少必需文档: ${required}`,
        });
      }
    }

    const markdownFiles = listFiles(ctx.cwd, config.roots, {
      extensions: [".md"],
    });

    let links = 0;
    let brokenLinks = 0;

    for (const file of markdownFiles) {
      const relative = rel(ctx.cwd, file);
      const content = fs.readFileSync(file, "utf-8");

      for (const link of collectLinks(content)) {
        links++;
        const target = normalizeLink(link);

        if (!target) {
          continue;
        }

        const resolved = path.resolve(path.dirname(file), target);

        if (fs.existsSync(resolved)) {
          continue;
        }

        brokenLinks++;
        findings.push({
          severity: "error",
          code: "broken-doc-link",
          file: relative,
          message: `链接目标不存在: ${link}`,
        });
      }
    }

    const jsFiles = listSourceFiles(ctx.cwd, config.codeRoots ?? ["packages"]);
    let exportedFunctions = 0;
    let missingJsdoc = 0;

    for (const file of jsFiles) {
      const relative = rel(ctx.cwd, file);

      const parsed = parseCode(fs.readFileSync(file, "utf-8"), {
        sourceType: "unambiguous",
        attachComment: true,
        filename: file,
      });

      if (!parsed.ok) {
        continue;
      }

      traverse(parsed.ast, {
        ExportNamedDeclaration(path) {
          const { declaration } = path.node;

          if (
            !declaration ||
            (declaration.type !== "FunctionDeclaration" &&
              declaration.type !== "ClassDeclaration")
          ) {
            return;
          }

          exportedFunctions++;

          if (!hasJsDoc(declaration) && !hasJsDoc(path.node)) {
            missingJsdoc++;
            findings.push({
              severity: "error",
              code: "missing-jsdoc",
              file: relative,
              line: declaration.loc?.start?.line ?? null,
              message: `导出声明缺少 JSDoc: ${declaration.id?.name ?? "<anonymous>"}`,
            });
          }
        },
        ExportDefaultDeclaration(path) {
          const { declaration } = path.node;

          if (
            declaration.type !== "FunctionDeclaration" &&
            declaration.type !== "ClassDeclaration"
          ) {
            return;
          }

          exportedFunctions++;

          if (!hasJsDoc(declaration) && !hasJsDoc(path.node)) {
            missingJsdoc++;
            findings.push({
              severity: "error",
              code: "missing-jsdoc",
              file: relative,
              line: declaration.loc?.start?.line ?? null,
              message: "默认导出的函数 / 类缺少 JSDoc",
            });
          }
        },
      });
    }

    const errors = findings.filter(
      (entry) => entry.severity === "error"
    ).length;

    return {
      status: errors > 0 ? "fail" : "pass",
      summary: {
        markdownFiles: markdownFiles.length,
        links,
        brokenLinks,
        exportedFunctions,
        missingJsdoc,
        errors,
        warnings: findings.filter((entry) => entry.severity === "warn").length,
      },
      findings,
    };
  },
};

function collectLinks(content) {
  const links = [];
  let inFence = false;

  for (const line of content.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }

    if (inFence) {
      continue;
    }

    const pattern = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
    let match;

    while ((match = pattern.exec(line)) !== null) {
      links.push(match[1]);
    }
  }

  return links;
}

function normalizeLink(link) {
  if (!link || link.startsWith("#")) {
    return null;
  }

  if (/^(https?:|mailto:|tel:)/i.test(link)) {
    return null;
  }

  if (link.startsWith("<")) {
    return null;
  }

  const withoutAnchor = link.split("#")[0].split("?")[0];

  return withoutAnchor || null;
}

function hasJsDoc(node) {
  return (node.leadingComments ?? []).some((comment) =>
    comment.value.trim().startsWith("*")
  );
}
