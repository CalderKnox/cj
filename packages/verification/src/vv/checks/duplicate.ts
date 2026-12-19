import { createHash } from "node:crypto";
import fs from "node:fs";

import traverseModule from "@babel/traverse";
import * as t from "@babel/types";

import { collectSourceFiles, rel } from "../harness/files.js";
import { compareText } from "../harness/stable.js";
import {
  isAstNode,
  isAstValue,
  missingRootFindings,
  parseErrorFinding,
  parseSource,
  functionName,
} from "./shared.js";
import type { AstValue, CheckContext, CheckLane, Finding } from "./shared.js";

const traverse = traverseModule;

interface DuplicateEntry {
  file: string;
  line: number | null;
  name: string;
  size: number;
  hash: string;
}

/**
 * 重复代码检查：对函数体做“标识符 / 字面量归一化”的结构指纹，
 * 找出超过 minNodes 的重复实现。不是文本 diff，能发现改名后的复制粘贴。
 */
export const duplicateLane = {
  id: "check/duplicate",
  label: "重复代码检查",
  category: "check",
  async run(ctx: CheckContext) {
    const config = ctx.config.check.duplicate;
    const { files, missingRoots } = collectSourceFiles(
      ctx.cwd,
      config.roots ?? ["packages"]
    );
    const entries: DuplicateEntry[] = [];
    const parseFindings: Finding[] = [];
    let parseErrors = 0;

    for (const file of files) {
      const relative = rel(ctx.cwd, file);

      const parsed = parseSource(fs.readFileSync(file, "utf-8"), {
        sourceType: "unambiguous",
        filename: file,
      });

      if (!parsed.ok) {
        parseErrors++;
        parseFindings.push(parseErrorFinding(relative, parsed.error));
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

    const groups = new Map<string, DuplicateEntry[]>();

    for (const entry of entries) {
      const group = groups.get(entry.hash);

      if (group) {
        group.push(entry);
      } else {
        groups.set(entry.hash, [entry]);
      }
    }

    const duplicates = [...groups.values()]
      .filter((group) => group.length > 1)
      .map((group) =>
        group.sort((left, right) => compareText(left.file, right.file))
      )
      .sort((left, right) => (right[0]?.size ?? 0) - (left[0]?.size ?? 0));

    return {
      status:
        parseErrors > 0 ||
        duplicates.length > config.maxGroups ||
        missingRoots.length > 0
          ? "fail"
          : "pass",
      summary: {
        files: files.length,
        parsed: files.length - parseErrors,
        parseErrors,
        functions: entries.length,
        groups: duplicates.length,
        maxGroups: config.maxGroups,
        minNodes: config.minNodes,
      },
      findings: [
        ...missingRootFindings(missingRoots),
        ...parseFindings,
        ...duplicates.flatMap((group) => {
          const first = group[0];

          if (!first) {
            return [];
          }

          return [
            {
              severity: "warn" as const,
              code: "duplicate-function",
              file: first.file,
              line: first.line,
              message: `${group.length} 个结构相同的函数（约 ${first.size} 个 AST 节点）`,
              evidence: {
                occurrences: group.map((entry) => ({
                  file: entry.file,
                  line: entry.line,
                  name: entry.name,
                  size: entry.size,
                })),
              },
            },
          ];
        }),
      ],
    };
  },
} satisfies CheckLane;

function nodeSize(node: AstValue): number {
  if (Array.isArray(node)) {
    const list: readonly AstValue[] = node;

    return list.reduce<number>((sum, entry) => sum + nodeSize(entry), 0);
  }

  if (!isAstNode(node)) {
    return 0;
  }

  let size = 1;

  for (const key of t.VISITOR_KEYS[node.type] ?? []) {
    const value: unknown = Reflect.get(node, key);

    if (Array.isArray(value)) {
      size += nodeSize(value);
    } else if (isAstValue(value) && value) {
      size += nodeSize(value);
    }
  }

  return size;
}

function fingerprint(node: AstValue): string {
  if (Array.isArray(node)) {
    const list: readonly AstValue[] = node;

    return `[${list.map((entry) => fingerprint(entry)).join(",")}]`;
  }

  if (!isAstNode(node)) {
    return "";
  }

  if (node.type === "Identifier") {
    return "Id";
  }

  if (node.type.endsWith("Literal")) {
    return "Lit";
  }

  const fields: string[] = [];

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
      const value: unknown = Reflect.get(node, key);

      fields.push(`${key}:${String(value)}`);
    }
  }

  for (const key of t.VISITOR_KEYS[node.type] ?? []) {
    const value: unknown = Reflect.get(node, key);

    if (Array.isArray(value)) {
      fields.push(`${key}:${fingerprint(value)}`);
    } else if (isAstValue(value) && value) {
      fields.push(`${key}:${fingerprint(value)}`);
    }
  }

  return `${node.type}(${fields.join(";")})`;
}
