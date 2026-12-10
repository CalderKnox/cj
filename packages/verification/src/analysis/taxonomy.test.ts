import fs from "node:fs";
import path from "node:path";

import {
  ANALYSIS_LAYERS,
  validateAnalysisLayers,
} from "@cj/analysis/taxonomy.js";
import { describe, expect, it } from "vitest";

const ANALYSIS_DIR = path.resolve(
  import.meta.dirname,
  "../../../../packages/analysis/src"
);

/** 读取层在拓扑序中的下标；夹具保证每个层 id 都已登记。 */
function orderOf(order: ReadonlyMap<string, number>, id: string) {
  const index = order.get(id);

  if (index === undefined) {
    throw new Error(`layer ${id} has no order`);
  }

  return index;
}

/**
 * 通过 `-` 后缀拆出的 pass 内部 helper 不是独立分析层。
 * `abstract-interpretation.js` 是公开层名，不能按前缀误伤。
 */
function stemOf(file: string) {
  return file.replace(/\.(?:js|ts)$/, "");
}

function isHelperModule(file: string) {
  const stem = stemOf(file);

  if (stem === "abstract-interpretation" || stem === "references") {
    return false;
  }

  return (
    stem.startsWith("reference-") ||
    stem.startsWith("insight-") ||
    stem.startsWith("dataflow-") ||
    stem.startsWith("abstract-") ||
    stem.startsWith("constraint-") ||
    stem.startsWith("symbolic-") ||
    stem.startsWith("taint-")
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
    const listed = new Set(
      ANALYSIS_LAYERS.map((layer) => stemOf(layer.module))
    );

    const infrastructure = new Set([
      "lattice",
      "taxonomy",
      "report",
      "cross-validate",
      "eff",
      "op-ast",
      "op-symbol",
      "call-shape",
      "call-op",
      "call-resolve",
      "call-boundary",
      "ir-verify",
      "ir",
      "ir-core",
      "ir-ops",
      "ir-lower",
      "ir-lift",
      "ir-cfg",
      "ir-dataflow",
      "ir-print",
      "cdg",
      "cpg",
      "cpg-graph",
      "dug",
      "cpg-query",
      "cpg-verify",
      "cfa",
      "constraints",
      "type-system",
      "probe-plan",
      "insight-taxonomy",
      "insight",
      "cpg-mlir",
      "restore-evidence",
      "program-analysis",
      "analysis-types",
      "patterns",
      "trace",
      "fuzz",
    ]);

    const files = fs
      .readdirSync(ANALYSIS_DIR)
      .filter((file) => /\.(?:js|ts)$/.test(file))
      .filter((file) => !infrastructure.has(stemOf(file)))
      .filter((file) => !isHelperModule(file));

    for (const file of files) {
      expect(
        listed.has(stemOf(file)),
        `module ${file} is not claimed by any MECE layer`
      ).toBe(true);
    }

    for (const module of listed) {
      expect(
        [".js", ".ts"].some((extension) =>
          fs.existsSync(path.join(ANALYSIS_DIR, `${module}${extension}`))
        ),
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
        ).toBeLessThan(orderOf(order, layer.id));
      }
    }
  });

  it("enforces one-way package dependencies", () => {
    const packages = path.resolve(ANALYSIS_DIR, "..", "..");
    const analysis = walkFiles(ANALYSIS_DIR);
    const engine = walkFiles(path.join(packages, "engine", "src"));
    const core = walkFiles(path.join(packages, "core", "src"));

    for (const file of analysis) {
      const source = fs.readFileSync(file, "utf8");

      expect(source, `${path.basename(file)} imports restore`).not.toMatch(
        /from\s+["']@cj\/restore(?:\/|["'])/
      );
    }

    for (const file of engine) {
      const source = fs.readFileSync(file, "utf8");

      expect(
        source,
        `${path.basename(file)} imports a higher layer`
      ).not.toMatch(/from\s+["']@cj\/(?:analysis|restore)(?:\/|["'])/);
      expect(source, `${path.basename(file)} imports Babel`).not.toMatch(
        /from\s+["']@babel\//
      );
    }

    for (const file of core) {
      const source = fs.readFileSync(file, "utf8");

      expect(
        source,
        `${path.basename(file)} imports a higher layer`
      ).not.toMatch(/from\s+["']@cj\/(?:engine|analysis|restore)(?:\/|["'])/);
    }
  });
});

/**
 * @param {string} dir
 */
function walkFiles(dir: string) {
  const result: string[] = [];

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      result.push(...walkFiles(file));
    } else if (/\.(?:js|ts)$/.test(entry.name)) {
      result.push(file);
    }
  }

  return result;
}
