import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createQuickJSVM } from "@cj/engine/quickjs-wasi.js";
import { describe, expect, it } from "vitest";

import {
  classifyBundle,
  defaultCorpusRoot,
  loadRealCorpus,
  measureRealBundle,
  parseBundle,
  readBundleSource,
  summarizeRealResults,
} from "./real-corpus.js";
import type { RealBundleResult } from "./real-corpus.js";

const ROOT = defaultCorpusRoot();

function sha256(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

function synthetic(
  overrides: Partial<RealBundleResult> & {
    family?: RealBundleResult["classification"]["family"];
    eligible?: boolean;
    status?: string;
    changed?: boolean;
  } = {}
) {
  const {
    family = "rollup",
    eligible = true,
    status = "verified",
    changed = true,
    ...rest
  } = overrides;

  return {
    id: overrides.id ?? "synthetic",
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
    runtime: {
      status,
      equivalence: status === "verified" ? "equivalent" : "different",
      changed,
      outputBytes: 1,
      reason: null,
    },
    error: null,
    ...rest,
  } satisfies RealBundleResult;
}

describe("real-bundle corpus provenance", () => {
  it("interrupts Marked GFM tables at script blocks regardless of case", async () => {
    const entry = loadRealCorpus(ROOT).entries.find(
      (item) => item.package === "marked"
    );
    if (!entry) throw new Error("Missing Marked corpus entry");
    const source = readBundleSource(ROOT, entry);
    const vm = await createQuickJSVM();
    try {
      vm.evalCode(source).dispose();
      const tokenize = (line: string) => {
        const input = JSON.stringify(`a | b\n---|---\n${line}\n`);
        const result = vm.evalCode(
          `JSON.stringify(marked.lexer(${input}).map(t => [t.type, t.rows?.length]))`
        );
        try {
          return JSON.parse(result.toString());
        } finally {
          result.dispose();
        }
      };
      for (const tag of ["<script>", "<SCRIPT>", "<ScRiPt>"]) {
        expect(tokenize(tag)).toEqual([
          ["table", 0],
          ["html", null],
        ]);
      }

      expect(tokenize("text <SCRIPT> | data")).toEqual([["table", 1]]);
    } finally {
      vm.dispose();
    }
  });

  it("retains at least 100 bundles with recorded licenses and hashes", () => {
    const manifest = loadRealCorpus(ROOT);

    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.entries.length).toBeGreaterThanOrEqual(100);

    const licenses = new Set(manifest.entries.map((entry) => entry.license));

    for (const license of licenses) {
      expect([
        "0BSD",
        "Apache-2.0",
        "BSD-2-Clause",
        "BSD-3-Clause",
        "CC0-1.0",
        "ISC",
        "MIT",
        "Unlicense",
      ]).toContain(license);
    }
  });

  it("every retained file matches its recorded sha256 and byte count", () => {
    const manifest = loadRealCorpus(ROOT);

    for (const entry of manifest.entries) {
      const bytes = readFileSync(path.join(ROOT, "corpus/real", entry.file));

      expect(bytes).toHaveLength(entry.bytes);
      expect(sha256(bytes)).toBe(entry.sha256);
      expect(entry.source.url.startsWith("https://")).toBe(true);
      expect(entry.source.fetchedAt.length).toBeGreaterThan(0);
    }
  });

  it("records failures instead of silently dropping packages", () => {
    const manifest = loadRealCorpus(ROOT);

    for (const failure of manifest.failures) {
      expect(failure.id.length).toBeGreaterThan(0);
      expect(failure.error.length).toBeGreaterThan(0);
    }
  });
});

describe("bundle family classification", () => {
  it("detects a webpack runtime", () => {
    const result = classifyBundle(
      "var __webpack_modules__ = {}; __webpack_require__(1);"
    );

    expect(result.family).toBe("webpack");
    expect(result.scriptEligible).toBe(true);
  });

  it("detects a browserify prelude", () => {
    const result = classifyBundle(
      "(function e(t,n,r){function s(o,u){if(!n[o]){}}})();"
    );

    expect(result.family).toBe("browserify");
  });

  it("detects a rollup UMD wrapper", () => {
    const result = classifyBundle(
      "(function (global, factory) { typeof exports === 'object' && typeof module !== 'undefined' ? factory(exports) : factory(global.x = {}); })(this, function (exports) { Object.defineProperty(exports, '__esModule', { value: true }); });"
    );

    expect(result.family).toBe("rollup");
  });

  it("detects an esbuild helper bundle", () => {
    const result = classifyBundle(
      "var __defProp = Object.defineProperty; var __commonJS = (cb, mod) => function __require() {};"
    );

    expect(result.family).toBe("esbuild");
  });

  it("detects a Vite preload helper", () => {
    const result = classifyBundle(
      "function __vitePreload(fn) { return fn(); } __vitePreload(() => 1);"
    );

    expect(result.family).toBe("vite");
  });

  it("detects an obfuscator.io string-array wrapper", () => {
    const result = classifyBundle(
      "function _0x1a2b(){var _0x3c=['a','b'];return _0x1a2b=function(){return _0x3c;},_0x1a2b();}while (!![]){break;}"
    );

    expect(result.family).toBe("obfuscator-io");
  });

  it("detects JSFuck's restricted alphabet", () => {
    const result = classifyBundle("[][(![]+[])[+[]]]+[]");

    expect(result.family).toBe("jsfuck");
    expect(result.scriptEligible).toBe(true);
  });

  it("excludes ES modules from script execution", () => {
    const result = classifyBundle("export const x = 1;\nconsole.log(x);");

    expect(result.moduleSyntax).toBe(true);
    expect(result.packaging).toBe("esm");
    expect(result.scriptEligible).toBe(false);
  });

  it("reports unparseable input without throwing", () => {
    const result = classifyBundle("function ( {");

    expect(result.parseOk).toBe(false);
    expect(result.scriptEligible).toBe(false);
  });

  it("detects UMD, CJS and IIFE packaging", () => {
    expect(
      classifyBundle(
        "typeof exports === 'object' && typeof module !== 'undefined' ? factory(exports) : factory(global.x);"
      ).packaging
    ).toBe("umd");
    expect(classifyBundle("module.exports = { a: 1 };").packaging).toBe("cjs");
    expect(
      classifyBundle("(function () { console.log(1); })();").packaging
    ).toBe("iife");
  });
});

describe(parseBundle, () => {
  it("parses scripts and modules unambiguously", () => {
    expect(parseBundle("var x = 1;")).toEqual({
      parseOk: true,
      moduleSyntax: false,
    });
    expect(parseBundle("import x from 'y';")).toEqual({
      parseOk: true,
      moduleSyntax: true,
    });
  });
});

describe("real-bundle metrics", () => {
  it("counts verified and recovered rates over eligible bundles", () => {
    const metrics = summarizeRealResults([
      synthetic({ id: "a" }),
      synthetic({ id: "b", status: "reverted", changed: false }),
      synthetic({ id: "c", family: "webpack" }),
      synthetic({ id: "d", eligible: false, status: "not-executed" }),
    ]);

    expect(metrics.entries).toBe(4);
    expect(metrics.eligible).toBe(3);
    expect(metrics.verified).toBe(2);
    expect(metrics.recovered).toBe(2);
    expect(metrics.verifiedRate).toBeCloseTo(2 / 3);
    expect(metrics.reconstructionRate).toBeCloseTo(2 / 3);
    expect(metrics.supportedFamilyCount).toBe(2);
  });

  it("does not count the unknown family as supported coverage", () => {
    const metrics = summarizeRealResults([
      synthetic({ id: "unknown", family: "unknown" }),
    ]);

    expect(metrics.supportedFamilyCount).toBe(0);
    expect(metrics.supportedPackagingCount).toBe(0);
  });

  it("counts module and unparseable exclusions separately", () => {
    const metrics = summarizeRealResults([
      {
        ...synthetic({ id: "module" }),
        classification: {
          family: "rollup",
          packaging: "esm",
          signals: [],
          parseOk: true,
          moduleSyntax: true,
          scriptEligible: false,
        },
        runtime: null,
      },
      {
        ...synthetic({ id: "broken" }),
        classification: {
          family: "unknown",
          packaging: "unknown",
          signals: [],
          parseOk: false,
          moduleSyntax: false,
          scriptEligible: false,
        },
        runtime: null,
      },
    ]);

    expect(metrics.eligible).toBe(0);
    expect(metrics.excludedModule).toBe(1);
    expect(metrics.excludedUnparseable).toBe(1);
  });

  it("treats ESM entries as excluded modules instead of measurement errors", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "cj-real-corpus-esm-"));

    try {
      const entryOf = (relative: string, source: string) => {
        const target = path.join(root, "corpus/real", relative);

        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, source);

        return {
          id: `${relative}@1.0.0`,
          package: relative,
          version: "1.0.0",
          license: "MIT",
          licenseExpression: null,
          licenseSource: "test",
          resolvedPath: relative,
          resolvedVia: "test",
          source: {
            kind: "test",
            url: "https://example.invalid",
            registryUrl: "https://example.invalid",
            fetchedAt: "2026-01-01T00:00:00Z",
          },
          file: relative,
          sha256: sha256(Buffer.from(source, "utf8")),
          bytes: Buffer.byteLength(source, "utf8"),
          notes: null,
        };
      };
      const options = {
        execute: true,
        replays: 2,
        maxTimerHorizonMs: 600_000,
        timeoutMs: 5_000,
      };
      const esm = await measureRealBundle(
        root,
        entryOf("bundles/esm.js", "export const x = 1;\n"),
        options
      );

      expect(esm.classification).toMatchObject({
        packaging: "esm",
        parseOk: true,
        moduleSyntax: true,
        scriptEligible: false,
      });
      expect(esm.error).toBeNull();
      expect(esm.static).toBeNull();
      expect(esm.runtime).toBeNull();
      expect(summarizeRealResults([esm])).toMatchObject({
        excludedModule: 1,
        runtimeErrors: 0,
      });

      const broken = await measureRealBundle(
        root,
        entryOf("bundles/broken.js", "function ( {"),
        { ...options, execute: false }
      );

      expect(broken.classification.parseOk).toBe(false);
      expect(broken.error).not.toBeNull();
      expect(summarizeRealResults([broken]).runtimeErrors).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("aggregates packaging coverage independently of family", () => {
    const metrics = summarizeRealResults([
      {
        ...synthetic({ id: "umd" }),
        classification: {
          family: "rollup",
          packaging: "umd",
          signals: [],
          parseOk: true,
          moduleSyntax: false,
          scriptEligible: true,
        },
      },
      {
        ...synthetic({ id: "iife" }),
        classification: {
          family: "unknown",
          packaging: "iife",
          signals: [],
          parseOk: true,
          moduleSyntax: false,
          scriptEligible: true,
        },
      },
    ]);

    expect(metrics.packagingCount).toBe(2);
    expect(metrics.supportedPackagingCount).toBe(2);
    expect(metrics.packaging.map((entry) => entry.packaging).sort()).toEqual([
      "iife",
      "umd",
    ]);
  });

  it("aggregates accepted decisions by pass", () => {
    const metrics = summarizeRealResults([
      synthetic({
        static: {
          status: "verified",
          changed: true,
          inputBytes: 10,
          outputBytes: 8,
          decisions: 3,
          accepts: 2,
          rejects: 1,
          acceptBuckets: [{ pass: "es6Syntax", count: 2 }],
          rejectionBuckets: [],
          refusalBuckets: [],
        },
      }),
      synthetic({
        static: {
          status: "verified",
          changed: true,
          inputBytes: 10,
          outputBytes: 9,
          decisions: 2,
          accepts: 1,
          rejects: 1,
          acceptBuckets: [{ pass: "es6Syntax", count: 1 }],
          rejectionBuckets: [],
          refusalBuckets: [],
        },
      }),
    ]);

    expect(metrics.totals.accepts).toBe(3);
    expect(metrics.totals.rejects).toBe(2);
    expect(metrics.totals.acceptsPerBundle).toBe(1.5);
    expect(metrics.acceptHistogram).toEqual([
      { pass: "es6Syntax", count: 3, share: 1 },
    ]);
  });

  it("aggregates rejection codes across bundles", () => {
    const metrics = summarizeRealResults([
      synthetic({
        static: {
          status: "verified",
          changed: true,
          inputBytes: 1,
          outputBytes: 1,
          decisions: 2,
          accepts: 0,
          rejects: 2,
          acceptBuckets: [],
          rejectionBuckets: [
            { check: "identity", code: "identity-escape", count: 2 },
          ],
          refusalBuckets: [],
        },
      }),
      synthetic({
        static: {
          status: "verified",
          changed: true,
          inputBytes: 1,
          outputBytes: 1,
          decisions: 1,
          accepts: 0,
          rejects: 1,
          acceptBuckets: [],
          rejectionBuckets: [
            { check: "identity", code: "identity-escape", count: 1 },
          ],
          refusalBuckets: [],
        },
      }),
    ]);

    expect(metrics.rejectionHistogram).toEqual([
      { check: "identity", code: "identity-escape", count: 3, share: 1 },
    ]);
  });
});
