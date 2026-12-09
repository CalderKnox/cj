import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  ANALYSIS_LAYERS,
  validateAnalysisLayers,
} from "../../src/insights/taxonomy.js";

const ANALYSIS_DIR = path.resolve(import.meta.dirname, "../../src/insights");

/**
 * 通过 `-` 后缀拆出的 pass 内部 helper 不是独立分析层。
 * `abstract-interpretation.js` 是公开层名，不能按前缀误伤。
 */
function isHelperModule(file) {
  if (file === "abstract-interpretation.js") {
    return false;
  }

  return (
    file.startsWith("dataflow-") ||
    file.startsWith("abstract-") ||
    file.startsWith("symbolic-") ||
    file.startsWith("taint-")
  );
}

describe("analysis taxonomy (MECE)", () => {
  it("has unique layer ids and module ownership", () => {
    const ids = ANALYSIS_LAYERS.map((layer) => layer.id);
    const modules = ANALYSIS_LAYERS.map((layer) => layer.module);

    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(modules).size).toBe(modules.length);
  });

  it("has no unknown or cyclic dependencies", () => {
    const result = validateAnalysisLayers();
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("maps every analysis module to exactly one layer", () => {
    const listed = new Set(ANALYSIS_LAYERS.map((layer) => layer.module));

    const infrastructure = new Set([
      "lattice.js",
      "taxonomy.js",
      "report.js",
      "cross-validate.js",
      "eff.js",
      "op-ast.js",
      "op-symbol.js",
      "call-shape.js",
      "call-op.js",
      "call-resolve.js",
      "call-boundary.js",
      "ir-verify.js",
      "ir.js",
      "ir-core.js",
      "ir-ops.js",
      "ir-lower.js",
      "ir-lift.js",
      "ir-cfg.js",
      "ir-dataflow.js",
      "ir-print.js",
      "cdg.js",
      "cpg.js",
      "cpg-graph.js",
      "dug.js",
      "cpg-query.js",
      "cpg-verify.js",
      "cfa.js",
      "constraints.js",
      "type-system.js",
      "probe-plan.js",
      "insight-taxonomy.js",
      "insight.js",
      "cpg-mlir.js",
      "restore-evidence.js",
      "program-analysis.js",
      "patterns.js",
      "trace.js",
      "fuzz.js",
    ]);

    const files = fs
      .readdirSync(ANALYSIS_DIR)
      .filter((file) => file.endsWith(".js"))
      .filter((file) => !infrastructure.has(file))
      .filter((file) => !isHelperModule(file));

    for (const file of files) {
      expect(
        listed.has(file),
        `module ${file} is not claimed by any MECE layer`
      ).toBe(true);
    }

    for (const module of listed) {
      expect(
        fs.existsSync(path.join(ANALYSIS_DIR, module)),
        `${module} is missing`
      ).toBe(true);
    }
  });

  it("keeps higher layers depending only on lower layers", () => {
    const order = new Map(
      ANALYSIS_LAYERS.map((layer, index) => [layer.id, index])
    );

    for (const layer of ANALYSIS_LAYERS) {
      for (const dependency of layer.dependsOn) {
        expect(
          order.get(dependency),
          `${layer.id} -> ${dependency}`
        ).toBeLessThan(order.get(layer.id));
      }
    }
  });

  it("does not let insights or engine import restore", () => {
    const srcDir = path.resolve(ANALYSIS_DIR, "..");
    const insights = walkFiles(ANALYSIS_DIR);
    const engine = walkFiles(path.join(srcDir, "engine"));
    const shared = walkFiles(path.join(srcDir, "shared"));

    for (const file of insights) {
      const source = fs.readFileSync(file, "utf8");

      expect(source, `${path.basename(file)} imports restore`).not.toMatch(
        /from\s+"(?:\.\.\/)+restore\//
      );
    }

    for (const file of engine) {
      const source = fs.readFileSync(file, "utf8");

      expect(
        source,
        `${path.basename(file)} imports insights/restore`
      ).not.toMatch(/from\s+"(?:\.\.\/)+(?:insights|restore)\//);
      expect(source, `${path.basename(file)} imports Babel`).not.toMatch(
        /from\s+"@babel\//
      );
    }

    for (const file of shared) {
      const source = fs.readFileSync(file, "utf8");

      expect(
        source,
        `${path.basename(file)} imports a higher layer`
      ).not.toMatch(/from\s+"\.\.\//);
    }
  });
});

/**
 * @param {string} dir
 * @returns {string[]}
 */
function walkFiles(dir) {
  const result = [];

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      result.push(...walkFiles(file));
    } else if (entry.name.endsWith(".js")) {
      result.push(file);
    }
  }

  return result;
}
