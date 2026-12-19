import fs from "node:fs";
import path from "node:path";

import { parseArgs } from "cj/cli/options.js";
import { describe, expect, it } from "vitest";

import { listFiles } from "./vv/harness/files.js";

/**
 * 文档里可以被机器核对的部分必须与仓库一致：
 *
 * - 提到的 `pnpm <script>` 必须存在于某个 `package.json`；
 * - `cj` 命令示例必须能通过真实的参数解析器；
 * - 反引号里的仓库路径必须存在。
 *
 * 这些规则取代了"文档改动需与代码事实一致"这类无法执行的散文要求。
 */

/**
 * 记录过去某个工作树快照的文档：路径与行号按当时状态保留，不做路径校验。
 * 需要当前事实时，读它们指向的验收报告、测试或源码。
 */
const SNAPSHOT_DOCS = new Set([
  "CHANGELOG.md",
  "docs/acceptance-adjudication.md",
  "docs/acceptance-phase2.md",
  "docs/acceptance-phase3.md",
  "docs/acceptance-report-95.md",
  "docs/analysis-ir-development-plan.md",
  "docs/capability-enhancement-parallel-plan.md",
  "docs/hybrid-analysis-optimization-development-plan.md",
  "docs/indirect-jump-call-plan.md",
  "docs/insights-maturity-review-2026-12-08.md",
  "docs/observation-gaps.md",
  "docs/reconstruction-closed-scope.md",
]);

/** Contributor-facing docs that must stay covered by the live docs checks. */
const CONTRIBUTOR_DOCS = [
  ".github/CONTRIBUTING.md",
  ".github/SECURITY.md",
  ".github/CODE_OF_CONDUCT.md",
  ".github/SUPPORT.md",
] as const;

/** pnpm 自带的命令；文档提到它们不代表仓库脚本。 */
const PNPM_BUILTINS = new Set([
  "add",
  "config",
  "dlx",
  "env",
  "exec",
  "install",
  "ls",
  "root",
  "run",
  "store",
  "vitest",
  "why",
  "workspace",
]);

const CLI_EXAMPLE =
  /^(?:pnpm (?:cj|clean|deobfuscate|rebuild|restore)(?: --)?|node packages\/cj\/dist\/cli\.js) (.+)$/;

/** 文档会引用的仓库文件扩展名。 */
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

const root = process.cwd();

function read(relative: string) {
  return fs.readFileSync(path.join(root, relative), "utf-8");
}

function liveDocs() {
  const tracked = listFiles(
    root,
    [".github", "docs", "ontology", "packages", "scripts"],
    { extensions: [".md"] }
  ).map((file) => path.relative(root, file).split(path.sep).join("/"));

  return [...tracked, "AGENTS.md", "README.md"]
    .filter((file) => !SNAPSHOT_DOCS.has(file))
    .sort();
}

function scripts() {
  const manifests = [
    "package.json",
    ...fs
      .readdirSync(path.join(root, "packages"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `packages/${entry.name}/package.json`),
  ];

  return new Set(
    manifests.flatMap((file) => {
      // SAFETY: workspace manifests are read only for their optional `scripts` map.
      const { scripts: declared } = JSON.parse(read(file)) as {
        scripts?: Record<string, string>;
      };

      return Object.keys(declared ?? {});
    })
  );
}

/** 去掉围栏标记并把 `\` 续行拼接后的命令行。 */
function commandLines(markdown: string) {
  const lines: string[] = [];
  let fenced = false;

  for (const raw of markdown.split("\n")) {
    if (raw.trimStart().startsWith("```")) {
      fenced = !fenced;
      continue;
    }

    if (fenced && !raw.trimStart().startsWith("#")) {
      lines.push(raw.trimEnd());
    }
  }

  const joined: string[] = [];

  for (const line of lines) {
    if (line.endsWith("\\")) {
      joined.push(`${joined.pop() ?? ""}${line.slice(0, -1)} `);
    } else {
      joined.push(line);
    }
  }

  return joined;
}

/** 某个偏移量是否落在围栏代码块或行内反引号代码里。 */
function isInCode(markdown: string, offset: number) {
  const before = markdown.slice(0, offset);
  const line = before.slice(before.lastIndexOf("\n") + 1);

  if (line.includes("`")) {
    return true;
  }

  let fenced = false;

  for (const raw of before.split("\n")) {
    if (raw.trimStart().startsWith("```")) {
      fenced = !fenced;
    }
  }

  return fenced;
}

/** 反引号里相对于仓库根（或文档所在目录）的路径；`:12`、`#L12` 行号后缀被忽略。 */
function pathReferences(markdown: string) {
  return Array.from(markdown.matchAll(/`([^`\s]+)`/g)).flatMap((match) => {
    const token = match[1] ?? "";

    // Package specifiers such as `@cj/engine/closed.js` are not repository paths.
    if (!token.includes("/") || /[{}<>$*|@]/.test(token)) {
      return [];
    }

    const base = token.split(/[:#]/)[0] ?? "";

    return PATH_EXTENSIONS.has(path.posix.extname(base).slice(1)) ? [base] : [];
  });
}

function exists(document: string, reference: string) {
  const base = path.dirname(document);

  return [path.join(root, reference), path.join(root, base, reference)].some(
    (candidate) => fs.existsSync(candidate)
  );
}

/** 提取 Markdown 本地链接目标；外部 URL、锚点与代码占位符不参与路径校验。 */
function markdownLinkReferences(markdown: string) {
  const references: string[] = [];

  for (const match of markdown.matchAll(
    // oxlint-disable-next-line sonarjs/super-linear-regex -- bounded markdown link scanner over repository docs
    /!?\[[^\]]*\]\(([^)]+)\)/gu
  )) {
    const raw = (match[1] ?? "").trim().split(/\s+/u)[0] ?? "";

    if (
      raw.length === 0 ||
      /^(?:https?:|mailto:|#|<)/u.test(raw) ||
      raw.includes("${")
    ) {
      continue;
    }

    const target = raw.split(/[?#]/u)[0] ?? "";

    if (target.length > 0) {
      references.push(target);
    }
  }

  return references;
}

describe("documentation matches the repository", () => {
  const docs = liveDocs().map((file) => ({ file, text: read(file) }));

  it("mentions only pnpm scripts that exist", () => {
    const known = scripts();
    const unknown = docs.flatMap(({ file, text }) =>
      Array.from(text.matchAll(/\bpnpm ([a-z][\w:-]*)/g))
        .filter(
          (match) => match[0].includes("`") || isInCode(text, match.index)
        )
        .map((match) => match[1] ?? "")
        .filter((name) => !known.has(name) && !PNPM_BUILTINS.has(name))
        .map((name) => `${file}: pnpm ${name}`)
    );

    expect(unknown).toEqual([]);
  });

  it("keeps every cj command example parseable", () => {
    const rejected = docs.flatMap(({ file, text }) =>
      commandLines(text)
        .map((line) => CLI_EXAMPLE.exec(line.trim()))
        .flatMap((match) => {
          const args = (match?.[1] ?? "").split(/\s+/).filter(Boolean);

          if (args.length === 0 || args.some((arg) => /[<>[\]]/.test(arg))) {
            return [];
          }

          try {
            parseArgs(args);
            return [];
          } catch (error) {
            return [`${file}: ${args.join(" ")} → ${String(error)}`];
          }
        })
    );

    expect(rejected).toEqual([]);
  });

  it("keeps the CI gate matrix equal to the stage order", () => {
    const order: string[] = JSON.parse(
      read("packages/verification/src/vv/stage-order.json")
    ).order;
    const workflow = read(".github/workflows/reusable-ci.yml");
    const gated = workflow
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("- stage: "))
      .map((line) => line.slice("- stage: ".length));

    expect(gated).toEqual(order);
  });

  it("cites only repository paths that exist", () => {
    const missing = docs.flatMap(({ file, text }) =>
      pathReferences(text)
        .filter(
          (reference) =>
            !GENERATED_PREFIXES.some((prefix) => reference.includes(prefix))
        )
        .filter((reference) => !exists(file, reference))
        .map((reference) => `${file}: ${reference}`)
    );

    expect(missing).toEqual([]);
  });

  it("covers contributor docs and keeps their local links resolvable", () => {
    const covered = new Set(docs.map(({ file }) => file));
    const uncovered = CONTRIBUTOR_DOCS.filter((file) => !covered.has(file));
    const missing = docs.flatMap(({ file, text }) =>
      markdownLinkReferences(text)
        .filter((reference) => !exists(file, reference))
        .map((reference) => `${file}: ${reference}`)
    );

    expect(uncovered).toEqual([]);
    expect(covered.has(".github/CONTRIBUTING.md")).toBe(true);
    expect(missing).toEqual([]);
  });
});
