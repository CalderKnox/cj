import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { analyzeProgram } from "../../src/insights/index.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const SAMPLE = "sample/sojson.v7.js";
const MAX_MS = 5000;

describe("CJIR v2 analyzeProgram cost lane", () => {
  it("stays within the cold-cost budget on the frozen sample", () => {
    const code = fs.readFileSync(path.join(ROOT, SAMPLE), "utf8");

    for (let run = 0; run < 3; run++) {
      const started = Date.now();
      const report = analyzeProgram(code, { budgets: { maxNodes: 5000 } });
      const elapsed = Date.now() - started;

      expect(report.analyses).toBeTruthy();
      expect(elapsed).toBeLessThan(MAX_MS);
    }
  });
});
