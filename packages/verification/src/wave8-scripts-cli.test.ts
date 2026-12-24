import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface SwapState {
  movedOld: boolean;
  installedNew: boolean;
}

interface SwapOptions {
  backupPath: string;
  hadOutput: boolean;
  outputRoot: string;
  renameFn?: (from: string, to: string) => Promise<void>;
  stageDir: string;
  swapState: SwapState;
}

interface BundleScript {
  swapOutputRoot: (options: SwapOptions) => Promise<void>;
}

interface FakeResponse {
  arrayBuffer: () => Promise<ArrayBuffer>;
  body: null;
  headers: Headers;
}

interface CorpusScript {
  parseCorpusOptions: (argv: readonly string[]) => {
    concurrency: number;
    force: boolean;
    only: string | null;
  };
  readResponseBytes: (
    response: Response | FakeResponse,
    maxBytes: number
  ) => Promise<Buffer>;
  writeFileAtomic: (
    filePath: string,
    data: string | Uint8Array
  ) => Promise<void>;
}

interface MockAudit {
  status: string;
  rejection?: { code?: string; message?: string } | null;
}

type RestoreModule = typeof import("@cj/restore");

interface CliState {
  audit: MockAudit;
}

const cliState = vi.hoisted(() => {
  const state: CliState = {
    audit: { status: "verified", rejection: null },
  };

  return state;
});

vi.mock(import("@cj/restore"), () => {
  const result = (code: string) => ({
    code,
    changed: false,
    audit: cliState.audit,
  });

  return {
    // SAFETY: the CLI analyze boundary only serializes the mocked report value.
    analyzeProgram: vi.fn<RestoreModule["analyzeProgram"]>(
      () => ({}) as ReturnType<RestoreModule["analyzeProgram"]>
    ),
    // SAFETY: the mocked verified result carries the CLI audit boundary shape.
    cleanBundle: vi.fn<RestoreModule["cleanBundle"]>(
      async (code: string) =>
        result(code) as Awaited<ReturnType<RestoreModule["cleanBundle"]>>
    ),
    // SAFETY: the mocked verified result carries the CLI audit boundary shape.
    rebuildBundle: vi.fn<RestoreModule["rebuildBundle"]>(
      (code: string) =>
        result(code) as ReturnType<RestoreModule["rebuildBundle"]>
    ),
    // SAFETY: the mocked verified result carries the CLI audit boundary shape.
    restoreProgram: vi.fn<RestoreModule["restoreProgram"]>(
      async (code: string) =>
        result(code) as Awaited<ReturnType<RestoreModule["restoreProgram"]>>
    ),
  };
});

import { HELP, runCli } from "cj/cli.js";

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

beforeEach(() => {
  cliState.audit = { status: "verified", rejection: null };
});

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
  const root = temporaryRoot("cj-wave8-scripts-");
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

function writeBundleInputs(root: string, cliSource?: string) {
  writeFixtureFile(
    root,
    "packages/cj/dist/tsc/cli.js",
    cliSource ?? '#!/usr/bin/env node\nconsole.log("cli");\n'
  );
  writeFixtureFile(
    root,
    "packages/cj/dist/tsc/index.js",
    "export const value = 1;\n"
  );
}

function tempNames(packageRoot: string) {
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

describe("bundle-cj rollback helper", () => {
  function prepareSwap() {
    const root = temporaryRoot("cj-wave8-swap-");
    const outputRoot = path.join(root, "dist");
    const stageDir = path.join(root, "stage");
    const swapDir = path.join(root, "swap");
    const backupPath = path.join(swapDir, "previous");

    fs.mkdirSync(outputRoot);
    fs.mkdirSync(stageDir);
    fs.mkdirSync(swapDir);
    fs.writeFileSync(path.join(outputRoot, "index.js"), "old");
    fs.writeFileSync(path.join(stageDir, "index.js"), "new");

    return { backupPath, outputRoot, root, stageDir, swapDir };
  }

  it("retains the saved dist when install and rollback both fail", async () => {
    const bundle = await loadBundleScript();
    const { backupPath, outputRoot, stageDir, swapDir } = prepareSwap();
    const swapState: SwapState = { movedOld: false, installedNew: false };
    const renameFn = async (from: string, to: string) => {
      if (from === stageDir && to === outputRoot) {
        throw new Error("simulated install failure");
      }

      if (from === backupPath && to === outputRoot) {
        throw new Error("simulated rollback failure");
      }

      await fs.promises.rename(from, to);
    };

    await expect(
      bundle.swapOutputRoot({
        backupPath,
        hadOutput: true,
        outputRoot,
        renameFn,
        stageDir,
        swapState,
      })
    ).rejects.toThrow(/previous dist preserved at/u);

    expect(swapState).toEqual({ movedOld: true, installedNew: false });
    expect(fs.existsSync(outputRoot)).toBe(false);
    expect(fs.readFileSync(path.join(backupPath, "index.js"), "utf8")).toBe(
      "old"
    );
    expect(fs.readFileSync(path.join(stageDir, "index.js"), "utf8")).toBe(
      "new"
    );
    expect(fs.existsSync(swapDir)).toBe(true);
  });

  it("clears movedOld only after a successful rollback", async () => {
    const bundle = await loadBundleScript();
    const { backupPath, outputRoot, stageDir } = prepareSwap();
    const swapState: SwapState = { movedOld: false, installedNew: false };
    const renameFn = async (from: string, to: string) => {
      if (from === stageDir && to === outputRoot) {
        throw new Error("simulated install failure");
      }

      await fs.promises.rename(from, to);
    };

    await expect(
      bundle.swapOutputRoot({
        backupPath,
        hadOutput: true,
        outputRoot,
        renameFn,
        stageDir,
        swapState,
      })
    ).rejects.toThrow(/simulated install failure/u);

    expect(swapState).toEqual({ movedOld: false, installedNew: false });
    expect(fs.readFileSync(path.join(outputRoot, "index.js"), "utf8")).toBe(
      "old"
    );
  });
});

describe("bundle-cj locking, recovery and temp cleanup", () => {
  it("recovers a leftover previous dist before validating inputs", () => {
    const root = createFixture("bundle-cj.mjs");
    const packageRoot = path.join(root, "packages/cj");

    writeFixtureFile(
      root,
      "packages/cj/.cj-dist-swap-orphan/previous/tsc/cli.js",
      '#!/usr/bin/env node\nconsole.log("recovered");\n'
    );
    writeFixtureFile(
      root,
      "packages/cj/.cj-dist-swap-orphan/previous/tsc/index.js",
      "export const value = 1;\n"
    );
    writeFixtureFile(
      root,
      "packages/cj/.cj-dist-swap-orphan/previous/tsc/marker.txt",
      "recovered-marker\n"
    );

    const result = runFixtureScript(root, "bundle-cj.mjs");

    expect(result.status, result.stderr).toBe(0);
    expect(
      fs.readFileSync(path.join(packageRoot, "dist/tsc/marker.txt"), "utf8")
    ).toBe("recovered-marker\n");
    expect(tempNames(packageRoot)).toEqual([]);
  });

  it("never copies temporary or hidden entries into dist/tsc", () => {
    const root = createFixture("bundle-cj.mjs");
    const packageRoot = path.join(root, "packages/cj");
    const compiledRoot = path.join(packageRoot, "dist/tsc");

    writeBundleInputs(root);
    writeFixtureFile(root, "packages/cj/dist/tsc/marker.txt", "preserve\n");
    writeFixtureFile(root, "sentinel.txt", "unchanged");
    fs.symlinkSync(
      path.join(root, "sentinel.txt"),
      path.join(compiledRoot, ".bundle-cli.js")
    );
    writeFixtureFile(root, "packages/cj/dist/old.js", "old");

    const result = runFixtureScript(root, "bundle-cj.mjs");

    expect(result.status, result.stderr).toBe(0);
    expect(
      fs.readFileSync(path.join(packageRoot, "dist/tsc/marker.txt"), "utf8")
    ).toBe("preserve\n");
    expect(
      fs
        .readdirSync(path.join(packageRoot, "dist/tsc"))
        .filter((name) => name.startsWith(".bundle-cli-"))
    ).toEqual([]);
    expect(
      fs
        .readdirSync(compiledRoot)
        .filter((name) => name.startsWith(".bundle-cli-"))
    ).toEqual([]);
    expect(tempNames(packageRoot)).toEqual([]);
  });

  it("refuses unexpected symlinks in the copied compiled tree", () => {
    const root = createFixture("bundle-cj.mjs");
    const packageRoot = path.join(root, "packages/cj");
    const compiledRoot = path.join(packageRoot, "dist/tsc");

    writeBundleInputs(root);
    writeFixtureFile(root, "packages/cj/dist/index.js", "old index");
    writeFixtureFile(root, "sentinel.txt", "unchanged");
    fs.symlinkSync(
      path.join(root, "sentinel.txt"),
      path.join(compiledRoot, "escape.js")
    );

    const result = runFixtureScript(root, "bundle-cj.mjs");

    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/refusing symlink/u);
    expect(
      fs.readFileSync(path.join(packageRoot, "dist/index.js"), "utf8")
    ).toBe("old index");
    expect(tempNames(packageRoot)).toEqual([]);
  });

  it("treats a young unreadable lock as busy without deleting it", () => {
    const root = createFixture("bundle-cj.mjs");
    const packageRoot = path.join(root, "packages/cj");
    const lockPath = path.join(packageRoot, ".cj-dist-build.lock");

    writeBundleInputs(root);
    writeFixtureFile(root, "packages/cj/dist/index.js", "old index");
    fs.writeFileSync(lockPath, "");

    const result = runFixtureScript(root, "bundle-cj.mjs");

    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/another build is active/u);
    expect(fs.existsSync(lockPath)).toBe(true);
    expect(
      fs.readFileSync(path.join(packageRoot, "dist/index.js"), "utf8")
    ).toBe("old index");
  });

  it("reclaims an old unreadable stale lock atomically", () => {
    const root = createFixture("bundle-cj.mjs");
    const packageRoot = path.join(root, "packages/cj");
    const lockPath = path.join(packageRoot, ".cj-dist-build.lock");

    writeBundleInputs(root);
    writeFixtureFile(root, "packages/cj/dist/index.js", "old index");
    fs.writeFileSync(lockPath, "");
    const staleTime = new Date(Date.now() - 60_000);

    fs.utimesSync(lockPath, staleTime, staleTime);

    const result = runFixtureScript(root, "bundle-cj.mjs");

    expect(result.status, result.stderr).toBe(0);
    expect(fs.existsSync(lockPath)).toBe(false);
    expect(
      fs.readFileSync(path.join(packageRoot, "dist/index.js"), "utf8")
    ).not.toContain("old index");
    expect(
      fs.readdirSync(packageRoot).filter((name) => name.includes(".stale-"))
    ).toEqual([]);
  });

  it("takes the lock before validating compiled inputs", () => {
    const root = createFixture("bundle-cj.mjs");

    writeFixtureFile(
      root,
      "packages/cj/dist/tsc/index.js",
      "export const value = 1;\n"
    );
    writeFixtureFile(
      root,
      "packages/cj/.cj-dist-build.lock",
      JSON.stringify({ pid: process.pid, token: "held" })
    );

    const result = runFixtureScript(root, "bundle-cj.mjs");

    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/another build is active/u);
    expect(result.stderr).not.toMatch(/missing compiled input/u);
  });

  it("aligns clean-cj-dist with unreadable and stale lock handling", () => {
    const root = createFixture("clean-cj-dist.mjs", false);
    const packageRoot = path.join(root, "packages/cj");
    const lockPath = path.join(packageRoot, ".cj-dist-build.lock");

    writeFixtureFile(root, "packages/cj/dist/index.js", "dist");
    fs.writeFileSync(lockPath, "");

    const busy = runFixtureScript(root, "clean-cj-dist.mjs");

    expect(busy.status).not.toBe(0);
    expect(busy.stderr).toMatch(/another build is active/u);
    expect(fs.existsSync(lockPath)).toBe(true);
    expect(fs.existsSync(path.join(packageRoot, "dist/index.js"))).toBe(true);

    const staleTime = new Date(Date.now() - 60_000);

    fs.utimesSync(lockPath, staleTime, staleTime);
    const cleaned = runFixtureScript(root, "clean-cj-dist.mjs");

    expect(cleaned.status, cleaned.stderr).toBe(0);
    expect(fs.existsSync(path.join(packageRoot, "dist"))).toBe(false);
    expect(fs.existsSync(lockPath)).toBe(false);
  });
});

function validManifestEntry(pkg: string, version: string, bytes = 512) {
  return {
    id: `${pkg}@${version}`,
    package: pkg,
    version,
    file: `bundles/${pkg}@${version}.js`,
    sha256: "a".repeat(64),
    bytes,
  };
}

describe("fetch-real-corpus options, merge and atomic writes", () => {
  it("parses strict options and rejects unknown or missing values", async () => {
    const corpus = await loadCorpusScript();

    expect(corpus.parseCorpusOptions([])).toEqual({
      concurrency: 4,
      force: false,
      only: null,
    });
    expect(
      corpus.parseCorpusOptions([
        "--force",
        "--only",
        "@scope/pkg",
        "--concurrency",
        "2",
      ])
    ).toEqual({ concurrency: 2, force: true, only: "@scope/pkg" });
    expect(() => corpus.parseCorpusOptions(["--only"])).toThrow(
      /missing value/u
    );
    expect(() => corpus.parseCorpusOptions(["--only", "--force"])).toThrow(
      /missing value/u
    );
    expect(() => corpus.parseCorpusOptions(["--concurrency"])).toThrow(
      /missing value/u
    );
    expect(() => corpus.parseCorpusOptions(["--unknown"])).toThrow(
      /unknown option/u
    );
    expect(() => corpus.parseCorpusOptions(["--only", "../escape"])).toThrow(
      /invalid --only/u
    );
    expect(() => corpus.parseCorpusOptions(["--concurrency", "zero"])).toThrow(
      /invalid --concurrency/u
    );
  });

  it("merges unselected previous entries and failures under --only", () => {
    const root = createFixture("fetch-real-corpus.mjs");
    const alphaOld = validManifestEntry("alpha", "0.1.0");
    const beta = validManifestEntry("beta", "1.0.0", 600);

    writeFixtureFile(
      root,
      "corpus/real/packages.json",
      JSON.stringify({
        schemaVersion: 1,
        packages: [
          { name: "alpha", version: "bad" },
          { name: "beta", version: "1.0.0" },
        ],
      })
    );
    writeFixtureFile(
      root,
      "corpus/real/manifest.json",
      JSON.stringify({
        schemaVersion: 1,
        entries: [alphaOld, beta],
        failures: [
          { id: "alpha@0.2.0", error: "old-alpha" },
          { id: "beta@0.9.0", error: "old-beta" },
        ],
      })
    );

    const result = runFixtureScript(root, "fetch-real-corpus.mjs", [
      "--only",
      "alpha",
    ]);

    expect(result.status, result.stderr).toBe(0);

    const manifest = JSON.parse(
      fs.readFileSync(path.join(root, "corpus/real/manifest.json"), "utf8")
    );

    expect(manifest.entries).toEqual([beta]);
    expect(manifest.failures).toEqual([
      expect.objectContaining({ id: "alpha@bad", error: "invalid-spec" }),
      expect.objectContaining({ id: "beta@0.9.0", error: "old-beta" }),
    ]);
  });

  it.each([
    [["--only", "missing"], /unknown --only package/u],
    [["--only", "alpha", "--unknown"], /unknown option/u],
    [["--only", "--force"], /missing value/u],
    [["--concurrency"], /missing value/u],
  ])(
    "rejects invalid argv %j without rewriting the manifest",
    (args, pattern) => {
      const root = createFixture("fetch-real-corpus.mjs");
      const manifestText = JSON.stringify({
        schemaVersion: 1,
        entries: [validManifestEntry("alpha", "1.0.0")],
        failures: [],
      });

      writeFixtureFile(
        root,
        "corpus/real/packages.json",
        JSON.stringify({
          schemaVersion: 1,
          packages: [{ name: "alpha", version: "bad" }],
        })
      );
      writeFixtureFile(root, "corpus/real/manifest.json", manifestText);

      const result = runFixtureScript(root, "fetch-real-corpus.mjs", args);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(pattern);
      expect(
        fs.readFileSync(path.join(root, "corpus/real/manifest.json"), "utf8")
      ).toBe(manifestText);
    }
  );

  it("writes atomically with bounded temp names and preserves modes", async () => {
    const corpus = await loadCorpusScript();
    const directory = temporaryRoot("cj-wave8-corpus-");
    const longPath = path.join(directory, `${"v".repeat(249)}.js`);
    const existing = path.join(directory, "existing.json");

    fs.writeFileSync(existing, "old", { mode: 0o600 });
    await corpus.writeFileAtomic(existing, "new");

    expect(fs.readFileSync(existing, "utf8")).toBe("new");

    if (process.platform !== "win32") {
      expect(fs.statSync(existing).mode & 0o777).toBe(0o600);
    }

    await corpus.writeFileAtomic(longPath, "long-name");

    expect(fs.readFileSync(longPath, "utf8")).toBe("long-name");
    expect(
      fs.readdirSync(directory).filter((name) => name.endsWith(".tmp"))
    ).toEqual([]);
  });

  it("bounds null and non-stream response bodies", async () => {
    const corpus = await loadCorpusScript();

    await expect(
      corpus.readResponseBytes(new Response(null), 8)
    ).resolves.toEqual(Buffer.alloc(0));

    let arrayBufferCalls = 0;
    const declaredTooLarge: FakeResponse = {
      arrayBuffer: async () => {
        arrayBufferCalls += 1;
        return new ArrayBuffer(16);
      },
      body: null,
      headers: new Headers({ "content-length": "16" }),
    };

    await expect(corpus.readResponseBytes(declaredTooLarge, 8)).rejects.toThrow(
      /too-large:16/u
    );
    expect(arrayBufferCalls).toBe(0);

    const undeclared: FakeResponse = {
      arrayBuffer: async () => new ArrayBuffer(16),
      body: null,
      headers: new Headers(),
    };

    await expect(corpus.readResponseBytes(undeclared, 8)).rejects.toThrow(
      /missing-content-length/u
    );

    const lying: FakeResponse = {
      arrayBuffer: async () => new ArrayBuffer(16),
      body: null,
      headers: new Headers({ "content-length": "4" }),
    };

    await expect(corpus.readResponseBytes(lying, 8)).rejects.toThrow(
      /too-large:16/u
    );
  });
});

function captureStreams() {
  const stdout: string[] = [];
  const stderr: string[] = [];

  return {
    stderr: { write: (chunk: string) => stderr.push(chunk) },
    stderrText: () => stderr.join(""),
    stdout: { write: (chunk: string) => stdout.push(chunk) },
    stdoutText: () => stdout.join(""),
  };
}

async function nextTurn() {
  // oxlint-disable-next-line promise/avoid-new -- allow pending writes to settle one event-loop turn
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
}

function deferredCompletion() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  // oxlint-disable-next-line promise/avoid-new -- tests need an externally settled completion promise
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  return { promise, reject, resolve };
}

type StreamErrorCallback = (error?: Error | null) => void;
type RestWriterArg = string | undefined | StreamErrorCallback;

type TestEventWriter = (
  chunk: string,
  encodingOrCallback?: undefined | StreamErrorCallback,
  callback?: StreamErrorCallback
) => boolean | undefined;

function eventStreamWriter(
  write: TestEventWriter,
  listeners: Map<string, (error: Error) => void>
) {
  return {
    once(event: string, listener: (error: Error) => void) {
      listeners.set(event, listener);
    },
    removeListener(event: string, listener: (error: Error) => void) {
      if (listeners.get(event) === listener) {
        listeners.delete(event);
      }
    },
    write,
  };
}

describe("CLI callback stream forms", () => {
  it("supports 3-argument write(chunk, encoding, callback) writers", async () => {
    const io = captureStreams();
    const listeners = new Map<string, (error: Error) => void>();
    const calls: { callbackType: string; encodingType: string }[] = [];
    const stdout = eventStreamWriter(
      (
        _chunk: string,
        encoding?: undefined | StreamErrorCallback,
        callback?: StreamErrorCallback
      ) => {
        calls.push({
          callbackType: typeof callback,
          encodingType: typeof encoding,
        });
        process.nextTick(() => callback?.(new Error("3arg failure")));
        return true;
      },
      listeners
    );

    await expect(
      runCli(["--help"], { stderr: io.stderr, stdout })
    ).resolves.toBe(1);

    expect(calls).toEqual([
      { callbackType: "function", encodingType: "undefined" },
    ]);
    expect(io.stderrText()).toContain("cannot write stdout");
    expect(io.stderrText()).toContain("3arg failure");
  });

  it("supports 2-argument write(chunk, callback) writers", async () => {
    const io = captureStreams();
    const listeners = new Map<string, (error: Error) => void>();
    const stdout = eventStreamWriter(
      (_chunk: string, callback?: StreamErrorCallback) => {
        process.nextTick(() => callback?.(new Error("2arg failure")));
        return true;
      },
      listeners
    );

    await expect(
      runCli(["--help"], { stderr: io.stderr, stdout })
    ).resolves.toBe(1);

    expect(io.stderrText()).toContain("2arg failure");
  });

  it("waits for rest-arity callback writers instead of synthesizing success", async () => {
    const io = captureStreams();
    const listeners = new Map<string, (error: Error) => void>();
    const stdout = eventStreamWriter((...args: RestWriterArg[]) => {
      const done = args.at(-1);

      setTimeout(() => {
        if (typeof done === "function") {
          done(new Error("rest failure"));
        }
      }, 10);
      return true;
    }, listeners);

    await expect(
      runCli(["--help"], { stderr: io.stderr, stdout })
    ).resolves.toBe(1);

    expect(io.stderrText()).toContain("rest failure");
  });

  it("resolves rest-arity callback writers after the callback succeeds", async () => {
    const io = captureStreams();
    const listeners = new Map<string, (error: Error) => void>();
    const stdout = eventStreamWriter((...args: RestWriterArg[]) => {
      const done = args.at(-1);

      process.nextTick(() => {
        if (typeof done === "function") {
          done(null);
        }
      });
      return true;
    }, listeners);

    await expect(
      runCli(["--help"], { stderr: io.stderr, stdout })
    ).resolves.toBe(0);
    expect(io.stderrText()).toBe("");
  });

  it("waits for rest callback writers that return undefined", async () => {
    const io = captureStreams();
    const listeners = new Map<string, (error: Error) => void>();
    const stdout = eventStreamWriter((...args: RestWriterArg[]) => {
      const done = args.at(-1);

      setTimeout(() => {
        if (typeof done === "function") {
          done(new Error("undefined rest failure"));
        }
      }, 10);
    }, listeners);

    await expect(
      runCli(["--help"], { stderr: io.stderr, stdout })
    ).resolves.toBe(1);
    expect(io.stderrText()).toContain("undefined rest failure");
  });

  it("waits for zero-arity callback writers that use arguments", async () => {
    const io = captureStreams();
    const listeners = new Map<string, (error: Error) => void>();
    // oxlint-disable-next-line prefer-arrow-callback -- exercises an arguments-based zero-arity writer
    const write = function write() {
      // SAFETY: the CLI passes its callback at argument index 1 for zero/rest writers.
      const done = arguments[1] as StreamErrorCallback | undefined;

      setTimeout(() => {
        done?.(new Error("zero arity failure"));
      }, 10);
    };
    const stdout = {
      once(event: string, listener: (error: Error) => void) {
        listeners.set(event, listener);
      },
      removeListener(event: string, listener: (error: Error) => void) {
        if (listeners.get(event) === listener) {
          listeners.delete(event);
        }
      },
      write,
    };

    await expect(
      runCli(["--help"], { stderr: io.stderr, stdout })
    ).resolves.toBe(1);
    expect(io.stderrText()).toContain("zero arity failure");
  });

  it("keeps Node Writable callback streams working", async () => {
    const io = captureStreams();
    const stdout = new Writable({
      write(_chunk, _encoding, callback) {
        process.nextTick(() => callback(new Error("node writable failure")));
      },
    });

    await expect(
      runCli(["--help"], { stderr: io.stderr, stdout })
    ).resolves.toBe(1);

    // oxlint-disable-next-line promise/avoid-new -- allow async writable error events to settle
    await new Promise((resolve) => {
      setImmediate(resolve);
    });

    expect(io.stderrText()).toContain("node writable failure");
  });
});

describe("CLI explicit write completion protocol", () => {
  it("exits 0 for a sync rest-argument writer that never calls a callback", async () => {
    const io = captureStreams();
    const listeners = new Map<string, (error: Error) => void>();
    const received: RestWriterArg[][] = [];
    const stdout = {
      ...eventStreamWriter((...args: RestWriterArg[]) => {
        received.push(args);
        return true;
      }, listeners),
      completion: "sync" as const,
    };

    await expect(
      runCli(["--help"], { stderr: io.stderr, stdout })
    ).resolves.toBe(0);

    expect(received).toEqual([[HELP]]);
    expect(io.stderrText()).toBe("");
  });

  it("waits for an explicit promise writer before completing", async () => {
    const io = captureStreams();
    const completion = deferredCompletion();
    const stdout = {
      completion: "promise" as const,
      write: () => completion.promise,
    };
    const run = runCli(["--help"], { stderr: io.stderr, stdout });
    let finished = false;
    void run.then(() => {
      finished = true;
    });

    await nextTurn();

    expect(finished).toBe(false);

    completion.resolve();

    await expect(run).resolves.toBe(0);
    expect(finished).toBe(true);
    expect(io.stderrText()).toBe("");
  });

  it("returns 1 when an explicit promise writer rejects", async () => {
    const io = captureStreams();
    const stdout = {
      completion: "promise" as const,
      write: () => Promise.reject(new Error("EPIPE: promise rejection")),
    };

    await expect(
      runCli(["--help"], { stderr: io.stderr, stdout })
    ).resolves.toBe(1);

    expect(io.stderrText()).toContain("cannot write stdout");
    expect(io.stderrText()).toContain("EPIPE: promise rejection");
  });

  it("returns 1 when an explicit sync writer throws", async () => {
    const io = captureStreams();
    const listeners = new Map<string, (error: Error) => void>();
    const stdout = {
      ...eventStreamWriter(() => {
        throw new Error("sync writer failure");
      }, listeners),
      completion: "sync" as const,
    };

    await expect(
      runCli(["--help"], { stderr: io.stderr, stdout })
    ).resolves.toBe(1);

    expect(io.stderrText()).toContain("cannot write stdout");
    expect(io.stderrText()).toContain("sync writer failure");
  });

  it("waits for an explicit 2-argument callback writer before completing", async () => {
    const io = captureStreams();
    const chunks: string[] = [];
    let done: StreamErrorCallback | undefined;
    let calls = 0;
    const stdout = {
      completion: "callback" as const,
      write: (chunk: string, callback?: StreamErrorCallback) => {
        calls += 1;
        chunks.push(chunk);
        done = callback;
        return true;
      },
    };
    const run = runCli(["--help"], { stderr: io.stderr, stdout });
    let finished = false;
    void run.then(() => {
      finished = true;
    });

    await nextTurn();

    expect(calls).toBe(1);
    expect(chunks).toEqual([HELP]);
    expect(done).toBeTypeOf("function");
    expect(finished).toBe(false);

    done?.(null);

    await expect(run).resolves.toBe(0);
    expect(finished).toBe(true);
    expect(io.stderrText()).toBe("");
  });

  it("waits for an explicit 3-argument callback writer before completing", async () => {
    const io = captureStreams();
    let seenEncoding: string | undefined;
    let seenCallback: StreamErrorCallback | undefined;
    const stdout = {
      completion: "callback" as const,
      write: (
        _chunk: string,
        encoding?: string,
        callback?: StreamErrorCallback
      ) => {
        seenEncoding = encoding;
        seenCallback = callback;
        return true;
      },
    };
    const run = runCli(["--help"], { stderr: io.stderr, stdout });
    let finished = false;
    void run.then(() => {
      finished = true;
    });

    await nextTurn();

    expect(seenEncoding).toBeUndefined();
    expect(seenCallback).toBeTypeOf("function");
    expect(finished).toBe(false);

    seenCallback?.(null);

    await expect(run).resolves.toBe(0);
    expect(finished).toBe(true);
  });

  it("passes a trailing callback to explicit rest-argument callback writers", async () => {
    const io = captureStreams();
    const listeners = new Map<string, (error: Error) => void>();
    const stdout = {
      ...eventStreamWriter((...args: RestWriterArg[]) => {
        const done = args.at(-1);
        setTimeout(() => {
          if (typeof done === "function") {
            done(null);
          }
        }, 10);
        return true;
      }, listeners),
      completion: "callback" as const,
    };
    const run = runCli(["--help"], { stderr: io.stderr, stdout });
    let finished = false;
    void run.then(() => {
      finished = true;
    });

    await nextTurn();

    expect(finished).toBe(false);
    await expect(run).resolves.toBe(0);
    expect(finished).toBe(true);
    expect(io.stderrText()).toBe("");
  });

  it("returns 1 on a delayed callback EPIPE", async () => {
    const io = captureStreams();
    const stdout = {
      completion: "callback" as const,
      write: (_chunk: string, callback?: StreamErrorCallback) => {
        setTimeout(() => {
          callback?.(new Error("EPIPE: delayed callback"));
        }, 10);
        return true;
      },
    };

    await expect(
      runCli(["--help"], { stderr: io.stderr, stdout })
    ).resolves.toBe(1);

    expect(io.stderrText()).toContain("cannot write stdout");
    expect(io.stderrText()).toContain("EPIPE: delayed callback");
  });

  it("returns 1 on a delayed error event from an explicit writer", async () => {
    const io = captureStreams();
    const listeners = new Map<string, (error: Error) => void>();
    const stdout = {
      ...eventStreamWriter(() => {
        setTimeout(() => {
          listeners.get("error")?.(new Error("EPIPE: delayed event"));
        }, 10);
        return true;
      }, listeners),
      completion: "callback" as const,
    };

    await expect(
      runCli(["--help"], { stderr: io.stderr, stdout })
    ).resolves.toBe(1);

    expect(io.stderrText()).toContain("cannot write stdout");
    expect(io.stderrText()).toContain("EPIPE: delayed event");
  });

  it("does not publish a verified audit when an explicit stdout writer fails after a delay", async () => {
    const directory = temporaryRoot("cj-wave8-audit-");
    const inputPath = path.join(directory, "input.js");
    const auditPath = path.join(directory, "audit.json");

    fs.writeFileSync(inputPath, "var a = 1;", "utf8");
    const io = captureStreams();
    const stdout = {
      completion: "callback" as const,
      write: (_chunk: string, callback?: StreamErrorCallback) => {
        setTimeout(() => {
          callback?.(new Error("EPIPE: delayed stdout failure"));
        }, 10);
        return true;
      },
    };

    await expect(
      runCli([inputPath, "--rebuild", "--audit", auditPath], {
        stderr: io.stderr,
        stdout,
      })
    ).resolves.toBe(1);

    expect(fs.existsSync(auditPath)).toBe(false);
    expect(fs.readdirSync(directory)).toEqual(["input.js"]);
    expect(io.stderrText()).toContain("cannot write stdout");
    expect(io.stderrText()).toContain("EPIPE: delayed stdout failure");
  });

  it("keeps legacy heuristic dispatch for undeclared custom writers", async () => {
    const io = captureStreams();
    const listeners = new Map<string, (error: Error) => void>();
    const chunks: string[] = [];
    const syncStdout = eventStreamWriter((chunk: string) => {
      chunks.push(chunk);
      return true;
    }, listeners);

    await expect(
      runCli(["--help"], { stderr: io.stderr, stdout: syncStdout })
    ).resolves.toBe(0);
    expect(chunks).toEqual([HELP]);

    const restStdout = eventStreamWriter((...args: RestWriterArg[]) => {
      const done = args.at(-1);
      setTimeout(() => {
        if (typeof done === "function") {
          done(null);
        }
      }, 10);
      return true;
    }, listeners);

    await expect(
      runCli(["--help"], { stderr: io.stderr, stdout: restStdout })
    ).resolves.toBe(0);
    expect(io.stderrText()).toBe("");
  });
});

describe("CLI audit rejection and evidence bounds", () => {
  function createInput(directory: string) {
    const inputPath = path.join(directory, "input.js");

    fs.writeFileSync(inputPath, "var a = 1;", "utf8");
    return inputPath;
  }

  it.each([
    ["missing rejection", { status: "unverified", rejection: null }],
    ["absent rejection field", { status: "unverified" }],
    [
      "malformed rejection",
      { status: "unverified", rejection: { code: "", message: "mismatch" } },
    ],
  ])(
    "rejects unverified audit with %s before output",
    async (_label, audit) => {
      const directory = temporaryRoot("cj-wave8-audit-");
      const inputPath = createInput(directory);
      const outputPath = path.join(directory, "out.js");
      const auditPath = path.join(directory, "audit.json");

      fs.writeFileSync(auditPath, "previous-audit", "utf8");
      cliState.audit = audit;
      const io = captureStreams();

      await expect(
        runCli(
          [inputPath, "--rebuild", "-o", outputPath, "--audit", auditPath],
          io
        )
      ).resolves.toBe(1);

      expect(fs.existsSync(outputPath)).toBe(false);
      expect(fs.readFileSync(auditPath, "utf8")).toBe("previous-audit");
      expect(io.stderrText()).toMatch(/rejection evidence|rejection without/u);
    }
  );

  it("keeps legitimate unverified audits with rejection under --no-strict", async () => {
    const directory = temporaryRoot("cj-wave8-audit-");
    const inputPath = createInput(directory);
    const outputPath = path.join(directory, "out.js");

    cliState.audit = {
      status: "unverified",
      rejection: { code: "behavior-mismatch", message: "mismatch" },
    };
    const io = captureStreams();

    await expect(
      runCli([inputPath, "--restore", "--no-strict", "-o", outputPath], io)
    ).resolves.toBe(0);

    expect(fs.readFileSync(outputPath, "utf8")).toBe("var a = 1;");
    expect(io.stderrText()).toContain("warning: restore kept an unverified");
  });

  it("rejects oversized dynamic evidence before parsing while keeping UTF-8 checks", async () => {
    const directory = temporaryRoot("cj-wave8-audit-");
    const inputPath = createInput(directory);
    const dynamicPath = path.join(directory, "large.json");

    fs.writeFileSync(dynamicPath, `{"x":"${"a".repeat(1_048_576)}"}`);
    const io = captureStreams();

    await expect(
      runCli([inputPath, "--analyze", "--dynamic", dynamicPath], io)
    ).resolves.toBe(1);
    expect(io.stderrText()).toContain("exceeds");
    expect(io.stderrText()).toContain("bytes");

    const invalidUtf8 = path.join(directory, "invalid.json");

    fs.writeFileSync(invalidUtf8, Buffer.from([0x7b, 0xff, 0x7d]));
    const utf8Io = captureStreams();

    await expect(
      runCli([inputPath, "--analyze", "--dynamic", invalidUtf8], utf8Io)
    ).resolves.toBe(1);
    expect(utf8Io.stderrText()).toMatch(/not valid UTF-8/u);
  });
});
