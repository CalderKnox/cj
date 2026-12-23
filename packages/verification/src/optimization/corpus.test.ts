import fs from "node:fs";

import type { JsonSerializable } from "@cj/engine/hash.js";
import { rebuildBundle } from "cj";
import { describe, expect, it } from "vitest";

import { normalize, evaluateExpression as run } from "../fixture-execution.js";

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

function isRecord(
  value: JsonSerializable | undefined
): value is Record<string, JsonSerializable> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireText(value: JsonSerializable | undefined, label: string) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`optimization corpus ${label} must be a non-empty string`);
  }

  return value;
}

function optionalTextList(value: JsonSerializable | undefined, label: string) {
  if (value === undefined) {
    return null;
  }

  if (!Array.isArray(value)) {
    throw new Error(`optimization corpus ${label} must be an array of strings`);
  }

  const items: string[] = [];

  for (const item of value) {
    if (typeof item !== "string") {
      throw new Error(
        `optimization corpus ${label} must be an array of strings`
      );
    }

    items.push(item);
  }

  return items;
}

function validateBehavior(value: JsonSerializable | undefined, label: string) {
  if (value === undefined) {
    return null;
  }

  if (!Array.isArray(value)) {
    throw new Error(`optimization corpus ${label} must be an array`);
  }

  const behaviors: CorpusBehavior[] = [];

  for (const [index, item] of value.entries()) {
    if (!isRecord(item)) {
      throw new Error(
        `optimization corpus ${label}[${index}] must be an object`
      );
    }

    const expression = requireText(
      item.expression,
      `${label}[${index}] expression`
    );

    if (!("value" in item)) {
      throw new Error(
        `optimization corpus ${label}[${index}] must record an expected value`
      );
    }

    behaviors.push({ expression, value: item.value });
  }

  return behaviors;
}

function validateEntry(value: JsonSerializable, index: number) {
  if (!isRecord(value)) {
    throw new Error(`optimization corpus entry ${index} must be an object`);
  }

  const label = `entry ${index}`;
  const entry: CorpusEntry = {
    id: requireText(value.id, `${label} id`),
    code: requireText(value.code, `${label} code`),
  };

  if (value.trial !== undefined) {
    if (typeof value.trial !== "boolean") {
      throw new Error(`optimization corpus ${label} trial must be boolean`);
    }

    entry.trial = value.trial;
  }

  if (value.group !== undefined) {
    entry.group = requireText(value.group, `${label} group`);
  }

  const contains = optionalTextList(value.contains, `${label} contains`);
  const absent = optionalTextList(value.absent, `${label} absent`);
  const refusals = optionalTextList(value.refusals, `${label} refusals`);
  const behavior = validateBehavior(value.behavior, `${label} behavior`);

  if (contains !== null) entry.contains = contains;
  if (absent !== null) entry.absent = absent;
  if (refusals !== null) entry.refusals = refusals;
  if (behavior !== null) entry.behavior = behavior;

  return entry;
}

function validateCorpus(raw: JsonSerializable) {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("optimization corpus must be a non-empty array");
  }

  const entries = raw.map((entry, index) => validateEntry(entry, index));
  const ids = new Set(entries.map((entry) => entry.id));

  if (ids.size !== entries.length) {
    throw new Error("optimization corpus ids must be unique");
  }

  return entries;
}

const rawCorpus: JsonSerializable = JSON.parse(
  fs.readFileSync(new URL("corpus.json", import.meta.url), "utf8")
);
const CASES: CorpusEntry[] = validateCorpus(rawCorpus);

const required: <T>(value: T | undefined, label: string) => T = (
  value,
  label
) => {
  if (value === undefined) {
    throw new Error(`missing ${label}`);
  }

  return value;
};

function rebuild(entry: CorpusEntry) {
  return rebuildBundle(
    entry.code,
    entry.trial ? { transforms: { scalarPropagation: true } } : {}
  );
}

describe("frozen optimization corpus", () => {
  it("loads a non-empty corpus with a validated schema", () => {
    expect(CASES.length).toBeGreaterThan(0);
    expect(new Set(CASES.map((entry) => entry.id)).size).toBe(CASES.length);

    for (const entry of CASES) {
      expect(entry.id.length).toBeGreaterThan(0);
      expect(entry.code.length).toBeGreaterThan(0);

      for (const check of entry.behavior ?? []) {
        expect(check.expression.length).toBeGreaterThan(0);
        expect("value" in check).toBe(true);
      }
    }
  });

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
