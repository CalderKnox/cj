import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { apiCompatLane, captureApi } from "./checks/api-compat.js";
import { DEFAULT_CONFIG } from "./config.js";
import { hashCorpus, loadCorpus } from "./corpus/index.js";
import type { CorpusCase } from "./corpus/index.js";
import { computePayloadHash } from "./evidence.js";
import {
  compareText,
  describeValue,
  describeValueDetailed,
  hashJson,
  sha256,
  stableStringify,
} from "./harness/stable.js";
import { check, countBy, summarizeChecks } from "./stages/helpers.js";

const directories: string[] = [];

function makeTempDir() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cj-vv-integrity-"));

  directories.push(directory);

  return directory;
}

function corpusCase(id: string, code = "var a = 1;") {
  const value: CorpusCase = {
    id,
    kind: "semantic",
    code,
    options: {},
    capabilities: {},
  };

  return value;
}

function apiContext(cwd: string) {
  return {
    cwd,
    config: {
      check: { ...DEFAULT_CONFIG.check, apiBaseline: "api.json" },
    },
  };
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    fs.rmSync(directory, { force: true, recursive: true });
  }
});

interface CycleNode {
  self?: CycleNode;
}

describe("stable serialization and evidence binding", () => {
  it("keeps an own __proto__ key instead of mutating the prototype", () => {
    const value: unknown = JSON.parse('{"__proto__":{"polluted":true},"a":1}');

    expect(stableStringify(value)).toBe(
      '{"__proto__":{"polluted":true},"a":1}'
    );
    expect(Object.getOwnPropertyDescriptor(value, "__proto__")).toBeDefined();
    expect(Reflect.get(Object.prototype, "polluted")).toBeUndefined();
    expect(hashJson(value)).not.toBe(hashJson({ a: 1 }));
  });

  it("binds own __proto__ payload fields into computePayloadHash", () => {
    const baseline: unknown = JSON.parse(
      '{"summary":{"total":1},"__proto__":{"revision":1}}'
    );
    const tampered: unknown = JSON.parse(
      '{"summary":{"total":1},"__proto__":{"revision":2}}'
    );
    const plain: unknown = JSON.parse('{"summary":{"total":1}}');

    expect(computePayloadHash(baseline)).not.toBe(computePayloadHash(plain));
    expect(computePayloadHash(tampered)).not.toBe(computePayloadHash(baseline));
  });

  it("mirrors JSON toJSON and boxed primitive semantics", () => {
    const inner = {
      toJSON(key: string) {
        return { key, sawThis: this === inner };
      },
    };
    const value = {
      z: new Date(0),
      a: new Object(3),
      b: new Object("x"),
      c: new Object(false),
      d: inner,
      e: [{ toJSON: () => {} }, undefined],
      f: { toJSON: () => {} },
    };

    expect(stableStringify(value)).toBe(
      '{"a":3,"b":"x","c":false,"d":{"key":"d","sawThis":true},"e":[null,null],"z":"1970-01-01T00:00:00.000Z"}'
    );
    expect(stableStringify(new Date(0))).toBe('"1970-01-01T00:00:00.000Z"');
    expect(stableStringify([inner])).toBe('[{"key":"0","sawThis":true}]');
    expect(hashJson(new Date(0))).not.toBe(hashJson({}));
  });

  it("serializes objects with a spoofed Symbol.toStringTag as plain objects", () => {
    const spoofed = { [Symbol.toStringTag]: "Number", a: 1 };

    expect(stableStringify(spoofed)).toBe('{"a":1}');
  });

  it("rejects circular values with a controlled TypeError instead of overflowing", () => {
    const objectCycle: CycleNode = {};
    objectCycle.self = objectCycle;

    expect(() => stableStringify(objectCycle)).toThrow(TypeError);
    expect(() => stableStringify(objectCycle)).toThrow(/circular/i);

    const arrayCycle: unknown[] = [];
    arrayCycle.push(arrayCycle);

    expect(() => stableStringify(arrayCycle)).toThrow(TypeError);
    expect(() => stableStringify(arrayCycle)).toThrow(/circular/i);

    const shared = { a: 1 };

    expect(stableStringify([shared, shared])).toBe('[{"a":1},{"a":1}]');
  });

  it("describes invalid dates and spoofed built-in tags without throwing", () => {
    expect(describeValue(new Date(Number.NaN))).toBe("Date(Invalid Date)");

    const detailed = describeValueDetailed({
      when: new Date(Number.NaN),
      ok: true,
    });

    expect(detailed.text).toBe("{ok:true,when:Date(Invalid Date)}");
    expect(detailed.truncated).toBe(false);

    const spoofed = {
      date: { [Symbol.toStringTag]: "Date" },
      error: { [Symbol.toStringTag]: "Error" },
      map: { [Symbol.toStringTag]: "Map" },
      regexp: { [Symbol.toStringTag]: "RegExp" },
      set: { [Symbol.toStringTag]: "Set" },
    };

    expect(describeValue(spoofed)).toBe(
      "{date:{},error:{},map:{},regexp:{},set:{}}"
    );
    expect(describeValue(Object.create(Date.prototype))).toBe("{}");
  });
});

describe("prototype-safe check aggregation", () => {
  it("counts prototype-named values without mutating Object.prototype", () => {
    const counts = countBy(
      [
        { name: "__proto__" },
        { name: "constructor" },
        { name: "toString" },
        { name: "__proto__" },
      ],
      "name"
    );

    expect(Object.getPrototypeOf(counts)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(counts, "__proto__")?.value).toBe(2);
    expect(Reflect.get(counts, "constructor")).toBe(1);
    expect(Reflect.get(counts, "toString")).toBe(1);
    expect("polluted" in counts).toBe(false);
  });

  it("summarizes prototype-named checks without prototype pollution", () => {
    const passBefore = Reflect.get(Object.prototype, "pass");
    const summary = summarizeChecks([
      {
        checks: [
          check("__proto__", "pass"),
          check("constructor", "fail"),
          check("__proto__", "skip"),
        ],
      },
    ]);

    expect(summary.totals).toEqual({ pass: 1, fail: 1, skip: 1 });
    expect(Object.getPrototypeOf(summary.byName)).toBe(Object.prototype);
    expect(Object.hasOwn(summary.byName, "__proto__")).toBe(true);
    expect(Reflect.get(summary.byName, "__proto__")).toEqual({
      pass: 1,
      fail: 0,
      skip: 1,
    });
    expect(Reflect.get(summary.byName, "constructor")).toEqual({
      pass: 0,
      fail: 1,
      skip: 0,
    });
    expect(Reflect.get(Object.prototype, "pass")).toBe(passBefore);
  });
});

describe("locale-independent ordering", () => {
  it("orders strings by UTF-16 code unit, not locale collation", () => {
    expect(compareText("A", "a")).toBe(-1);
    expect(compareText("é", "z")).toBe(1);
    expect(compareText("same", "same")).toBe(0);
  });

  it("hashes corpus cases in code-unit order regardless of input order", () => {
    const cases = [corpusCase("a"), corpusCase("A")];
    const expectedEntries = cases
      .map((testCase) => ({
        id: testCase.id,
        inputHash: sha256(testCase.code),
        optionsHash: sha256(stableStringify(testCase.options)),
        capabilities: testCase.capabilities,
        expected: testCase.expected ?? null,
      }))
      .sort((left, right) => compareText(left.id, right.id));

    expect(hashCorpus(cases)).toBe(sha256(stableStringify(expectedEntries)));
    expect(hashCorpus(cases)).toBe(hashCorpus([...cases].reverse()));
  });

  it("matches the checked-in detection baseline corpus hash", async () => {
    const corpus = await loadCorpus({ cwd: process.cwd() });
    const baseline: unknown = JSON.parse(
      fs.readFileSync(
        "packages/verification/src/vv/baselines/detection.json",
        "utf-8"
      )
    );
    const expected =
      typeof baseline === "object" && baseline !== null
        ? Reflect.get(baseline, "corpusHash")
        : undefined;

    expect(corpus.corpusHash).toBe(expected);
  });
});

describe("api compatibility baseline validation", () => {
  it("passes with a valid baseline captured from the current API", async () => {
    const cwd = makeTempDir();
    const snapshot = await captureApi();

    fs.writeFileSync(
      path.join(cwd, "api.json"),
      JSON.stringify({
        schemaVersion: snapshot.schemaVersion,
        capturedAt: snapshot.capturedAt,
        surfaces: snapshot.surfaces,
      })
    );

    const result = await apiCompatLane.run(apiContext(cwd));

    expect(result.status).toBe("pass");
    expect(result.findings).toEqual([]);
  });

  it("fails closed on malformed or stale baseline documents", async () => {
    const cwd = makeTempDir();
    const documents = [
      "{}",
      '{"schemaVersion":1}',
      '{"schemaVersion":1,"surfaces":[]}',
      '{"schemaVersion":1,"surfaces":{"library":[]}}',
      '{"schemaVersion":2,"surfaces":{}}',
      '{"schemaVersion":1,"surfaces":{"library":{"deobfuscate":{"type":"function","arity":"1"}}}}',
      '{"schemaVersion":1,"surfaces":{"library":{"deobfuscate":null}}}',
    ];

    for (const document of documents) {
      fs.writeFileSync(path.join(cwd, "api.json"), document);
      const result = await apiCompatLane.run(apiContext(cwd));

      expect(result.status, document).toBe("fail");
      expect(result.findings, document).toEqual([
        expect.objectContaining({ code: "api-baseline-invalid" }),
      ]);
    }
  });

  it("reports a malformed JSON baseline as invalid", async () => {
    const cwd = makeTempDir();

    fs.writeFileSync(path.join(cwd, "api.json"), "{not json");

    const result = await apiCompatLane.run(apiContext(cwd));

    expect(result.status).toBe("fail");
    expect(result.findings).toEqual([
      expect.objectContaining({
        code: "api-baseline-invalid",
        detail: expect.stringContaining("cannot parse baseline"),
      }),
    ]);
  });

  it("treats prototype-named baseline exports as real missing exports", async () => {
    const cwd = makeTempDir();

    fs.writeFileSync(
      path.join(cwd, "api.json"),
      '{"schemaVersion":1,"surfaces":{"library":{"__proto__":{"type":"object","arity":null}}}}'
    );

    const result = await apiCompatLane.run(apiContext(cwd));

    expect(result.status).toBe("fail");
    expect(result.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "api-export-removed",
          message: "library.__proto__ 被删除（破坏性变更）",
        }),
      ])
    );
  });
});
