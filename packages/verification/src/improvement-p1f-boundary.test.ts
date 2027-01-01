/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unsafe-dictionary-type, anti-slop/no-unknown-parameters, landmines/no-explicit-return-types -- boundary tests inspect package manifests and mutate baseline fixtures */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { apiCompatLane, captureApi } from "./vv/checks/api-compat.js";
import { DEFAULT_CONFIG, mergeConfig } from "./vv/config.js";

const root = process.cwd();
const directories: string[] = [];

const INTERNAL_PACKAGES = [
  "packages/analysis/package.json",
  "packages/core/package.json",
  "packages/engine/package.json",
  "packages/restore/package.json",
  "packages/verification/package.json",
] as const;

interface PackageManifest {
  readonly name?: string;
  readonly version?: string;
  readonly private?: boolean;
  readonly exports?: Record<string, unknown>;
}

function readManifest(relative: string): PackageManifest {
  return JSON.parse(
    fs.readFileSync(path.join(root, relative), "utf-8")
  ) as PackageManifest;
}

function tempDirectory() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cj-p1f-boundary-"));

  directories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    fs.rmSync(directory, { force: true, recursive: true });
  }
});

function apiContext(cwd: string) {
  return {
    cwd,
    config: mergeConfig(DEFAULT_CONFIG, {
      check: { apiBaseline: "api.json" },
    }),
  };
}

function writeBaseline(cwd: string, document: unknown) {
  fs.writeFileSync(
    path.join(cwd, "api.json"),
    JSON.stringify(document),
    "utf-8"
  );
}

/** Resolve a package subpath with the exact-key exports policy (no wildcard). */
function isPubliclyExported(
  exportsMap: Record<string, unknown>,
  specifier: string
) {
  return Object.keys(exportsMap).some(
    (key) => key === specifier || key.includes("*")
  );
}

describe("public facade and internal package boundary", () => {
  it("keeps cj as the stable facade with only public entry points", () => {
    const manifest = readManifest("packages/cj/package.json");
    const exportsMap = manifest.exports ?? {};

    expect(manifest.name).toBe("cj");

    // Trusted PR checks restore both manifests and ontology schema from base.
    const schema = fs.readFileSync(
      path.join(root, "ontology/schema/cj-ontology.ttl"),
      "utf-8"
    );

    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+$/u);
    expect(schema).toContain(`owl:versionInfo "${manifest.version}"`);
    expect(Object.keys(exportsMap).sort()).toEqual([
      ".",
      "./cli.js",
      "./package.json",
    ]);
    expect(isPubliclyExported(exportsMap, "./cli.js")).toBe(true);
    expect(isPubliclyExported(exportsMap, "./cli/options.js")).toBe(false);
    expect(isPubliclyExported(exportsMap, "./cli/adapters.js")).toBe(false);
    expect(isPubliclyExported(exportsMap, "./cli/diagnostics.js")).toBe(false);
  });

  it("keeps workspace packages private at 0.0.0 with internal wildcard exports", () => {
    const rootManifest = readManifest("package.json");

    expect(rootManifest.private).toBe(true);
    expect(rootManifest.version).toBe("0.0.0");

    for (const relative of INTERNAL_PACKAGES) {
      const manifest = readManifest(relative);
      const exportsMap = manifest.exports ?? {};

      expect(manifest.private, relative).toBe(true);
      expect(manifest.version, relative).toBe("0.0.0");
      expect(manifest.name, relative).toMatch(/^@cj\//u);
      expect(
        Object.keys(exportsMap).some((key) => key.includes("*")),
        relative
      ).toBe(true);
    }

    const docs = fs.readFileSync(path.join(root, "docs/cli.md"), "utf-8");

    expect(docs).toContain("2.1.4");
    expect(docs).toContain("0.0.0");
    expect(docs).toContain("internal/experimental");
  });

  it("accepts the checked-in API baseline and rejects API or schema changes", async () => {
    const cwd = tempDirectory();
    const snapshot = await captureApi();

    writeBaseline(cwd, {
      schemaVersion: snapshot.schemaVersion,
      capturedAt: snapshot.capturedAt,
      surfaces: snapshot.surfaces,
    });

    const passing = await apiCompatLane.run(apiContext(cwd));

    expect(passing.status).toBe("pass");
    expect(passing.findings).toEqual([]);

    const arityChanged = JSON.parse(JSON.stringify(snapshot)) as {
      surfaces: {
        cli: { runCli: { type: string; arity: number | null } };
      };
    };

    arityChanged.surfaces.cli.runCli.arity = 2;
    writeBaseline(cwd, arityChanged);

    const arityResult = await apiCompatLane.run(apiContext(cwd));

    expect(arityResult.status).toBe("fail");
    expect(arityResult.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "api-arity-changed" }),
      ])
    );

    const typeChanged = JSON.parse(JSON.stringify(snapshot)) as {
      surfaces: {
        library: {
          cleanBundle: { type: string; arity: number | null };
        };
      };
    };

    typeChanged.surfaces.library.cleanBundle.type = "number";
    typeChanged.surfaces.library.cleanBundle.arity = null;
    writeBaseline(cwd, typeChanged);

    const typeResult = await apiCompatLane.run(apiContext(cwd));

    expect(typeResult.status).toBe("fail");
    expect(typeResult.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "api-type-changed" }),
      ])
    );

    const schemaChanged = JSON.parse(JSON.stringify(snapshot)) as {
      schemaVersion: number;
    };

    schemaChanged.schemaVersion = 2;
    writeBaseline(cwd, schemaChanged);

    const schemaResult = await apiCompatLane.run(apiContext(cwd));

    expect(schemaResult.status).toBe("fail");
    expect(schemaResult.findings).toEqual([
      expect.objectContaining({ code: "api-baseline-invalid" }),
    ]);
  });

  it("passes the checked-in baseline against the current API surface", async () => {
    const cwd = tempDirectory();
    const checkedIn = fs.readFileSync(
      path.join(root, "packages/verification/src/vv/baselines/api.json"),
      "utf-8"
    );

    fs.writeFileSync(path.join(cwd, "api.json"), checkedIn, "utf-8");

    const result = await apiCompatLane.run(apiContext(cwd));

    expect(result.status).toBe("pass");
    expect(result.findings).toEqual([]);
  });
});
