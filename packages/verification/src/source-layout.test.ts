import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { listFiles, rel } from "./vv/harness/files.js";

/** 一个 workspace 包允许导入的 workspace 包。 */
interface DependencyRule {
  readonly allows: readonly string[];
  readonly pkg: string;
}

/** 单向依赖图：每个包只能导入 `allows` 列出的包（或自身）。 */
const ALLOWED_DEPENDENCIES: readonly DependencyRule[] = [
  { allows: ["core"], pkg: "analysis" },
  { allows: ["analysis", "core", "engine", "restore"], pkg: "cj" },
  { allows: [], pkg: "core" },
  { allows: [], pkg: "engine" },
  { allows: ["analysis", "core", "engine"], pkg: "restore" },
  {
    allows: ["analysis", "cj", "core", "engine", "restore"],
    pkg: "verification",
  },
];

/**
 * rebuild 在流水线之外追加的结构 pass；它们是 transformer 目录之外
 * 唯一允许定义 Babel visitor 的文件。
 */
const INLINE_VISITOR_FILES = new Set([
  "packages/restore/src/rebuild.ts",
  "packages/restore/src/verified-reduction.ts",
]);

const SOURCE_EXTENSIONS = [
  ".js",
  ".mjs",
  ".cjs",
  ".jsx",
  ".ts",
  ".mts",
  ".cts",
  ".tsx",
];

function packageOf(file: string) {
  return /^packages\/([^/]+)\/src\//.exec(file)?.[1];
}

/** 源码的双引号字符串字面量里出现的 workspace 包说明符（`cj` 或 `@cj/<name>`）。 */
function workspaceImports(source: string) {
  return source
    .split('"')
    .filter((_, index) => index % 2 === 1)
    .flatMap((literal) => {
      const match = /^(?:@cj\/|)([a-z]+)(?:\/|$)/.exec(literal);

      return match?.[1] && (literal.startsWith("@cj/") || match[1] === "cj")
        ? [match[1]]
        : [];
    });
}

describe("workspace source layout", () => {
  const root = process.cwd();
  const sources = listFiles(root, ["packages"], {
    extensions: SOURCE_EXTENSIONS,
  })
    .map((file) => rel(root, file).split(path.sep).join("/"))
    .filter((file) => /^packages\/[^/]+\/src\//.test(file));

  it("keeps runnable JavaScript tooling out of TypeScript package sources", () => {
    // agent-text/ holds standalone Node probes that tsc does not check.
    expect(
      sources.filter(
        (file) =>
          /\.(?:js|mjs|cjs|jsx)$/.test(file) &&
          !file.startsWith("packages/verification/src/agent-text/")
      )
    ).toEqual([]);
  });

  it("keeps test files in the verification package", () => {
    expect(
      sources.filter(
        (file) =>
          /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file) &&
          !file.startsWith("packages/verification/src/")
      )
    ).toEqual([]);
  });

  it("keeps package dependencies one-way", () => {
    const offending = ALLOWED_DEPENDENCIES.flatMap(({ allows, pkg }) =>
      sources
        .filter((file) => packageOf(file) === pkg && !file.endsWith(".d.ts"))
        .flatMap((file) =>
          workspaceImports(fs.readFileSync(path.join(root, file), "utf-8"))
            .filter((name) => name !== pkg && !allows.includes(name))
            .map((name) => `${file} imports ${name}`)
        )
    );

    expect(offending).toEqual([]);
  });

  it("keeps Babel visitors inside the transformer directory", () => {
    expect(
      sources.filter(
        (file) =>
          packageOf(file) === "restore" &&
          !file.startsWith("packages/restore/src/transformer/") &&
          !INLINE_VISITOR_FILES.has(file) &&
          /\bvisitor\s*:/.test(fs.readFileSync(path.join(root, file), "utf-8"))
      )
    ).toEqual([]);
  });

  it("keeps the public barrel limited to re-exports", () => {
    const barrel = fs
      .readFileSync(path.join(root, "packages/cj/src/index.ts"), "utf-8")
      .replaceAll(/\/\*[^]*?\*\//g, "")
      .replaceAll(/\/\/[^\n]*/g, "");
    const statements = barrel.split(";").map((text) => text.trim());
    const ownLogic = statements.filter(
      (text) =>
        text !== "" &&
        !/^export\s+(?:type\s+)?\{[^}]*\}\s+from\s+"[^"]+"$/.test(
          text.replaceAll(/\s+/g, " ")
        )
    );

    expect(ownLogic).toEqual([]);
  });
});
