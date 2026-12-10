import fs from "node:fs";
import path from "node:path";

import { analyzeProgram } from "@cj/analysis";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../../../..");
const SAMPLE = "sample/sojson.v7.js";
const MAX_MS = 5000;

describe("CJIR v2 analyzeProgram cost lane", () => {
  it("stays within the cold-cost budget on the frozen sample", () => {
    const code = fs.readFileSync(path.join(ROOT, SAMPLE), "utf8");

    for (let run = 0; run < 3; run++) {
      const started = Date.now();
      const budgets = { maxNodes: 5000, maxPaths: 64 } satisfies Record<
        string,
        number
      >;
      const report = analyzeProgram(code, { budgets });
      const elapsed = Date.now() - started;

      expect(report.analyses).toBeTruthy();
      expect(elapsed).toBeLessThan(MAX_MS);
    }
  });
});
