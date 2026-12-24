import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { rebuildBundle } from "@cj/restore/rebuild.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  parseChildSize,
  parseRepeat,
  parseSizes,
} from "./optimization/cfa-scale-benchmark.js";
import {
  parseArgs as parseBundleArgs,
  parseCfaOutput,
  parseInvestigateOutput,
} from "./optimization/investigate-bundle-benchmark.js";
import {
  main as realCliMain,
  parseArgs as parseRealArgs,
} from "./reconstruction/real-cli.js";
import {
  decisionEntriesOf,
  loadRealCorpus,
  measureStatic,
  readBundleSource,
  realBenchmarkStatus,
  runRealBenchmark,
  summarizeRealResults,
} from "./reconstruction/real-corpus.js";
import type {
  RealBundleResult,
  RealCorpusEntry,
  RealCorpusManifest,
} from "./reconstruction/real-corpus.js";

const temporaryDirectories: string[] = [];

function temporaryRoot() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cj-wave8-"));

  temporaryDirectories.push(directory);

  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0).reverse()) {
    fs.rmSync(directory, { recursive: true, force: true });
  }

  vi.restoreAllMocks();
});

function sha256Text(text: string) {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function entryFor(
  file: string,
  content: string,
  overrides: Partial<RealCorpusEntry> = {}
) {
  return {
    id: overrides.id ?? file,
    package: "pkg",
    version: "1.0.0",
    license: "MIT",
    licenseExpression: "MIT",
    licenseSource: "https://registry.npmjs.org/pkg",
    resolvedPath: "index.js",
    resolvedVia: "main",
    source: {
      kind: "npm-dist",
      url: "https://example.com/a.js",
      registryUrl: "https://registry.npmjs.org/pkg",
      fetchedAt: "2026-01-01T00:00:00.000Z",
    },
    file,
    sha256: sha256Text(content),
    bytes: Buffer.byteLength(content),
    notes: null,
    ...overrides,
  } satisfies RealCorpusEntry;
}

function writeBundle(root: string, entry: RealCorpusEntry, content: string) {
  const target = path.join(root, "corpus/real", entry.file);

  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function writeManifest(
  root: string,
  manifest: Partial<RealCorpusManifest> & {
    entries: RealCorpusEntry[];
  }
) {
  const directory = path.join(root, "corpus/real");

  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      generatedAt: "2026-01-01T00:00:00.000Z",
      maxBytes: 4_096,
      minBytes: 1,
      failures: [],
      ...manifest,
    })
  );
}

function writeSimpleCorpus(root: string) {
  const first = entryFor("bundles/a.js", "var a = 1;", { id: "a@1.0.0" });
  const second = entryFor("bundles/b.js", "var b = 2;", {
    id: "b@1.0.0",
    license: "Apache-2.0",
  });

  writeBundle(root, first, "var a = 1;");
  writeBundle(root, second, "var b = 2;");
  writeManifest(root, {
    entries: [first, second],
    failures: [{ id: "missing@1.0.0", error: "too-large:999999" }],
  });

  return { first, second };
}

function decisionLogOf(result: ReturnType<typeof rebuildBundle>) {
  const log: unknown = Reflect.get(result, "decisionLog");

  if (typeof log !== "object" || log === null) {
    throw new Error("missing decision log");
  }

  return log;
}

interface SyntheticResultOptions {
  id?: string;
  family?: RealBundleResult["classification"]["family"];
  eligible?: boolean;
  status?: string;
  equivalence?: string;
  changed?: boolean;
  error?: string | null;
}

function syntheticResult(options: SyntheticResultOptions = {}) {
  const {
    id = "synthetic",
    family = "rollup",
    eligible = true,
    status = "verified",
    equivalence = "equivalent",
    changed = true,
    error = null,
  } = options;

  return {
    id,
    package: "synthetic",
    version: "1.0.0",
    license: "MIT",
    file: "bundles/synthetic.js",
    sha256: "0".repeat(64),
    bytes: 1,
    classification: {
      family,
      packaging: "unknown",
      signals: [],
      parseOk: eligible,
      moduleSyntax: false,
      scriptEligible: eligible,
    },
    static: {
      status: "verified",
      changed,
      inputBytes: 1,
      outputBytes: 1,
      decisions: 0,
      accepts: 0,
      rejects: 0,
      acceptBuckets: [],
      rejectionBuckets: [],
      refusalBuckets: [],
    },
    runtime:
      status === "not-executed"
        ? null
        : {
            status,
            equivalence,
            changed,
            outputBytes: 1,
            reason: null,
          },
    error,
  } satisfies RealBundleResult;
}

describe("real corpus fail-closed file access", () => {
  it("validates manifest size bounds before accepting entries", () => {
    const root = temporaryRoot();
    const entry = entryFor("bundles/a.js", "var a = 1;");

    writeBundle(root, entry, "var a = 1;");
    writeManifest(root, { entries: [entry], minBytes: 100, maxBytes: 10 });

    expect(() => loadRealCorpus(root)).toThrow(/minBytes/);

    writeManifest(root, {
      entries: [entry],
      minBytes: 100,
      maxBytes: 1_000,
    });

    expect(() => loadRealCorpus(root)).toThrow(/out of bounds/);
  });

  it("rejects symlinks, symlinked directories and non-regular files", () => {
    const root = temporaryRoot();
    const base = path.join(root, "corpus/real");

    fs.mkdirSync(path.join(base, "bundles"), { recursive: true });
    const target = path.join(base, "bundles/a.js");

    fs.writeFileSync(target, "var a = 1;");
    fs.symlinkSync(target, path.join(base, "bundles/link.js"));
    const outside = path.join(root, "outside");

    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "escape.js"), "var a = 1;");
    fs.symlinkSync(outside, path.join(base, "escape"));
    fs.mkdirSync(path.join(base, "bundles/dir.js"));

    const linked = entryFor("bundles/link.js", "var a = 1;");

    expect(() => readBundleSource(root, linked)).toThrow(/symlinks/);

    const escaped = entryFor("escape/escape.js", "var a = 1;");

    expect(() => readBundleSource(root, escaped)).toThrow(/symlinks/);

    const directory = entryFor("bundles/dir.js", "");

    expect(() => readBundleSource(root, directory)).toThrow(/regular file/);
  });

  it("enforces stat bounds and declared byte count before reading", () => {
    const root = temporaryRoot();
    const entry = entryFor("bundles/a.js", "var a = 1;");

    writeBundle(root, entry, "var a = 1;");

    expect(() =>
      readBundleSource(root, entry, { minBytes: 11, maxBytes: 100 })
    ).toThrow(/out of manifest bounds/);
    expect(() =>
      readBundleSource(root, entry, { minBytes: 1, maxBytes: 9 })
    ).toThrow(/out of manifest bounds/);

    const wrongBytes = { ...entry, bytes: entry.bytes - 1 };

    expect(() => readBundleSource(root, wrongBytes)).toThrow(
      /byte count mismatch/
    );
  });
});

describe("real corpus decision, metric and hash hardening", () => {
  it("fails closed on malformed decision logs and invalid entries", () => {
    const result = rebuildBundle("var a = 1;", {
      sourceType: "script",
      adjudication: "full",
    });
    const log = decisionLogOf(result);

    Reflect.set(log, "entries", "malformed");

    expect(() => decisionEntriesOf(result)).toThrow(/invalid decision log/);

    Reflect.set(log, "entries", [{ pass: "p" }]);

    expect(() => decisionEntriesOf(result)).toThrow(/malformed/);

    Reflect.set(log, "entries", [
      { pass: "p", verdict: "accept", check: "c", code: null },
    ]);

    expect(decisionEntriesOf(result)).toHaveLength(1);
  });

  it("requires verified status and equivalence for verified metrics", () => {
    const metrics = summarizeRealResults([
      syntheticResult({ id: "ok" }),
      syntheticResult({
        id: "inequivalent",
        status: "verified",
        equivalence: "different",
      }),
      syntheticResult({
        id: "error",
        status: "not-executed",
        error: "boom",
        eligible: false,
      }),
    ]);

    expect(metrics.verified).toBe(1);
    expect(metrics.recovered).toBe(1);
    expect(metrics.runtimeErrors).toBe(1);
    expect(metrics.statusDistribution).toEqual({
      verified: 1,
      unverified: 1,
      error: 1,
    });

    const okResult = syntheticResult({ id: "ok" });
    const errorResult = syntheticResult({
      id: "error",
      status: "not-executed",
      error: "boom",
      eligible: false,
    });

    expect(
      realBenchmarkStatus(
        { execute: false },
        summarizeRealResults([okResult]),
        [okResult]
      )
    ).toBe("pass");
    expect(
      realBenchmarkStatus(
        { execute: false },
        summarizeRealResults([errorResult]),
        [errorResult]
      )
    ).toBe("fail");
  });

  it("measures static byte lengths in UTF-8", () => {
    const source = 'var s = "é😀";';
    const metrics = measureStatic(source);
    const expected = rebuildBundle(source, {
      sourceType: "script",
      adjudication: "full",
    });

    expect(metrics.inputBytes).toBe(Buffer.byteLength(source, "utf8"));
    expect(metrics.inputBytes).toBeGreaterThan(source.length);
    expect(metrics.outputBytes).toBe(Buffer.byteLength(expected.code, "utf8"));
  });

  it("binds verified content, metadata, failures, limit and config into corpusHash", async () => {
    const root = temporaryRoot();

    writeSimpleCorpus(root);
    const full = await runRealBenchmark({ root });

    expect(full.status).toBe("pass");
    expect(full.corpusHash).toMatch(/^[0-9a-f]{64}$/);
    expect(full.results).toHaveLength(2);
    expect(full.results.every((result) => result.sha256.length === 64)).toBe(
      true
    );

    writeManifest(root, {
      entries: [
        entryFor("bundles/a.js", "var a = 1;", { id: "a@1.0.0" }),
        entryFor("bundles/b.js", "var b = 2;", {
          id: "b@1.0.0",
          license: "Apache-2.0",
        }),
      ],
      failures: [{ id: "other@1.0.0", error: "too-small:1" }],
    });
    const changedFailure = await runRealBenchmark({ root });

    expect(changedFailure.corpusHash).not.toBe(full.corpusHash);

    writeManifest(root, {
      entries: [
        entryFor("bundles/a.js", "var a = 1;", {
          id: "a@1.0.0",
          license: "MIT",
        }),
        entryFor("bundles/b.js", "var b = 2;", {
          id: "b@1.0.0",
          license: "MIT",
        }),
      ],
      failures: [{ id: "other@1.0.0", error: "too-small:1" }],
    });
    const changedLicense = await runRealBenchmark({ root });

    expect(changedLicense.corpusHash).not.toBe(changedFailure.corpusHash);

    const limited = await runRealBenchmark({ root, limit: 1 });

    expect(limited.results).toHaveLength(1);
    expect(limited.corpusHash).not.toBe(changedLicense.corpusHash);

    fs.writeFileSync(
      path.join(root, "corpus/real/bundles/b.js"),
      "var b = 999;"
    );

    await expect(runRealBenchmark({ root, limit: 1 })).rejects.toThrow(
      /byte count mismatch/
    );
  });

  it("rejects zero limits and empty selections", async () => {
    const root = temporaryRoot();

    writeSimpleCorpus(root);

    await expect(runRealBenchmark({ root, limit: 0 })).rejects.toThrow(/limit/);

    writeManifest(root, { entries: [] });

    await expect(runRealBenchmark({ root })).rejects.toThrow(
      /selected no corpus entries/
    );
  });

  it("surfaces caught errors as failure status and unsupported evidence", async () => {
    const root = temporaryRoot();
    const broken = entryFor("bundles/broken.js", "function ( {");

    writeBundle(root, broken, "function ( {");
    writeManifest(root, { entries: [broken] });

    const report = await runRealBenchmark({ root });

    expect(report.status).toBe("fail");
    expect(report.metrics.runtimeErrors).toBe(1);
    expect(report.metrics.statusDistribution.error).toBe(1);
    expect(report.results[0]?.error).toBeTruthy();
    expect(report.results[0]?.error).not.toBeNull();
    expect(report.results[0]?.classification.scriptEligible).toBe(false);
  });
});

describe("real CLI fail-closed gating", () => {
  it("rejects unsafe or oversized numeric options and unknown flags", () => {
    expect(() => parseRealArgs(["--bogus"])).toThrow(/unknown argument/);

    for (const argv of [
      ["--replays", "9007199254740991"],
      ["--timeout-ms", "9007199254740991"],
      ["--timer-horizon", "9007199254740991"],
      ["--limit", "9007199254740991"],
    ]) {
      expect(() => parseRealArgs(argv), argv.join(" ")).toThrow(
        /positive integer|non-negative integer/
      );
    }
  });

  it("exposes status and returns nonzero for failed reports", async () => {
    const root = temporaryRoot();
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);

    writeSimpleCorpus(root);

    await expect(realCliMain(["--root", root, "--json"])).resolves.toBe(0);
    expect(stdout).toHaveBeenCalledWith(
      expect.stringContaining('"status": "pass"')
    );

    await expect(realCliMain(["--root", root, "--limit", "0"])).rejects.toThrow(
      /limit/
    );

    const broken = entryFor("bundles/broken.js", "function ( {");

    writeBundle(root, broken, "function ( {");
    writeManifest(root, { entries: [broken] });

    await expect(realCliMain(["--root", root, "--json"])).resolves.toBe(1);
  });
});

describe("optimization benchmark validation hardening", () => {
  it("rejects unknown arguments and caps CFA benchmark integers", () => {
    expect(() => parseSizes(["--bogus"])).toThrow(/unknown argument/);
    expect(() => parseSizes(["--sizes", "10", "--bogus"])).toThrow(
      /unknown argument/
    );

    for (const argv of [
      ["--sizes", "1000001"],
      ["--sizes", "9007199254740991"],
      ["--sizes", "9007199254740992"],
    ]) {
      expect(() => parseSizes(argv), argv.join(" ")).toThrow(/sizes/);
    }

    for (const argv of [
      ["--repeat", "1001"],
      ["--repeat", "9007199254740991"],
      ["--child", "1000001"],
      ["--child", "9007199254740991"],
    ]) {
      const parse = argv[0] === "--repeat" ? parseRepeat : parseChildSize;

      expect(() => parse(argv), argv.join(" ")).toThrow(/repeat|child/);
    }
  });

  it("caps investigate benchmark integers", () => {
    for (const argv of [
      ["--repeat", "1001"],
      ["--repeat", "9007199254740991"],
      ["--timeout-ms", "86400001"],
      ["--timeout-ms", "9007199254740991"],
      ["--max-old-space-mb", "1048577"],
      ["--max-old-space-mb", "9007199254740991"],
    ]) {
      expect(() => parseBundleArgs(argv), argv.join(" ")).toThrow(
        /requires a positive integer/
      );
    }
  });

  it("binds investigate and CFA child rows to their request identity", () => {
    const digest = "a".repeat(64);
    const investigateRow = {
      mode: "investigate",
      file: "bundle.js",
      module: "/virtual/insight.ts",
      config: "default",
      sha256: digest,
      bytes: 10,
      repeat: 2,
      medianMs: 1,
      peakRssKb: 1,
      functions: 1,
      complete: true,
      reasons: [],
    };
    const investigateExpected = {
      file: "bundle.js",
      module: "/virtual/insight.ts",
      config: "default",
      sha256: digest,
      bytes: 10,
      repeat: 2,
    };

    expect(
      parseInvestigateOutput(
        JSON.stringify(investigateRow),
        investigateExpected
      )
    ).toMatchObject({ sha256: digest, bytes: 10, repeat: 2 });

    for (const override of [
      { sha256: "b".repeat(64) },
      { bytes: 11 },
      { config: "no-cpg" },
      { repeat: 3 },
      { module: "/virtual/other.ts" },
      { file: "other.js" },
    ]) {
      expect(() =>
        parseInvestigateOutput(
          JSON.stringify({ ...investigateRow, ...override }),
          investigateExpected
        )
      ).toThrow(/identity mismatch/);
    }

    const cfaRow = {
      mode: "cfa",
      legacy: false,
      file: "bundle.js",
      sha256: digest,
      bytes: 10,
      repeat: 2,
      totalNodes: 5,
      maxFunctionNodes: 5,
      medianMs: 1,
      peakRssKb: 1,
      complete: true,
    };
    const cfaExpected = {
      file: "bundle.js",
      sha256: digest,
      bytes: 10,
      repeat: 2,
      legacy: false,
    };

    expect(parseCfaOutput(JSON.stringify(cfaRow), cfaExpected)).toMatchObject({
      legacy: false,
      sha256: digest,
    });

    for (const override of [
      { legacy: true },
      { sha256: "b".repeat(64) },
      { bytes: 11 },
      { repeat: 3 },
      { file: "other.js" },
    ]) {
      expect(() =>
        parseCfaOutput(JSON.stringify({ ...cfaRow, ...override }), cfaExpected)
      ).toThrow(/identity mismatch/);
    }
  });
});
