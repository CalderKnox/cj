import { createHash } from "node:crypto";
import fs from "node:fs";

import traverseModule from "@babel/traverse";
import * as t from "@babel/types";

import { listSourceFiles, rel } from "../harness/files.js";
import { parseCode } from "../harness/static-analysis.js";

const traverse = traverseModule.default ?? traverseModule;

/**
 * 重复代码检查：对函数体做“标识符 / 字面量归一化”的结构指纹，
 * 找出超过 minNodes 的重复实现。不是文本 diff，能发现改名后的复制粘贴。
 */
export const duplicateLane = {
  id: "check/duplicate",
  label: "重复代码检查",
  category: "check",
  async run(ctx) {
    const config = ctx.config.check.duplicate;
    const files = listSourceFiles(ctx.cwd, config.roots ?? ["packages"]);
    const entries = [];

    for (const file of files) {
      const relative = rel(ctx.cwd, file);

      const parsed = parseCode(fs.readFileSync(file, "utf-8"), {
        sourceType: "unambiguous",
        filename: file,
      });

      if (!parsed.ok) {
        continue;
      }

      traverse(parsed.ast, {
        Function(path) {
          const { body } = path.node;

          if (!body) {
            return;
          }

          const size = nodeSize(body);

          if (size < config.minNodes) {
            return;
          }

          entries.push({
            file: relative,
            line: path.node.loc?.start?.line ?? null,
            name: functionName(path.node),
            size,
            hash: createHash("sha256").update(fingerprint(body)).digest("hex"),
          });
        },
      });
    }

    const groups = new Map();

    for (const entry of entries) {
      if (!groups.has(entry.hash)) {
        groups.set(entry.hash, []);
      }

      groups.get(entry.hash).push(entry);
    }

    const duplicates = [...groups.values()]
      .filter((group) => group.length > 1)
      .map((group) =>
        group.sort((left, right) => left.file.localeCompare(right.file))
      )
      .sort((left, right) => right[0].size - left[0].size);

    return {
      status: duplicates.length > config.maxGroups ? "fail" : "pass",
      summary: {
        files: files.length,
        functions: entries.length,
        groups: duplicates.length,
        maxGroups: config.maxGroups,
        minNodes: config.minNodes,
      },
      findings: duplicates.map((group) => ({
        severity: "warn",
        code: "duplicate-function",
        file: group[0].file,
        line: group[0].line,
        message: `${group.length} 个结构相同的函数（约 ${group[0].size} 个 AST 节点）`,
        evidence: {
          occurrences: group.map((entry) => ({
            file: entry.file,
            line: entry.line,
            name: entry.name,
            size: entry.size,
          })),
        },
      })),
    };
  },
};

function functionName(node) {
  return node.id?.name ?? node.key?.name ?? "<anonymous>";
}

function nodeSize(node) {
  if (Array.isArray(node)) {
    return node.reduce((sum, entry) => sum + nodeSize(entry), 0);
  }

  if (!node || typeof node !== "object" || !node.type) {
    return 0;
  }

  let size = 1;

  for (const key of t.VISITOR_KEYS[node.type] ?? []) {
    const value = node[key];

    if (Array.isArray(value)) {
      size += nodeSize(value);
    } else if (value) {
      size += nodeSize(value);
    }
  }

  return size;
}

function fingerprint(node) {
  if (Array.isArray(node)) {
    return `[${node.map(fingerprint).join(",")}]`;
  }

  if (!node || typeof node !== "object" || !node.type) {
    return "";
  }

  if (node.type === "Identifier") {
    return "Id";
  }

  if (node.type.endsWith("Literal")) {
    return "Lit";
  }

  const fields = [];

  for (const key of [
    "operator",
    "kind",
    "computed",
    "optional",
    "async",
    "generator",
    "method",
    "prefix",
    "delegate",
    "shorthand",
    "static",
  ]) {
    if (key in node) {
      fields.push(`${key}:${String(node[key])}`);
    }
  }

  for (const key of t.VISITOR_KEYS[node.type] ?? []) {
    const value = node[key];

    if (Array.isArray(value)) {
      fields.push(`${key}:${fingerprint(value)}`);
    } else if (value) {
      fields.push(`${key}:${fingerprint(value)}`);
    }
  }

  return `${node.type}(${fields.join(";")})`;
}
