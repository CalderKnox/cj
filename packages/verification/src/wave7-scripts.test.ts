import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

interface BundleScript {
  stripShebang: (source: string) => string;
  findPrivateWorkspaceImport: (source: string) => string | null;
  assertNoPrivateWorkspaceImports: (
    modules: readonly { file: string; source: string }[]
  ) => void;
  findVerificationModuleLeak: (source: string) => string | null;
  assertNoVerificationModules: (
    modules: readonly { file: string; source: string }[]
  ) => void;
}

interface ScriptManifestEntry {
  id: string;
  package: string;
  version: string;
  file: string;
  sha256: string;
  bytes: number;
}

interface ScriptManifest {
  schemaVersion: number;
  entries: ScriptManifestEntry[];
  failures?: unknown[];
}

interface CorpusScript {
  validatePackageName: (name: string) => string | null;
  validateVersion: (version: string) => string | null;
  normalizeBundlePath: (candidate: string) => string | null;
  cdnBundleUrl: (
    name: string,
    version: string,
    relativePath: string
  ) => string | null;
  parseAllowedHttpsUrl: (
    value: string | URL,
    allowedHosts: Iterable<string>
  ) => URL | null;
  resolveRedirectUrl: (
    location: string,
    baseUrl: URL | string,
    allowedHosts: Iterable<string>
  ) => URL | null;
  readResponseBytes: (response: Response, maxBytes: number) => Promise<Buffer>;
  validateManifest: (raw: ScriptManifest) => ScriptManifest;
  validateManifestEntry: (entry: ScriptManifestEntry) => ScriptManifestEntry;
}

const repositoryRoot = path.resolve(import.meta.dirname, "../../..");
const bundleScriptPath = path.join(repositoryRoot, "scripts/bundle-cj.mjs");
const cleanScriptPath = path.join(repositoryRoot, "scripts/clean-cj-dist.mjs");
const corpusScriptPath = path.join(
  repositoryRoot,
  "scripts/fetch-real-corpus.mjs"
);
const temporaryDirectories: string[] = [];

function temporaryRoot(prefix: string) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));

  temporaryDirectories.push(directory);
  return directory;
}

function cleanupDirectory(directory: string) {
  const modules = path.join(directory, "node_modules");

  if (fs.existsSync(modules) && fs.lstatSync(modules).isSymbolicLink()) {
    fs.unlinkSync(modules);
  }

  fs.rmSync(directory, { force: true, recursive: true });
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    cleanupDirectory(directory);
  }
});

function writeFixtureFile(root: string, relativePath: string, content: string) {
  const target = path.join(root, relativePath);

  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function createFixture(scriptName: string, includeModules = true) {
  const root = temporaryRoot("cj-wave7-scripts-");
  const source = {
    "bundle-cj.mjs": bundleScriptPath,
    "clean-cj-dist.mjs": cleanScriptPath,
    "fetch-real-corpus.mjs": corpusScriptPath,
  }[scriptName];

  if (!source) {
    throw new Error(`unknown fixture script: ${scriptName}`);
  }

  fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
  fs.copyFileSync(source, path.join(root, "scripts", scriptName));

  if (includeModules) {
    fs.symlinkSync(
      path.join(repositoryRoot, "node_modules"),
      path.join(root, "node_modules"),
      "dir"
    );
  }

  return root;
}

function runFixtureScript(
  root: string,
  scriptName: string,
  args: readonly string[] = []
) {
  return spawnSync(
    process.execPath,
    [path.join(root, "scripts", scriptName), ...args],
    { cwd: root, encoding: "utf8" }
  );
}

function listTempNames(packageRoot: string) {
  return fs
    .readdirSync(packageRoot)
    .filter((name) => name.startsWith(".cj-dist-"));
}

async function loadBundleScript() {
  const module: unknown = await import(pathToFileURL(bundleScriptPath).href);

  // SAFETY: the imported script namespace exposes the BundleScript surface.
  return module as BundleScript;
}

async function loadCorpusScript() {
  const module: unknown = await import(pathToFileURL(corpusScriptPath).href);

  // SAFETY: the imported script namespace exposes the CorpusScript surface.
  return module as CorpusScript;
}

describe("bundle-cj script helpers", () => {
  it("strips only a leading shebang with LF or CRLF endings", async () => {
    const bundle = await loadBundleScript();

    expect(bundle.stripShebang("#!/usr/bin/env node\nconst a = 1;\n")).toBe(
      "const a = 1;\n"
    );
    expect(bundle.stripShebang("#!/usr/bin/env node\r\nconst a = 1;\r\n")).toBe(
      "const a = 1;\r\n"
    );
    expect(bundle.stripShebang("#!/usr/bin/env node")).toBe("");
    expect(bundle.stripShebang("const a = 1;\n")).toBe("const a = 1;\n");
  });

  it("detects static, side-effect, dynamic and require private imports", async () => {
    const bundle = await loadBundleScript();
    const rejected = [
      'import { x } from "@cj/core";',
      "import x from '@cj/analysis/insight.js';",
      'export { x } from "@cj/restore";',
      'import "@cj/core";',
      'const module = await import("@cj/core");',
      'const module = require("@cj/core");',
      'import {\n  value\n} from "@cj/engine";',
    ];

    for (const source of rejected) {
      expect(bundle.findPrivateWorkspaceImport(source), source).not.toBeNull();
    }

    const allowed = [
      'import { x } from "@cjx/core";',
      'import { x } from "./chunk.js";',
      'const text = "not an import";',
    ];

    for (const source of allowed) {
      expect(bundle.findPrivateWorkspaceImport(source), source).toBeNull();
    }

    expect(() =>
      bundle.assertNoPrivateWorkspaceImports([
        { file: "chunks/leaked-abc.js", source: rejected[4] ?? "" },
      ])
    ).toThrow(/chunks\/leaked-abc\.js/u);
  });

  it("rejects verify probes and proof obligations in release bundles", async () => {
    const bundle = await loadBundleScript();
    const rejected = [
      "const PROOF_OBLIGATIONS = [];",
      "const hash = probeSetHashFor(PROBES);",
      "const PROBE_SET_HASH = 'abc';",
      "const PINNED_PROBE_SET_HASH = 'abc';",
      "validateProofObligationMapping(PROBES);",
      "const id = 'isolation.host-globals';",
      'const leaked = "verify/probes/index.js";',
      "source: '../../engine/src/verify/proof-obligations.ts'",
    ];

    for (const source of rejected) {
      expect(bundle.findVerificationModuleLeak(source), source).not.toBeNull();
    }

    const allowed = [
      'const label = "proof obligations";',
      'const mode = "in-process";',
      "const marker = 'in-process runtime';",
      'migration: "engine binds probe evidence via PROBE_SET_HASH",',
    ];

    for (const source of allowed) {
      expect(bundle.findVerificationModuleLeak(source), source).toBeNull();
    }

    expect(() =>
      bundle.assertNoVerificationModules([
        { file: "chunks/leaked-verify.js", source: rejected[0] ?? "" },
      ])
    ).toThrow(/chunks\/leaked-verify\.js.*verification/u);
  });

  it("refuses a build whose bundle contains verification modules", async () => {
    const root = createFixture("bundle-cj.mjs");
    const packageRoot = path.join(root, "packages/cj");

    writeFixtureFile(
      root,
      "packages/cj/dist/tsc/cli.js",
      "#!/usr/bin/env node\nconst PROOF_OBLIGATIONS = [];\nconsole.log(PROOF_OBLIGATIONS);\n"
    );
    writeFixtureFile(
      root,
      "packages/cj/dist/tsc/index.js",
      "export const value = 42;\n"
    );
    writeFixtureFile(root, "packages/cj/dist/index.js", "old index");

    const result = runFixtureScript(root, "bundle-cj.mjs");

    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/verification/u);
    expect(
      fs.readFileSync(path.join(packageRoot, "dist/index.js"), "utf8")
    ).toBe("old index");
    expect(listTempNames(packageRoot)).toEqual([]);
  });

  it("builds into staging, removes stale dist files and preserves tsc", async () => {
    const root = createFixture("bundle-cj.mjs");
    const packageRoot = path.join(root, "packages/cj");
    const compiledRoot = path.join(packageRoot, "dist/tsc");

    writeFixtureFile(
      root,
      "packages/cj/dist/tsc/cli.js",
      '#!/usr/bin/env node\nimport { value } from "./index.js";\nconsole.log(value);\n'
    );
    writeFixtureFile(
      root,
      "packages/cj/dist/tsc/index.js",
      "export const value = 42;\n"
    );
    writeFixtureFile(root, "packages/cj/dist/tsc/marker.txt", "preserve\n");
    writeFixtureFile(root, "packages/cj/dist/index.js", "old index");
    writeFixtureFile(root, "packages/cj/dist/cli.js", "old cli");
    writeFixtureFile(root, "packages/cj/dist/cli.js.map", "old map");
    writeFixtureFile(root, "packages/cj/dist/stale-renamed.js", "stale");
    writeFixtureFile(root, "packages/cj/dist/chunks/stale-old.js", "stale");
    writeFixtureFile(root, "sentinel.txt", "unchanged");
    fs.symlinkSync(
      path.join(root, "sentinel.txt"),
      path.join(compiledRoot, ".bundle-cli.js")
    );

    const result = runFixtureScript(root, "bundle-cj.mjs");

    expect(result.status, result.stderr).toBe(0);
    expect(
      fs.readFileSync(path.join(packageRoot, "dist/cli.js"), "utf8")
    ).toMatch(/^#!\/usr\/bin\/env node\n/u);
    expect(
      fs.readFileSync(path.join(packageRoot, "dist/index.js"), "utf8")
    ).not.toContain("old index");
    expect(fs.existsSync(path.join(packageRoot, "dist/stale-renamed.js"))).toBe(
      false
    );
    expect(
      fs.existsSync(path.join(packageRoot, "dist/chunks/stale-old.js"))
    ).toBe(false);
    expect(
      fs.readFileSync(path.join(packageRoot, "dist/tsc/marker.txt"), "utf8")
    ).toBe("preserve\n");
    expect(fs.readFileSync(path.join(root, "sentinel.txt"), "utf8")).toBe(
      "unchanged"
    );
    expect(fs.existsSync(path.join(compiledRoot, ".bundle-cli.js"))).toBe(
      false
    );
    expect(listTempNames(packageRoot)).toEqual([]);
    expect(
      fs
        .readdirSync(compiledRoot)
        .filter((name) => name.startsWith(".bundle-cli"))
    ).toEqual([]);
  });

  it("keeps the old dist when compiled inputs are missing", async () => {
    const root = createFixture("bundle-cj.mjs");
    const packageRoot = path.join(root, "packages/cj");

    writeFixtureFile(
      root,
      "packages/cj/dist/tsc/index.js",
      "export const value = 1;\n"
    );
    writeFixtureFile(root, "packages/cj/dist/index.js", "old index");
    writeFixtureFile(root, "packages/cj/dist/cli.js", "old cli");

    const result = runFixtureScript(root, "bundle-cj.mjs");

    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/missing compiled input cli\.js/u);
    expect(
      fs.readFileSync(path.join(packageRoot, "dist/index.js"), "utf8")
    ).toBe("old index");
    expect(fs.readFileSync(path.join(packageRoot, "dist/cli.js"), "utf8")).toBe(
      "old cli"
    );
    expect(listTempNames(packageRoot)).toEqual([]);
  });

  it("keeps the old dist and cleans temp files when the build fails", async () => {
    const root = createFixture("bundle-cj.mjs");
    const packageRoot = path.join(root, "packages/cj");
    const compiledRoot = path.join(packageRoot, "dist/tsc");

    writeFixtureFile(
      root,
      "packages/cj/dist/tsc/cli.js",
      "#!/usr/bin/env node\nconst broken = ;\n"
    );
    writeFixtureFile(
      root,
      "packages/cj/dist/tsc/index.js",
      "export const value = 1;\n"
    );
    writeFixtureFile(root, "packages/cj/dist/index.js", "old index");
    writeFixtureFile(root, "packages/cj/dist/cli.js", "old cli");
    writeFixtureFile(root, "packages/cj/dist/chunks/old.js", "old chunk");

    const result = runFixtureScript(root, "bundle-cj.mjs");

    expect(result.status).not.toBe(0);
    expect(
      fs.readFileSync(path.join(packageRoot, "dist/index.js"), "utf8")
    ).toBe("old index");
    expect(fs.readFileSync(path.join(packageRoot, "dist/cli.js"), "utf8")).toBe(
      "old cli"
    );
    expect(
      fs.readFileSync(path.join(packageRoot, "dist/chunks/old.js"), "utf8")
    ).toBe("old chunk");
    expect(listTempNames(packageRoot)).toEqual([]);
    expect(
      fs
        .readdirSync(compiledRoot)
        .filter((name) => name.startsWith(".bundle-cli-"))
    ).toEqual([]);
  });

  it("refuses bundle-cj while another build holds the lock", async () => {
    const root = createFixture("bundle-cj.mjs");
    const packageRoot = path.join(root, "packages/cj");

    writeFixtureFile(
      root,
      "packages/cj/dist/tsc/cli.js",
      '#!/usr/bin/env node\nconsole.log("cli");\n'
    );
    writeFixtureFile(
      root,
      "packages/cj/dist/tsc/index.js",
      "export const value = 1;\n"
    );
    writeFixtureFile(root, "packages/cj/dist/index.js", "old index");
    writeFixtureFile(
      root,
      "packages/cj/.cj-dist-build.lock",
      JSON.stringify({ pid: process.pid, token: "held" })
    );

    const result = runFixtureScript(root, "bundle-cj.mjs");

    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/another build is active/u);
    expect(
      fs.readFileSync(path.join(packageRoot, "dist/index.js"), "utf8")
    ).toBe("old index");
    expect(fs.existsSync(path.join(packageRoot, ".cj-dist-build.lock"))).toBe(
      true
    );
  });
});

describe("clean-cj-dist script guards", () => {
  it("refuses while a build lock is active and preserves dist", () => {
    const root = createFixture("clean-cj-dist.mjs", false);
    const packageRoot = path.join(root, "packages/cj");

    writeFixtureFile(root, "packages/cj/dist/index.js", "dist");
    writeFixtureFile(root, "packages/cj/keep.txt", "keep");
    writeFixtureFile(
      root,
      "packages/cj/.cj-dist-build.lock",
      JSON.stringify({ pid: process.pid, token: "held" })
    );

    const result = runFixtureScript(root, "clean-cj-dist.mjs");

    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/another build is active/u);
    expect(
      fs.readFileSync(path.join(packageRoot, "dist/index.js"), "utf8")
    ).toBe("dist");
  });

  it("removes dist and half-cleaned temp directories only", () => {
    const root = createFixture("clean-cj-dist.mjs", false);
    const packageRoot = path.join(root, "packages/cj");

    writeFixtureFile(root, "packages/cj/dist/index.js", "dist");
    writeFixtureFile(root, "packages/cj/keep.txt", "keep");
    writeFixtureFile(root, "packages/cj/.cj-dist-stage-stale/file.js", "stale");
    writeFixtureFile(root, "packages/cj/.cj-dist-swap-stale/file.js", "stale");
    writeFixtureFile(root, "packages/cj/.cj-dist-trash-stale/file.js", "stale");

    const result = runFixtureScript(root, "clean-cj-dist.mjs");

    expect(result.status, result.stderr).toBe(0);
    expect(fs.existsSync(path.join(packageRoot, "dist"))).toBe(false);
    expect(fs.readFileSync(path.join(packageRoot, "keep.txt"), "utf8")).toBe(
      "keep"
    );
    expect(listTempNames(packageRoot)).toEqual([]);
    expect(fs.existsSync(path.join(packageRoot, ".cj-dist-build.lock"))).toBe(
      false
    );
  });
});

describe("fetch-real-corpus path and validation guards", () => {
  it("validates package names, versions and bundle paths", async () => {
    const corpus = await loadCorpusScript();

    expect(corpus.validatePackageName("jquery")).toBe("jquery");
    expect(corpus.validatePackageName("@scope/pkg")).toBe("@scope/pkg");
    expect(corpus.validatePackageName("../escape")).toBeNull();
    expect(corpus.validatePackageName("pkg/sub")).toBeNull();
    expect(corpus.validatePackageName("pkg%2fsub")).toBeNull();
    expect(corpus.validatePackageName("")).toBeNull();

    expect(corpus.validateVersion("1.2.3")).toBe("1.2.3");
    expect(corpus.validateVersion("4.1.0-rc.0")).toBe("4.1.0-rc.0");
    expect(corpus.validateVersion("1.0.0+build.1")).toBe("1.0.0+build.1");
    expect(corpus.validateVersion("../1.0.0")).toBeNull();
    expect(corpus.validateVersion("latest")).toBeNull();
    expect(corpus.validateVersion("1.0.0/../../x")).toBeNull();

    expect(corpus.normalizeBundlePath("dist/index.js")).toBe("dist/index.js");
    expect(corpus.normalizeBundlePath("./dist/index.js")).toBe("dist/index.js");
    expect(corpus.normalizeBundlePath("../escape.js")).toBeNull();
    expect(corpus.normalizeBundlePath("dist/../../escape.js")).toBeNull();
    expect(corpus.normalizeBundlePath("/absolute.js")).toBeNull();
    expect(corpus.normalizeBundlePath("dist//index.js")).toBeNull();
    expect(corpus.normalizeBundlePath("dist\\index.js")).toBeNull();
    expect(corpus.normalizeBundlePath("%2e%2e/escape.js")).toBeNull();
    expect(corpus.normalizeBundlePath("dist/index.js?raw")).toBeNull();
    expect(corpus.normalizeBundlePath("dist/index.js#x")).toBeNull();
    expect(corpus.normalizeBundlePath("")).toBeNull();
  });

  it("builds pinned CDN URLs and rejects unsafe candidates", async () => {
    const corpus = await loadCorpusScript();

    expect(corpus.cdnBundleUrl("jquery", "3.7.1", "dist/jquery.js")).toBe(
      "https://cdn.jsdelivr.net/npm/jquery@3.7.1/dist/jquery.js"
    );
    expect(corpus.cdnBundleUrl("@scope/pkg", "1.2.3", "dist/index.js")).toBe(
      "https://cdn.jsdelivr.net/npm/@scope/pkg@1.2.3/dist/index.js"
    );
    expect(corpus.cdnBundleUrl("jquery", "3.7.1", "../escape.js")).toBeNull();
    expect(
      corpus.cdnBundleUrl("../evil", "3.7.1", "dist/jquery.js")
    ).toBeNull();
    expect(
      corpus.cdnBundleUrl("jquery", "../3.7.1", "dist/jquery.js")
    ).toBeNull();
  });

  it("enforces HTTPS host allowlists and redirect policy", async () => {
    const corpus = await loadCorpusScript();
    const hosts = new Set(["cdn.jsdelivr.net"]);
    const base = "https://cdn.jsdelivr.net/npm/pkg@1.0.0/index.js";

    expect(corpus.parseAllowedHttpsUrl(base, hosts)?.hostname).toBe(
      "cdn.jsdelivr.net"
    );
    expect(
      corpus.parseAllowedHttpsUrl(
        // oxlint-disable-next-line sonarjs/no-clear-text-protocols -- plain HTTP must be rejected
        "http://cdn.jsdelivr.net/npm/pkg@1.0.0/index.js",
        hosts
      )
    ).toBeNull();
    expect(
      corpus.parseAllowedHttpsUrl(
        "https://evil.example/npm/pkg@1.0.0/index.js",
        hosts
      )
    ).toBeNull();
    expect(
      corpus.parseAllowedHttpsUrl(
        "https://user:pass@cdn.jsdelivr.net/npm/pkg@1.0.0/index.js",
        hosts
      )
    ).toBeNull();
    expect(
      corpus.parseAllowedHttpsUrl(
        "https://cdn.jsdelivr.net:444/npm/pkg@1.0.0/index.js",
        hosts
      )
    ).toBeNull();

    expect(corpus.resolveRedirectUrl("other.js", base, hosts)?.href).toBe(
      "https://cdn.jsdelivr.net/npm/pkg@1.0.0/other.js"
    );
    expect(
      // oxlint-disable-next-line sonarjs/no-clear-text-protocols -- plain HTTP must be rejected
      corpus.resolveRedirectUrl("http://cdn.jsdelivr.net/x.js", base, hosts)
    ).toBeNull();
    expect(
      corpus.resolveRedirectUrl("//evil.example/x.js", base, hosts)
    ).toBeNull();
    expect(
      corpus.resolveRedirectUrl("https://evil.example/x.js", base, hosts)
    ).toBeNull();
    expect(corpus.resolveRedirectUrl("bad\nvalue", base, hosts)).toBeNull();
  });

  it("enforces response byte limits before and during streaming", async () => {
    const corpus = await loadCorpusScript();
    const small = new Response(new Uint8Array([1, 2, 3]));

    await expect(corpus.readResponseBytes(small, 8)).resolves.toEqual(
      Buffer.from([1, 2, 3])
    );

    const declared = new Response("abc", {
      headers: { "content-length": "100" },
    });

    await expect(corpus.readResponseBytes(declared, 8)).rejects.toThrow(
      /too-large:100/u
    );

    const malformed = new Response("abc", {
      headers: { "content-length": "nope" },
    });

    await expect(corpus.readResponseBytes(malformed, 8)).rejects.toThrow(
      /invalid-content-length/u
    );

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(8));
        controller.enqueue(new Uint8Array(8));
        controller.close();
      },
    });

    await expect(
      corpus.readResponseBytes(new Response(stream), 8)
    ).rejects.toThrow(/too-large:16/u);
  });

  it("validates manifest entries and rejects path traversal", async () => {
    const corpus = await loadCorpusScript();
    const entry = {
      id: "left-pad@1.0.0",
      package: "left-pad",
      version: "1.0.0",
      file: "bundles/left-pad@1.0.0.js",
      sha256: "a".repeat(64),
      bytes: 512,
    };
    const manifest = { schemaVersion: 1, entries: [entry], failures: [] };

    expect(corpus.validateManifest(manifest)).toBe(manifest);
    expect(corpus.validateManifestEntry(entry)).toBe(entry);

    expect(() =>
      corpus.validateManifest({
        ...manifest,
        entries: [{ ...entry, file: "../../escape.js" }],
      })
    ).toThrow(/unsafe file path/u);
    expect(() =>
      corpus.validateManifest({
        ...manifest,
        entries: [{ ...entry, id: "../escape@1.0.0" }],
      })
    ).toThrow(/id mismatch/u);
    expect(() =>
      corpus.validateManifest({
        ...manifest,
        entries: [{ ...entry, package: "../escape" }],
      })
    ).toThrow(/invalid package or version/u);
    expect(() =>
      corpus.validateManifest({ ...manifest, entries: [entry, entry] })
    ).toThrow(/duplicate id/u);
    expect(() =>
      corpus.validateManifest({
        ...manifest,
        entries: [{ ...entry, sha256: "short" }],
      })
    ).toThrow(/invalid sha256/u);
    expect(() =>
      corpus.validateManifest({
        ...manifest,
        entries: [{ ...entry, bytes: 500_000 }],
      })
    ).toThrow(/invalid byte count/u);
    expect(() =>
      corpus.validateManifest({ schemaVersion: 2, entries: [] })
    ).toThrow(/schemaVersion/u);
  });

  it("fails closed on a manifest path traversal before fetching", () => {
    const root = createFixture("fetch-real-corpus.mjs");
    const entry = {
      id: "left-pad@1.0.0",
      package: "left-pad",
      version: "1.0.0",
      file: "../../escape.js",
      sha256: "a".repeat(64),
      bytes: 512,
    };

    writeFixtureFile(
      root,
      "corpus/real/packages.json",
      JSON.stringify({ schemaVersion: 1, packages: [] })
    );
    writeFixtureFile(
      root,
      "corpus/real/manifest.json",
      JSON.stringify({ schemaVersion: 1, entries: [entry], failures: [] })
    );

    const result = runFixtureScript(root, "fetch-real-corpus.mjs");

    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/unsafe file path/u);
    expect(fs.existsSync(path.join(root, "escape.js"))).toBe(false);
  });

  it("records invalid package specs without attempting a fetch", () => {
    const root = createFixture("fetch-real-corpus.mjs");

    writeFixtureFile(
      root,
      "corpus/real/packages.json",
      JSON.stringify({
        schemaVersion: 1,
        packages: [{ name: "../escape", version: "1.0.0" }],
      })
    );

    const result = runFixtureScript(root, "fetch-real-corpus.mjs");

    expect(result.status, result.stderr).toBe(0);

    const rawManifest: unknown = JSON.parse(
      fs.readFileSync(path.join(root, "corpus/real/manifest.json"), "utf8")
    );
    // SAFETY: the fetched manifest shape is asserted by the script under test.
    const manifest = rawManifest as {
      entries: unknown[];
      failures: { error: string }[];
    };

    expect(manifest.entries).toEqual([]);
    expect(manifest.failures).toEqual([
      expect.objectContaining({ error: "invalid-spec" }),
    ]);
  });

  it("rejects explicit spec path traversal without attempting a fetch", () => {
    const root = createFixture("fetch-real-corpus.mjs");

    writeFixtureFile(
      root,
      "corpus/real/packages.json",
      JSON.stringify({
        schemaVersion: 1,
        packages: [
          { name: "left-pad", version: "1.0.0", file: "../escape.js" },
        ],
      })
    );

    const result = runFixtureScript(root, "fetch-real-corpus.mjs");

    expect(result.status, result.stderr).toBe(0);

    const rawManifest: unknown = JSON.parse(
      fs.readFileSync(path.join(root, "corpus/real/manifest.json"), "utf8")
    );
    // SAFETY: the fetched manifest shape is asserted by the script under test.
    const manifest = rawManifest as {
      entries: unknown[];
      failures: { error: string }[];
    };

    expect(manifest.entries).toEqual([]);
    expect(manifest.failures).toEqual([
      expect.objectContaining({ error: "unsafe-path" }),
    ]);
    expect(fs.existsSync(path.join(root, "escape.js"))).toBe(false);
  });
});
