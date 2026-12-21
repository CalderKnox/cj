import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { collectEnvironment } from "./harness/environment.js";
import { hashJson } from "./harness/stable.js";
import type { TestFileResult, TestRunner } from "./harness/test-runner.js";
import {
  DEFAULT_CONFIG,
  createContext,
  hashCorpus,
  mergeConfig,
  runTest,
} from "./index.js";
import type { TestStageContext } from "./stages/helpers.js";
import {
  CORPUS_FLOOR_PATH,
  TEST_DISCOVERY_EXCLUDES,
  TEST_DISCOVERY_INCLUDE,
  TRUSTED_BASELINE_ENV,
  checkCorpusFloor,
  discoverTestFiles,
  parseVitestFileCounts,
  refreshCorpusFloorManifest,
  resolveCorpusFloorMode,
} from "./test-lanes/corpus-floor.js";

const A = "packages/verification/src/a.test.ts";
const B = "packages/verification/src/b.test.ts";
const C = "packages/verification/src/nested/c.test.ts";

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "cj-vv-manifest-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));

  tempDirs.push(dir);
  return dir;
}

function writeFile(cwd: string, relative: string, content = "") {
  const target = path.join(cwd, relative);

  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, "utf-8");
}

function writeFloor(cwd: string, files: { [name: string]: number }) {
  writeFile(
    cwd,
    CORPUS_FLOOR_PATH,
    JSON.stringify({ schemaVersion: 1, files })
  );
}

function makeFloor(files: { [name: string]: number }) {
  return { available: true, files, reason: null };
}

function makeRunner(fileResults: readonly { name: string; tests: number }[]) {
  const total = fileResults.reduce((sum, file) => sum + file.tests, 0);
  const results: TestFileResult[] = fileResults.map((file) => ({
    name: file.name,
    status: "pass",
    tests: file.tests,
    failed: 0,
  }));
  const runner: TestRunner = async ({ minTests = 0 } = {}) => ({
    status: "pass",
    summary: {
      total,
      executed: total,
      passed: total,
      failed: 0,
      pending: 0,
      todo: 0,
      files: fileResults.length,
      minTests,
      success: true,
    },
    fileResults: results,
    failedTests: [],
    command: ["fake-vitest"],
    exitCode: 0,
    timedOut: false,
    durationMs: 0,
    stdout: "",
    stderr: "",
    error: null,
  });

  return runner;
}

function makeTestContext(
  cwd: string,
  fileResults: readonly { name: string; tests: number }[],
  options: {
    corpusFloorMode?: "candidate" | "trusted";
    discoveredTestFiles?: readonly string[];
  } = {}
) {
  const config = mergeConfig(DEFAULT_CONFIG, {
    test: { minTests: 1, lanes: ["test/boundary"] },
  });
  const context: TestStageContext = {
    ...createContext({
      cases: [],
      config,
      configHash: hashJson(config),
      corpusHash: hashCorpus([]),
      cwd,
      deobfuscateAsync: async (code) => code,
      testRunner: makeRunner(fileResults),
      environment: collectEnvironment({ cwd }),
    }),
    // CI trusted jobs export CJ_VV_TRUSTED_BASELINE=1; keep fixture tests
    // deterministic unless a test explicitly selects trusted mode.
    corpusFloorMode: options.corpusFloorMode ?? "candidate",
    ...options,
  };

  return context;
}

describe("test manifest discovery", () => {
  it("mirrors vitest include and excludes and returns sorted paths", () => {
    const cwd = makeTempDir();

    writeFile(cwd, A);
    writeFile(cwd, C);
    writeFile(cwd, "packages/verification/src/helper.ts");
    writeFile(cwd, "packages/verification/src/nested/helper.ts");

    for (const excluded of [
      "node_modules",
      "dist",
      ".git",
      ".claude",
      ".orca",
      "coverage",
    ]) {
      writeFile(cwd, `packages/verification/src/${excluded}/ignored.test.ts`);
      writeFile(
        cwd,
        `packages/verification/src/nested/${excluded}/ignored.test.ts`
      );
    }

    expect(discoverTestFiles(cwd)).toEqual([A, C]);
  });

  it("keeps discovery constants aligned with vitest.config.ts", () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), "vitest.config.ts"),
      "utf-8"
    );

    expect(source).toContain(JSON.stringify(TEST_DISCOVERY_INCLUDE));

    for (const pattern of TEST_DISCOVERY_EXCLUDES) {
      expect(source).toContain(JSON.stringify(pattern));
    }
  });

  it("returns no files when the discovery root is absent", () => {
    expect(discoverTestFiles(makeTempDir())).toEqual([]);
  });
});

describe("candidate exact manifest mode", () => {
  it("passes when A and B are registered and meet their floors", () => {
    const findings = checkCorpusFloor(
      [
        { name: A, tests: 2 },
        { name: B, tests: 1 },
      ],
      makeFloor({ [A]: 2, [B]: 1 }),
      { mode: "candidate", discovered: [A, B] }
    );

    expect(findings).toEqual([]);
  });

  it("rejects an unregistered extra test file when candidate manifest omits B", () => {
    const findings = checkCorpusFloor(
      [
        { name: A, tests: 2 },
        { name: B, tests: 1 },
      ],
      makeFloor({ [A]: 2 }),
      { mode: "candidate", discovered: [A, B] }
    );

    expect(findings).toEqual([
      expect.objectContaining({
        severity: "error",
        code: "unregistered-test-file",
        file: B,
      }),
    ]);
  });

  it("rejects a registered file that disappeared and a below-floor count", () => {
    const missing = checkCorpusFloor(
      [{ name: A, tests: 2 }],
      makeFloor({ [A]: 2, [B]: 1 }),
      { mode: "candidate", discovered: [A] }
    );

    expect(missing).toEqual([
      expect.objectContaining({
        code: "missing-test-file",
        file: B,
      }),
    ]);

    const below = checkCorpusFloor(
      [{ name: A, tests: 1 }],
      makeFloor({ [A]: 2 }),
      { mode: "candidate", discovered: [A] }
    );

    expect(below).toEqual([
      expect.objectContaining({
        code: "test-file-budget",
        file: A,
        expected: 2,
        actual: 1,
      }),
    ]);
  });

  it("rejects a registered file missing from discovery even when results claim it ran", () => {
    const findings = checkCorpusFloor(
      [
        { name: A, tests: 2 },
        { name: B, tests: 1 },
      ],
      makeFloor({ [A]: 2, [B]: 1 }),
      { mode: "candidate", discovered: [A] }
    );

    expect(findings).toEqual([
      expect.objectContaining({
        code: "missing-test-file",
        file: B,
      }),
    ]);
  });
});

describe("trusted base manifest mode", () => {
  it("tolerates extra candidate-added test files not yet in the base manifest", () => {
    const findings = checkCorpusFloor(
      [
        { name: A, tests: 2 },
        { name: B, tests: 1 },
      ],
      makeFloor({ [A]: 2 }),
      { mode: "trusted", discovered: [A, B] }
    );

    expect(findings).toEqual([]);
  });

  it("still rejects missing base files and below-floor counts", () => {
    const findings = checkCorpusFloor(
      [{ name: A, tests: 1 }],
      makeFloor({ [A]: 2, [B]: 1 }),
      { mode: "trusted", discovered: [A, C] }
    );

    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "missing-test-file",
          file: B,
        }),
        expect.objectContaining({
          code: "test-file-budget",
          file: A,
          expected: 2,
          actual: 1,
        }),
      ])
    );
    expect(
      findings.some((entry) => entry.code === "unregistered-test-file")
    ).toBe(false);
  });

  it("resolves trusted mode only from the explicit environment flag", () => {
    expect(resolveCorpusFloorMode({})).toBe("candidate");
    expect(resolveCorpusFloorMode({ [TRUSTED_BASELINE_ENV]: "1" })).toBe(
      "trusted"
    );
    expect(resolveCorpusFloorMode({ [TRUSTED_BASELINE_ENV]: "0" })).toBe(
      "candidate"
    );
    expect(resolveCorpusFloorMode({ [TRUSTED_BASELINE_ENV]: "true" })).toBe(
      "candidate"
    );
  });
});

describe("test stage manifest wiring", () => {
  it("passes candidate A+B registered and fails when B is omitted", async () => {
    const cwd = makeTempDir();

    writeFile(cwd, A);
    writeFile(cwd, B);

    const files = [
      { name: A, tests: 1 },
      { name: B, tests: 2 },
    ];

    writeFloor(cwd, { [A]: 1, [B]: 2 });

    const passing = await runTest(makeTestContext(cwd, files));

    expect(passing.status).toBe("pass");
    expect(passing.findings).toEqual([]);
    expect(passing.summary.corpusFloor).toMatchObject({
      mode: "candidate",
      files: 2,
      discovered: 2,
      unregistered: 0,
    });

    writeFloor(cwd, { [A]: 1 });

    const omitted = await runTest(makeTestContext(cwd, files));

    expect(omitted.status).toBe("fail");
    expect(omitted.findings).toEqual([
      expect.objectContaining({
        code: "unregistered-test-file",
        file: B,
      }),
    ]);
    expect(omitted.summary.corpusFloor.unregistered).toBe(1);
  });

  it("tolerates extra files in trusted mode while rejecting missing and below-floor files", async () => {
    const cwd = makeTempDir();

    writeFile(cwd, A);
    writeFile(cwd, B);
    writeFloor(cwd, { [A]: 1 });

    const trusted = await runTest(
      makeTestContext(
        cwd,
        [
          { name: A, tests: 1 },
          { name: B, tests: 2 },
        ],
        { corpusFloorMode: "trusted" }
      )
    );

    expect(trusted.status).toBe("pass");
    expect(trusted.findings).toEqual([]);
    expect(trusted.summary.corpusFloor).toMatchObject({
      mode: "trusted",
      files: 1,
      discovered: 2,
      unregistered: 0,
    });

    fs.rmSync(path.join(cwd, B));
    writeFloor(cwd, { [A]: 2, [B]: 1 });

    const failing = await runTest(
      makeTestContext(cwd, [{ name: A, tests: 1 }], {
        corpusFloorMode: "trusted",
      })
    );

    expect(failing.status).toBe("fail");
    expect(failing.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "missing-test-file", file: B }),
        expect.objectContaining({
          code: "test-file-budget",
          file: A,
          expected: 2,
          actual: 1,
        }),
      ])
    );
  });
});

describe("manifest refresh helper", () => {
  it("preserves existing floors and adds newly discovered files with actual counts", () => {
    const cwd = makeTempDir();

    writeFloor(cwd, { [A]: 2, [B]: 1 });

    const result = refreshCorpusFloorManifest({
      cwd,
      discovered: [A, B, C],
      counts: { [A]: 3, [B]: 1, [C]: 4 },
    });

    expect(result).toEqual({
      schemaVersion: 1,
      files: { [A]: 2, [B]: 1, [C]: 4 },
      added: [C],
      preserved: [A, B],
    });
  });

  it("refuses to remove registered files or lower recorded floors", () => {
    const cwd = makeTempDir();

    writeFloor(cwd, { [A]: 2, [B]: 1 });

    expect(() =>
      refreshCorpusFloorManifest({
        cwd,
        discovered: [A],
        counts: { [A]: 2 },
      })
    ).toThrow(/refusing to remove registered test files/u);

    expect(() =>
      refreshCorpusFloorManifest({
        cwd,
        discovered: [A, B],
        counts: { [A]: 1, [B]: 1 },
      })
    ).toThrow(/refusing to lower recorded test floors/u);
  });

  it("rejects stale reports and missing executed counts", () => {
    const cwd = makeTempDir();

    writeFloor(cwd, { [A]: 1 });

    expect(() =>
      refreshCorpusFloorManifest({
        cwd,
        discovered: [A],
        counts: { [A]: 1, [B]: 2 },
      })
    ).toThrow(/not discovered/u);

    expect(() =>
      refreshCorpusFloorManifest({
        cwd,
        discovered: [A],
        counts: { [A]: 0 },
      })
    ).toThrow(/missing or invalid executed test count/u);
  });

  it("parses executed counts from a vitest JSON report", () => {
    const cwd = makeTempDir();
    const counts = parseVitestFileCounts(
      {
        testResults: [
          {
            name: path.join(cwd, A),
            assertionResults: [
              { status: "passed" },
              { status: "failed" },
              { status: "pending" },
              { status: "skipped" },
              { status: "todo" },
              { status: "disabled" },
            ],
          },
          {
            name: B,
            assertionResults: [{ status: "passed" }],
          },
        ],
      },
      cwd
    );

    expect(counts).toEqual({ [A]: 2, [B]: 1 });
  });

  it("rejects unknown assertion statuses", () => {
    const cwd = makeTempDir();

    expect(() =>
      parseVitestFileCounts(
        {
          testResults: [
            {
              name: A,
              assertionResults: [{ status: "mystery" }],
            },
          ],
        },
        cwd
      )
    ).toThrow(/unknown assertion status/u);
  });
});
