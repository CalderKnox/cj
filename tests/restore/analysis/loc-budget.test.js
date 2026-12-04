import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const ANALYSIS = path.resolve(
  import.meta.dirname,
  "../../../src/restore/analysis"
);
const BASELINE = 15110;

function analysisFiles() {
  return fs.readdirSync(ANALYSIS).filter((file) => file.endsWith(".js"));
}

function lineCount(file) {
  const source = fs.readFileSync(path.join(ANALYSIS, file), "utf8");

  return source.split("\n").length - (source.endsWith("\n") ? 1 : 0);
}

describe("analysis LOC budget", () => {
  it("keeps the analysis module at or below the pre-Cut-0 baseline", () => {
    const total = analysisFiles().reduce(
      (sum, file) => sum + lineCount(file),
      0
    );

    expect(total).toBeLessThanOrEqual(BASELINE);
  });

  it("removes the replaced split-authority bodies from their old owners", () => {
    const removed = {
      "effect-model.js": [
        "function isMetaCallee",
        "function isEnvCallee",
        "const ENV_CALLEES",
      ],
      "references.js": [
        "export function accessPathOf",
        "function rootBindingOf",
        "function staticPropertyName",
      ],
      "callgraph.js": [
        "function resolveCallee",
        "function resolveMethodCallee",
        "function hasMemberMutation",
        "function staticPropertyName",
        "function staticPropertyKey",
      ],
      "symbolic-evaluate.js": [
        "function staticCalleeName",
        "function accessNameOf",
        "function staticKeyName",
      ],
    };

    for (const [file, symbols] of Object.entries(removed)) {
      const source = fs.readFileSync(path.join(ANALYSIS, file), "utf8");

      for (const symbol of symbols) {
        expect(source, `${file} still defines ${symbol}`).not.toContain(symbol);
      }
    }
  });

  it("does not import execution or IO modules", () => {
    const forbidden = [
      "node:vm",
      "node:fs",
      "node:child_process",
      "node:worker_threads",
    ];

    for (const file of analysisFiles()) {
      const source = fs.readFileSync(path.join(ANALYSIS, file), "utf8");

      for (const name of forbidden) {
        expect(source, `${file} imports ${name}`).not.toContain(`"${name}"`);
      }

      expect(source, `${file} constructs code`).not.toMatch(
        /\bnew\s+Function\s*\(/
      );
      expect(source, `${file} uses require`).not.toMatch(/\brequire\s*\(/);
    }
  });

  it("uses one binding table in the analyzeProgram path", () => {
    const index = fs.readFileSync(path.join(ANALYSIS, "index.js"), "utf8");

    expect(index.match(/createBindingTable\(\)/g) ?? []).toHaveLength(1);
    expect(index).toContain("referencesById");
  });
});
