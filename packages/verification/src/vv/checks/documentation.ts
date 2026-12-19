import fs from "node:fs";
import path from "node:path";

import traverseModule from "@babel/traverse";
import type * as t from "@babel/types";

import { collectFiles, collectSourceFiles, rel } from "../harness/files.js";
import {
  missingRootFindings,
  parseErrorFinding,
  parseSource,
} from "./shared.js";
import type { CheckContext, CheckLane, Finding } from "./shared.js";

const traverse = traverseModule;

/** 文档检查：必需文档、Markdown 相对链接、导出函数的 JSDoc。 */
export const documentationLane = {
  id: "check/documentation",
  label: "文档检查",
  category: "check",
  async run(ctx: CheckContext) {
    const config = ctx.config.check.docs;
    const markdownScan = collectFiles(ctx.cwd, config.roots, {
      extensions: [".md"],
    });
    const jsScan = collectSourceFiles(
      ctx.cwd,
      config.codeRoots ?? ["packages"]
    );
    const findings: Finding[] = [
      ...missingRootFindings(markdownScan.missingRoots),
      ...missingRootFindings(jsScan.missingRoots),
    ];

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

    const markdownFiles = markdownScan.files;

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

    const jsFiles = jsScan.files;
    let exportedFunctions = 0;
    let missingJsdoc = 0;
    let parseErrors = 0;

    for (const file of jsFiles) {
      const relative = rel(ctx.cwd, file);

      const parsed = parseSource(fs.readFileSync(file, "utf-8"), {
        sourceType: "unambiguous",
        attachComment: true,
        filename: file,
      });

      if (!parsed.ok) {
        parseErrors++;
        findings.push(parseErrorFinding(relative, parsed.error));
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
      status:
        errors > 0 ||
        parseErrors > 0 ||
        markdownScan.missingRoots.length > 0 ||
        jsScan.missingRoots.length > 0
          ? "fail"
          : "pass",
      summary: {
        markdownFiles: markdownFiles.length,
        links,
        brokenLinks,
        exportedFunctions,
        missingJsdoc,
        parseErrors,
        errors,
        warnings: findings.filter((entry) => entry.severity === "warn").length,
      },
      findings,
    };
  },
} satisfies CheckLane;

function collectLinks(content: string) {
  const links: string[] = [];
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
    let match: RegExpExecArray | null;

    while ((match = pattern.exec(line)) !== null) {
      const captured = match[1];

      if (captured !== undefined) {
        links.push(captured);
      }
    }
  }

  return links;
}

function normalizeLink(link: string) {
  if (!link || link.startsWith("#")) {
    return null;
  }

  if (/^(https?:|mailto:|tel:)/i.test(link)) {
    return null;
  }

  if (link.startsWith("<")) {
    return null;
  }

  const [beforeAnchor = ""] = link.split("#");
  const [withoutQuery = ""] = beforeAnchor.split("?");

  return withoutQuery || null;
}

function hasJsDoc(node: t.Node) {
  return (node.leadingComments ?? []).some((comment) =>
    comment.value.trim().startsWith("*")
  );
}
