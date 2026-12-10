import fs from "node:fs";
import vm from "node:vm";

import { rebuildBundle } from "cj";
import { describe, expect, it } from "vitest";

interface CorpusBehavior {
  expression: string;
  value: unknown;
}

interface CorpusEntry {
  id: string;
  code: string;
  trial?: boolean;
  group?: string;
  contains?: string[];
  absent?: string[];
  refusals?: string[];
  behavior?: CorpusBehavior[];
}

const CASES: CorpusEntry[] = JSON.parse(
  fs.readFileSync(new URL("corpus.json", import.meta.url), "utf8")
);

const required: <T>(value: T | undefined, label: string) => T = (
  value,
  label
) => {
  if (value === undefined) {
    throw new Error(`missing ${label}`);
  }

  return value;
};

function normalize(code: string) {
  return code.replaceAll(/\s+/g, " ").trim();
}

function rebuild(entry: CorpusEntry) {
  return rebuildBundle(
    entry.code,
    entry.trial ? { transforms: { scalarPropagation: true } } : {}
  );
}

function run(code: string, expression: string) {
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
    const entry = required(
      CASES.find((item) => item.id === "cross-block/switch-same"),
      "cross-block case"
    );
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
