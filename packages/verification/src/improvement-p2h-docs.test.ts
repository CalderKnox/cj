import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { listFiles } from "./vv/harness/files.js";

/**
 * 文档与路线图漂移检查：
 * - 计划状态登记表的结构、状态枚举、负责人、证据 runId、日期、新鲜度策略与计划覆盖；
 * - 登记表中的 runId 必须能在该行自己的验收 / 计划证据文档中找到，
 *   pending 不得宣称完成；
 * - 相对文档链接与新文档中的源码路径必须可解析。
 *
 * 拒绝样例使用内存文本 / 内存文件存在性，不依赖并发工作树改动。
 */

const root = process.cwd();
const registryFile = "docs/status-registry.md";
const ALLOWED_STATUSES = new Set([
  "accepted",
  "experiment",
  "frontier",
  "excluded",
]);
const RUN_ID_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const COMPLETION_CLAIM = /已验收|已通过|全部完成|已完成|所有工作包/;
const PENDING_WORDING = /pending|尚未|未验收|执行中|等待|未完成/i;
const HISTORICAL_NONE_WORDING = /无记录|无验收|历史|重跑|重新|runId/i;
const PATH_EXTENSIONS = new Set([
  "cjs",
  "cts",
  "js",
  "json",
  "md",
  "mjs",
  "mts",
  "py",
  "sh",
  "sparql",
  "toml",
  "ts",
  "ttl",
  "tsx",
  "yaml",
  "yml",
]);
const GENERATED_PREFIXES = [".vv/", "dist/", "node_modules/"];
const REQUIRED_EXTRA_PLAN_DOCS = [
  "docs/analysis-reconstruction-agent-tasks.md",
  "docs/cjir-v2-google-jsir-splendid-patterson.md",
  "docs/1-fan-out-many-buzzing-dongarra.md",
  "docs/1-fan-out-many-buzzing-dongarra-agent-a39887b96c574c54f.md",
  "docs/1-fan-out-many-buzzing-dongarra-agent-af99ccb6549a719ae.md",
];
const REQUIRED_COLUMNS = [
  "文档",
  "状态",
  "负责人",
  "证据 runId",
  "日期",
  "实施进度",
  "新鲜度策略",
];

interface MarkdownFile {
  readonly file: string;
  readonly text: string;
}

interface StatusRow {
  readonly date: string;
  readonly doc: string;
  readonly freshness: string;
  readonly owner: string;
  readonly progress: string;
  readonly runIdRaw: string;
  readonly status: string;
}

interface RegistryOptions {
  readonly evidenceForDocument: (document: string) => string;
  readonly fileExists: (relative: string) => boolean;
  readonly requiredPlanDocs: readonly string[];
}

function readDoc(relative: string) {
  return fs.readFileSync(path.join(root, relative), "utf-8");
}

function rel(absolute: string) {
  return path.relative(root, absolute).split(path.sep).join("/");
}

function splitTableRow(line: string) {
  const trimmed = line.trim();

  if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) {
    return null;
  }

  return trimmed
    .slice(1, -1)
    .split("|")
    .map((cell) => cell.trim());
}

function linksInLine(line: string) {
  const links: string[] = [];
  let cursor = 0;

  while (cursor < line.length) {
    const open = line.indexOf("[", cursor);

    if (open < 0) {
      break;
    }

    const close = line.indexOf("](", open + 1);

    if (close < 0) {
      break;
    }

    const end = line.indexOf(")", close + 2);

    if (end < 0) {
      break;
    }

    const content = line.slice(close + 2, end).trim();
    const target = content.split(/\s+/)[0] ?? "";

    if (target) {
      links.push(target);
    }

    cursor = end + 1;
  }

  return links;
}

function cellDocumentPath(cell: string) {
  const [link] = linksInLine(cell);
  const raw = (link ?? cell.replaceAll("`", "").trim()).trim();

  if (!raw || /^https?:/i.test(raw)) {
    return raw;
  }

  const based = raw.startsWith("docs/") ? raw : path.posix.join("docs", raw);

  return path.posix.normalize(based);
}

function locateTable(markdown: string) {
  const lines = markdown.split("\n");
  const headerIndex = lines.findIndex((line) => {
    const cells = splitTableRow(line);

    return (
      cells?.[0] === "文档" &&
      cells.includes("状态") &&
      cells.includes("负责人")
    );
  });

  if (headerIndex < 0) {
    return null;
  }

  const header = splitTableRow(lines[headerIndex] ?? "") ?? [];

  if (!header.includes("证据 runId")) {
    return null;
  }

  const rows: { readonly cells: string[]; readonly index: number }[] = [];

  for (let index = headerIndex + 2; index < lines.length; index++) {
    const cells = splitTableRow(lines[index] ?? "");

    if (!cells) {
      break;
    }

    rows.push({ cells, index });
  }

  return { header, headerIndex, lines, rows };
}

function parseEvidenceRunId(raw: string) {
  const cleaned = raw.replaceAll("`", "").trim();

  if (!cleaned) {
    return {
      errors: ["has an empty evidence runId"],
      kind: "none",
      runIds: [],
    };
  }

  if (cleaned === "pending") {
    return { errors: [], kind: "pending", runIds: [] };
  }

  if (cleaned === "none") {
    return { errors: [], kind: "none", runIds: [] };
  }

  const tokens = cleaned.split(/[\s,，]+/).filter(Boolean);

  if (tokens.includes("pending") || tokens.includes("none")) {
    return {
      errors: [`cannot mix pending or none with runId: ${cleaned}`],
      kind: "pending",
      runIds: [],
    };
  }

  const errors = tokens
    .filter((token) => !RUN_ID_PATTERN.test(token))
    .map((token) => `has malformed runId ${token}`);

  if (tokens.length === 0) {
    errors.push("has no runId");
  }

  return {
    errors,
    kind: "runId",
    runIds: Array.from(new Set(tokens)),
  };
}

function validDate(value: string) {
  if (!DATE_PATTERN.test(value)) {
    return false;
  }

  const parts = value.split("-").map(Number);
  const year = parts[0] ?? Number.NaN;
  const month = parts[1] ?? Number.NaN;
  const day = parts[2] ?? Number.NaN;
  const date = new Date(Date.UTC(year, month - 1, day));

  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function parseStatusRegistry(markdown: string) {
  const table = locateTable(markdown);
  const rows: StatusRow[] = [];

  if (!table) {
    return {
      errors: ["status registry table header not found"],
      rows,
    };
  }

  const errors = REQUIRED_COLUMNS.filter(
    (column) => !table.header.includes(column)
  ).map((column) => `status registry is missing column ${column}`);
  const column = (name: string) => table.header.indexOf(name);

  for (const entry of table.rows) {
    const { cells, index } = entry;

    if (cells.length !== table.header.length) {
      errors.push(
        `row ${index + 1} has ${cells.length} cells; expected ${table.header.length}`
      );
      continue;
    }

    const value = (name: string) => cells[column(name)] ?? "";

    rows.push({
      date: value("日期"),
      doc: cellDocumentPath(value("文档")),
      freshness: value("新鲜度策略"),
      owner: value("负责人").replaceAll("`", "").trim(),
      progress: value("实施进度"),
      runIdRaw: value("证据 runId"),
      status: value("状态").replaceAll("`", "").trim(),
    });
  }

  return { errors, rows };
}

function validateStatusRegistry(markdown: string, options: RegistryOptions) {
  const parsed = parseStatusRegistry(markdown);
  const errors = [...parsed.errors];
  const seen = new Set<string>();

  for (const row of parsed.rows) {
    const label = row.doc || "(missing document)";

    if (seen.has(row.doc)) {
      errors.push(`${label} is registered more than once`);
    }

    seen.add(row.doc);

    if (!row.doc.startsWith("docs/") || !row.doc.endsWith(".md")) {
      errors.push(`${label} is not a docs/*.md plan path`);
    } else if (!options.fileExists(row.doc)) {
      errors.push(`${label} does not resolve to a repository file`);
    }

    if (!ALLOWED_STATUSES.has(row.status)) {
      errors.push(`${label} has unknown status ${row.status}`);
    }

    if (!row.owner || /^(?:-|—|tbd|todo|待定)$/i.test(row.owner)) {
      errors.push(`${label} has no owner`);
    }

    if (!validDate(row.date)) {
      errors.push(`${label} has invalid date ${row.date}`);
    }

    if (row.freshness.trim().length < 8) {
      errors.push(`${label} has no freshness policy`);
    }

    if (row.progress.trim().length === 0) {
      errors.push(`${label} has no implementation progress note`);
    }

    const runId = parseEvidenceRunId(row.runIdRaw);
    errors.push(...runId.errors.map((error) => `${label} ${error}`));

    if (runId.kind === "runId") {
      const evidence = options.evidenceForDocument(row.doc);

      for (const id of runId.runIds) {
        if (!evidence.includes(id)) {
          errors.push(
            `${label} runId ${id} is not recorded in its own acceptance or plan evidence document`
          );
        }
      }
    }

    if (runId.kind === "pending") {
      if (!PENDING_WORDING.test(`${row.progress} ${row.freshness}`)) {
        errors.push(`${label} pending runId needs pending wording`);
      }

      if (COMPLETION_CLAIM.test(row.progress)) {
        errors.push(`${label} pending runId must not claim completion`);
      }
    }

    if (
      runId.kind === "none" &&
      row.status === "accepted" &&
      !HISTORICAL_NONE_WORDING.test(row.freshness)
    ) {
      errors.push(
        `${label} accepted row with none needs historical freshness wording`
      );
    }
  }

  for (const required of options.requiredPlanDocs) {
    if (!seen.has(required)) {
      errors.push(`${required} is missing from the status registry`);
    }
  }

  return errors;
}

function mutateStatusRow(
  markdown: string,
  docPath: string,
  edit: (cells: string[], column: (name: string) => number) => void
) {
  const table = locateTable(markdown);

  if (!table) {
    throw new Error("status registry table not found");
  }

  const column = (name: string) => {
    const index = table.header.indexOf(name);

    if (index < 0) {
      throw new Error(`status registry column not found: ${name}`);
    }

    return index;
  };
  const docIndex = column("文档");
  const row = table.rows.find(
    (entry) => cellDocumentPath(entry.cells[docIndex] ?? "") === docPath
  );

  if (!row) {
    throw new Error(`status row not found: ${docPath}`);
  }

  const cells = [...row.cells];
  edit(cells, column);
  table.lines[row.index] = `| ${cells.join(" | ")} |`;

  return table.lines.join("\n");
}

function liveMarkdownFiles() {
  const fromDirs = listFiles(
    root,
    [".github", "docs", "ontology", "packages", "scripts"],
    {
      extensions: [".md"],
    }
  );
  const extras = ["AGENTS.md", "README.md"]
    .map((relative) => path.join(root, relative))
    .filter((absolute) => fs.existsSync(absolute));

  return [...new Set([...fromDirs, ...extras])].map((file) => ({
    file,
    text: fs.readFileSync(file, "utf-8"),
  }));
}

function normalizeRelativeLink(link: string) {
  if (!link || link.startsWith("#")) {
    return null;
  }

  if (/^(?:https?:|mailto:|tel:)/i.test(link)) {
    return null;
  }

  if (link.startsWith("<")) {
    return null;
  }

  const withoutAnchor = link.split("#")[0] ?? "";
  const withoutQuery = withoutAnchor.split("?")[0] ?? "";

  if (!withoutQuery) {
    return null;
  }

  try {
    return decodeURIComponent(withoutQuery);
  } catch {
    return withoutQuery;
  }
}

function markdownLinkErrors(
  docs: readonly MarkdownFile[],
  exists: (absolute: string) => boolean
) {
  const errors: string[] = [];

  for (const doc of docs) {
    let fenced = false;

    for (const line of doc.text.split(/\r?\n/)) {
      if (line.trimStart().startsWith("```")) {
        fenced = !fenced;
        continue;
      }

      if (fenced) {
        continue;
      }

      for (const link of linksInLine(line)) {
        const target = normalizeRelativeLink(link);

        if (!target) {
          continue;
        }

        const resolved = path.resolve(path.dirname(doc.file), target);

        if (!exists(resolved)) {
          errors.push(`${rel(doc.file)}: ${link}`);
        }
      }
    }
  }

  return errors;
}

function backtickPathReferences(markdown: string) {
  const references: string[] = [];

  for (const match of markdown.matchAll(/`([^`\s]+)`/g)) {
    const token = match[1] ?? "";

    if (!token.includes("/") || /[{}<>$*|@]/.test(token)) {
      continue;
    }

    const base = token.split(/[:#]/)[0] ?? "";

    if (PATH_EXTENSIONS.has(path.posix.extname(base).slice(1))) {
      references.push(base);
    }
  }

  return references;
}

function backtickPathErrors(
  docs: readonly MarkdownFile[],
  repositoryRoot: string,
  exists: (absolute: string) => boolean
) {
  const errors: string[] = [];

  for (const doc of docs) {
    for (const reference of backtickPathReferences(doc.text)) {
      if (GENERATED_PREFIXES.some((prefix) => reference.includes(prefix))) {
        continue;
      }

      const candidates = [
        path.resolve(repositoryRoot, reference),
        path.resolve(path.dirname(doc.file), reference),
      ];

      if (!candidates.some((candidate) => exists(candidate))) {
        errors.push(`${rel(doc.file)}: ${reference}`);
      }
    }
  }

  return errors;
}

function planDocsOnDisk() {
  const discovered = listFiles(root, ["docs"], { extensions: [".md"] })
    .map((file) => rel(file))
    .filter((file) =>
      /(?:^|[-_])plan(?:[-_.]|$)/.test(path.posix.basename(file))
    );

  return [...new Set([...discovered, ...REQUIRED_EXTRA_PLAN_DOCS])]
    .filter((file) => fs.existsSync(path.join(root, file)))
    .sort();
}

function markdownLinksOutsideFences(markdown: string) {
  const links: string[] = [];
  let fenced = false;

  for (const line of markdown.split(/\r?\n/)) {
    if (line.trimStart().startsWith("```")) {
      fenced = !fenced;
      continue;
    }

    if (!fenced) {
      links.push(...linksInLine(line));
    }
  }

  return links;
}

/** 该行文档自身与它直接引用的验收 / 计划文档（排除状态登记表本身）。 */
function ownEvidenceDocuments(documentPath: string) {
  const documents = new Set<string>();

  if (!fs.existsSync(path.join(root, documentPath))) {
    return [];
  }

  documents.add(documentPath);
  const markdown = readDoc(documentPath);

  for (const link of markdownLinksOutsideFences(markdown)) {
    const target = normalizeRelativeLink(link);

    if (!target) {
      continue;
    }

    const resolved = path.posix.normalize(
      path.posix.join(path.posix.dirname(documentPath), target)
    );
    const basename = path.posix.basename(resolved);

    if (
      !resolved.startsWith("docs/") ||
      !resolved.endsWith(".md") ||
      resolved === registryFile ||
      !/(?:acceptance|plan)/i.test(basename) ||
      !fs.existsSync(path.join(root, resolved))
    ) {
      continue;
    }

    documents.add(resolved);
  }

  return [...documents].sort();
}

function evidenceForDocument(documentPath: string) {
  if (!fs.existsSync(path.join(root, documentPath))) {
    return "";
  }

  return ownEvidenceDocuments(documentPath)
    .map((document) => readDoc(document))
    .join("\n");
}

describe("status registry and documentation drift", () => {
  const registry = readDoc(registryFile);
  const requiredPlanDocs = planDocsOnDisk();
  const options = {
    evidenceForDocument,
    fileExists: (relative: string) => fs.existsSync(path.join(root, relative)),
    requiredPlanDocs,
  } satisfies RegistryOptions;

  it("accepts the current registry with accurate plan status", () => {
    expect(validateStatusRegistry(registry, options)).toEqual([]);

    const rows = parseStatusRegistry(registry).rows;
    const improvement = rows.find(
      (row) => row.doc === "docs/improvement-plan.md"
    );
    const adaptive = rows.find(
      (row) => row.doc === "docs/improvement-plan-1-adaptive-cook.md"
    );

    expect(improvement?.status).toBe("accepted");
    expect(improvement?.runIdRaw).toContain("2026-12-18T06-18-12-141Z");
    expect(adaptive?.status).toBe("accepted");
    expect(adaptive?.runIdRaw).toContain("2026-12-18T20-00-06-498Z");
    expect(requiredPlanDocs).toContain(
      "docs/improvement-plan-1-adaptive-cook.md"
    );
  });

  it("rejects stale plan status and malformed registry rows", () => {
    const invalidStatus = mutateStatusRow(
      registry,
      "docs/improvement-plan.md",
      (cells, column) => {
        cells[column("状态")] = "`done`";
      }
    );
    const missingOwner = mutateStatusRow(
      registry,
      "docs/improvement-plan.md",
      (cells, column) => {
        cells[column("负责人")] = "—";
      }
    );
    const malformedRunId = mutateStatusRow(
      registry,
      "docs/improvement-plan.md",
      (cells, column) => {
        cells[column("证据 runId")] = "`2026-12-18T06-18-12-141`";
      }
    );
    const unrecordedRunId = mutateStatusRow(
      registry,
      "docs/improvement-plan.md",
      (cells, column) => {
        cells[column("证据 runId")] = "`2026-12-18T06-18-12-999Z`";
      }
    );
    const renamedPlan = mutateStatusRow(
      registry,
      "docs/improvement-plan.md",
      (cells, column) => {
        cells[column("文档")] = "[docs/improvement-plan.md](renamed-plan.md)";
      }
    );
    const pendingClaim = mutateStatusRow(
      registry,
      "docs/improvement-plan-1-adaptive-cook.md",
      (cells, column) => {
        cells[column("证据 runId")] = "`pending`";
        cells[column("实施进度")] = "已验收，全部完成";
      }
    );
    const missingFreshness = mutateStatusRow(
      registry,
      "docs/improvement-plan.md",
      (cells, column) => {
        cells[column("新鲜度策略")] = "";
      }
    );
    const invalidDate = mutateStatusRow(
      registry,
      "docs/improvement-plan.md",
      (cells, column) => {
        cells[column("日期")] = "2026-13-40";
      }
    );
    const variants: [string, string, RegExp][] = [
      ["unknown status", invalidStatus, /unknown status done/],
      ["missing owner", missingOwner, /has no owner/],
      ["malformed runId", malformedRunId, /malformed runId/],
      [
        "unrecorded runId",
        unrecordedRunId,
        /runId 2026-12-18T06-18-12-999Z is not recorded/,
      ],
      ["renamed plan", renamedPlan, /docs\/renamed-plan\.md does not resolve/],
      [
        "pending completion claim",
        pendingClaim,
        /pending runId must not claim completion/,
      ],
      ["missing freshness", missingFreshness, /has no freshness policy/],
      ["invalid date", invalidDate, /has invalid date/],
    ];

    for (const [name, variant, expected] of variants) {
      const errors = validateStatusRegistry(variant, options);

      expect(errors, name).not.toEqual([]);
      expect(errors.join("\n"), name).toMatch(expected);
    }

    const missingPlan = validateStatusRegistry(registry, {
      ...options,
      requiredPlanDocs: [...requiredPlanDocs, "docs/missing-plan.md"],
    });

    expect(missingPlan).toContain(
      "docs/missing-plan.md is missing from the status registry"
    );
  });

  it("requires each row runId in its own acceptance or plan evidence document", () => {
    const crossDocument = validateStatusRegistry(registry, {
      ...options,
      evidenceForDocument: (document) =>
        document === "docs/improvement-plan.md"
          ? readDoc("docs/capability-enhancement-parallel-plan.md")
          : options.evidenceForDocument(document),
    });

    expect(crossDocument).toContain(
      "docs/improvement-plan.md runId 2026-12-18T06-18-12-141Z is not recorded in its own acceptance or plan evidence document"
    );
    expect(ownEvidenceDocuments("docs/improvement-plan.md")).not.toContain(
      registryFile
    );
  });

  it("accepts existing documentation links and backtick source paths", () => {
    const docs = liveMarkdownFiles();

    expect(
      markdownLinkErrors(docs, (absolute) => fs.existsSync(absolute))
    ).toEqual([]);

    const checkedPaths = [
      "docs/status-registry.md",
      "docs/vv-runbook.md",
      "docs/historical-residuals.md",
      "docs/improvement-plan.md",
      "docs/improvement-plan-1-adaptive-cook.md",
      "docs/verification-validation.md",
      "README.md",
    ].map((file) => ({
      file: path.join(root, file),
      text: readDoc(file),
    }));

    expect(
      backtickPathErrors(checkedPaths, root, (absolute) =>
        fs.existsSync(absolute)
      )
    ).toEqual([]);
  });

  it("rejects broken links, fenced link traps and stale source paths", () => {
    const fixtureDoc = path.join(root, "docs", "a.md");
    const fixtureTarget = path.join(root, "docs", "b.md");
    const fixtureRegistry = path.join(root, "docs", "status-registry.md");
    const fixtureDocs: MarkdownFile[] = [
      {
        file: fixtureDoc,
        text: [
          "ok [b](b.md) [ext](https://example.com) [anchor](#section)",
          "",
          "```",
          "[ignored](missing.md)",
          "```",
          "",
          "broken [missing](missing.md)",
          "see `packages/cj/src/renamed.ts` and `docs/status-registry.md`",
          "generated `.vv/reports/x.json`",
        ].join("\n"),
      },
    ];
    const existing = new Set([fixtureDoc, fixtureTarget, fixtureRegistry]);

    expect(
      markdownLinkErrors(fixtureDocs, (absolute) => existing.has(absolute))
    ).toEqual(["docs/a.md: missing.md"]);
    expect(
      backtickPathErrors(fixtureDocs, root, (absolute) =>
        existing.has(absolute)
      )
    ).toEqual(["docs/a.md: packages/cj/src/renamed.ts"]);
  });

  it("links the registry, runbook and residual document from README", () => {
    const readme = readDoc("README.md");

    expect(readme).toContain("docs/status-registry.md");
    expect(readme).toContain("docs/vv-runbook.md");
    expect(readme).toContain("docs/historical-residuals.md");
  });
});
