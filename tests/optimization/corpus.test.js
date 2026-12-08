import fs from "node:fs";
import vm from "node:vm";

import { describe, expect, it } from "vitest";

import { rebuildBundle } from "../../src/index.js";

const CASES = JSON.parse(
  fs.readFileSync(new URL("corpus.json", import.meta.url), "utf8")
);

function normalize(code) {
  return code.replaceAll(/\s+/g, " ").trim();
}

function rebuild(entry) {
  return rebuildBundle(
    entry.code,
    entry.trial ? { transforms: { scalarPropagation: true } } : {}
  );
}

function run(code, expression) {
  return vm.runInNewContext(
    `(() => { ${code}; return (${expression}); })()`,
    {},
    {
      timeout: 1000,
    }
  );
}

describe("frozen optimization corpus", () => {
  for (const entry of CASES) {
    it(`${entry.id} stays verified and preserves behavior`, () => {
      const result = rebuild(entry);
      const output = normalize(result.code);

      expect(result.audit.status).toBe("verified");

      for (const text of entry.contains ?? []) {
        expect(output).toContain(text);
      }

      for (const text of entry.absent ?? []) {
        expect(output).not.toContain(text);
      }

      for (const code of entry.refusals ?? []) {
        expect(result.audit.refusals.map((item) => item.code)).toContain(code);
      }

      for (const check of entry.behavior ?? []) {
        expect(run(result.code, check.expression)).toBe(check.value);
      }
    });
  }

  it("records at least one verified cross-block recovery over the default entry", () => {
    const entry = CASES.find((item) => item.id === "cross-block/switch-same");
    const baseline = normalize(rebuildBundle(entry.code).code);
    const trial = rebuild(entry);

    expect(baseline).toContain("return x + 1;");
    expect(normalize(trial.code)).toContain("return 8;");
    expect(trial.audit.transforms.scalarReplacement).toBeGreaterThan(0);
  });

  it("keeps regression cases byte-stable between default and trial", () => {
    for (const entry of CASES.filter((item) => item.group === "regression")) {
      const baseline = normalize(rebuildBundle(entry.code).code);
      const trial = normalize(
        rebuildBundle(entry.code, {
          transforms: { scalarPropagation: true },
        }).code
      );

      expect(trial).toBe(baseline);
    }
  });

  it("is deterministic across repeated trial runs", () => {
    for (const entry of CASES.filter((item) => item.trial)) {
      const first = rebuild(entry);
      const second = rebuild(entry);

      expect(second.code).toBe(first.code);
      expect(second.audit.transforms).toEqual(first.audit.transforms);
    }
  });
});
