import path from "node:path";

import { describe, expect, it } from "vitest";

import { listFiles, rel } from "./vv/harness/files.js";

describe("workspace source layout", () => {
  const root = process.cwd();
  const sources = listFiles(root, ["packages"], {
    extensions: [".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"],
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
});
