import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

/**
 * "有意改变输出时说明原因并刷新基线" 的可执行形式：CI 在 PR 改动
 * V&V 基线或阈值时，要求 PR 描述里有一节说明。
 */

const script = path.resolve(".github/scripts/assert-baseline-rationale.mjs");
const baseline = "packages/verification/src/vv/baselines/detection.json";
const rationale = [
  "## 3. 验证证据",
  "",
  "- [ ] 若输出有意变化：已说明原因，并单独刷新基线 / golden。",
  "",
  "### Baseline change: detection baseline",
  "",
  "Only generatedAt and configHash moved because the scan root changed to the",
  "verification package; no finding, threshold or corpus hash changed.",
].join("\n");
const directories: string[] = [];

function assertRationale(changed: string, body: string) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cj-rationale-"));

  directories.push(directory);

  const files = path.join(directory, "changed.txt");
  const description = path.join(directory, "body.md");

  fs.writeFileSync(files, changed);
  fs.writeFileSync(description, body);

  return spawnSync(process.execPath, [script, files, description], {
    encoding: "utf8",
  });
}

describe("assert-baseline-rationale", () => {
  afterEach(() => {
    for (const directory of directories.splice(0)) {
      fs.rmSync(directory, { force: true, recursive: true });
    }
  });

  it("passes when no baseline or threshold file changed", () => {
    const result = assertRationale("packages/cj/src/cli.ts\n", "");

    expect(result.status, result.stderr).toBe(0);
  });

  it("rejects a baseline change without a rationale section", () => {
    const result = assertRationale(baseline, "## Summary\n\nRefactors.\n");

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(baseline);
    expect(result.stderr).toMatch(/rationale/u);
  });

  it("accepts a rationale under a heading that names the baseline", () => {
    const result = assertRationale(
      `${baseline}\npackages/verification/src/vv/config.json\n`,
      rationale
    );

    expect(result.status, result.stderr).toBe(0);
  });

  it("guards the analysis LOC budget baseline", () => {
    const result = assertRationale(
      "packages/verification/src/analysis/loc-budget.test.ts\n",
      "## Summary\n\nRoutine refactor.\n"
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/loc-budget\.test\.ts/u);
  });

  it("accepts a rationale for the analysis LOC budget baseline", () => {
    const result = assertRationale(
      "packages/verification/src/analysis/loc-budget.test.ts\n",
      [
        "## Summary",
        "",
        "### Baseline change: analysis LOC budget",
        "",
        "The analysis LOC budget moved because the new guard adds explicit rejection paths; no analysis logic was relaxed.",
      ].join("\n")
    );

    expect(result.status, result.stderr).toBe(0);
  });

  it("does not count template comments or unchecked checkboxes", () => {
    const result = assertRationale(
      baseline,
      [
        "<!-- 写明哪些值有意变化、为什么这不是为了让失败消失，以及对应的输出或证据变化。 -->",
        "### 基线 / 阈值变更原因",
        "- [ ] 若输出有意变化：已说明原因，并单独刷新基线 / golden。",
        "待补",
      ].join("\n")
    );

    expect(result.status).toBe(1);
  });

  it("does not accept a rationale placed under an unrelated heading", () => {
    const result = assertRationale(
      baseline,
      ["## Summary", "", rationale.slice(rationale.indexOf("Only")), ""].join(
        "\n"
      )
    );

    expect(result.status).toBe(1);
  });

  it("accepts an English rationale outside complete HTML comments", () => {
    const result = assertRationale(
      baseline,
      [
        "<!-- Describe the intentional baseline change here. -->",
        "### Baseline change: detection baseline",
        "<!-- Reminder: explain which values moved and why. -->",
        "Only generatedAt moved because the scan root changed to the verification package; no threshold changed.",
      ].join("\n")
    );

    expect(result.status, result.stderr).toBe(0);
  });

  it("accepts a Chinese rationale outside complete HTML comments", () => {
    const result = assertRationale(
      baseline,
      [
        "<!-- 模板：请说明基线变化原因。 -->",
        "### 基线 / 阈值变更原因",
        "阈值从零点八上调到零点八五，因为新增语料使旧阈值产生误报，已在验证记录中说明输出变化与证据。",
      ].join("\n")
    );

    expect(result.status, result.stderr).toBe(0);
  });

  it("rejects a rationale made of an unclosed HTML comment with filler", () => {
    const result = assertRationale(
      baseline,
      `## Baseline\n<!--\n${"填充".repeat(30)}`
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Found 0 characters/u);
  });

  it("rejects consecutive HTML comments even with filler", () => {
    const result = assertRationale(
      baseline,
      [
        "## Baseline",
        `<!-- ${"填充".repeat(30)} --><!-- ${"填充".repeat(30)} -->`,
      ].join("\n")
    );

    expect(result.status).toBe(1);
  });

  it("rejects a complete comment followed by an unclosed comment", () => {
    const result = assertRationale(
      baseline,
      [
        "## Baseline",
        `<!-- ${"填充".repeat(30)} -->`,
        `<!-- ${"填充".repeat(30)}`,
      ].join("\n")
    );

    expect(result.status).toBe(1);
  });

  it("rejects a pure template rationale", () => {
    const result = assertRationale(
      baseline,
      [
        "## Summary",
        "",
        "### 基线 / 阈值变更原因",
        "<!-- 写明哪些值有意变化、为什么这不是为了让失败消失，以及对应的输出或证据变化。 -->",
      ].join("\n")
    );

    expect(result.status).toBe(1);
  });

  it("rejects whitespace-only rationale", () => {
    const result = assertRationale(baseline, "## Baseline\n\n   \t  \n\n");

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Found 0 characters/u);
  });

  it("rejects a rationale made only of unchecked checkboxes", () => {
    const result = assertRationale(
      baseline,
      [
        "### Baseline change",
        `- [ ] ${"填充".repeat(30)}`,
        `  - [ ] ${"填充".repeat(30)}`,
      ].join("\n")
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Found 0 characters/u);
  });

  it("rejects a rationale below the effective character threshold", () => {
    const result = assertRationale(
      baseline,
      `## Baseline\n${"a".repeat(39)}\n`
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Found 39 characters/u);
  });

  it("accepts a rationale at the effective character threshold", () => {
    const result = assertRationale(
      baseline,
      `## Baseline\n${"a".repeat(40)}\n`
    );

    expect(result.status, result.stderr).toBe(0);
  });

  it.each(["<!--->", "<!-->", "<!-- note --!>"])(
    "accepts a rationale after the HTML comment close form %s",
    (comment) => {
      const result = assertRationale(
        baseline,
        `## Baseline\n${comment}\n${"a".repeat(40)}\n`
      );

      expect(result.status, result.stderr).toBe(0);
    }
  );

  it.each([
    ["incomplete --! close", `<!-- note --! ${"填充".repeat(30)}`],
    ["non-leading arrow", `<!-- note -> ${"填充".repeat(30)}`],
  ])("rejects a truly unclosed HTML comment (%s)", (_name, comment) => {
    const result = assertRationale(baseline, `## Baseline\n${comment}`);

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Found 0 characters/u);
  });

  it("reports a usage error for missing arguments", () => {
    const result = spawnSync(process.execPath, [script], { encoding: "utf8" });

    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/usage:/u);
  });
});
