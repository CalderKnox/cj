import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  cleanBundle,
  rebuildBundle,
  restoreProgram,
  verifyEquivalence,
} from "@cj/restore";
import { lintCleanOutput } from "@cj/restore/output-lint.js";
import { describe, expect, it } from "vitest";
import type { TestFunction } from "vitest";

const require = createRequire(import.meta.url);

const OXLINT_BIN = join(
  dirname(require.resolve("oxlint/package.json")),
  require("oxlint/package.json").bin.oxlint
);

const REPLAYS = 2;

type CleanResult = Awaited<ReturnType<typeof cleanBundle>>;
type RestoreResult = Awaited<ReturnType<typeof restoreProgram>>;
type AuditView = CleanResult["audit"] | RestoreResult["audit"];

const isObject: <T>(value: T) => value is T & object = (value) =>
  typeof value === "object" && value !== null;

function replayOf<T>(value: T) {
  if (!isObject(value)) {
    return null;
  }

  const fingerprints = Reflect.get(value, "fingerprints");
  const stable = Reflect.get(value, "stable");

  if (!Array.isArray(fingerprints) || typeof stable !== "boolean") {
    return null;
  }

  return { fingerprints: fingerprints.map(String), stable };
}

/** 读取等价状态（skipped 形态也可能只有 status/reason）。 */
function equivalenceSummaryOf(audit: AuditView) {
  const value = Reflect.get(audit, "equivalence");

  if (!isObject(value)) {
    throw new Error("missing equivalence evidence");
  }

  const status = Reflect.get(value, "status");
  const reason = Reflect.get(value, "reason");

  if (typeof status !== "string") {
    throw new Error("malformed equivalence evidence");
  }

  return typeof reason === "string" ? { status, reason } : { status };
}

/** 读取 verified 分支的完整等价证据；缺失即测试前提失败。 */
function equivalenceEvidenceOf(audit: AuditView) {
  const value = Reflect.get(audit, "equivalence");

  if (!isObject(value)) {
    throw new Error("missing equivalence evidence");
  }

  const status = Reflect.get(value, "status");
  const evidenceHash = Reflect.get(value, "evidenceHash");
  const original = replayOf(Reflect.get(value, "original"));
  const restored = replayOf(Reflect.get(value, "restored"));
  const observable = Reflect.get(value, "observable");

  if (
    typeof status !== "string" ||
    typeof evidenceHash !== "string" ||
    !original ||
    !restored ||
    !isObject(observable)
  ) {
    throw new Error("malformed equivalence evidence");
  }

  const state = Reflect.get(observable, "state");
  const logs = Reflect.get(observable, "logs");

  if (typeof state !== "string" || typeof logs !== "string") {
    throw new Error("malformed observable evidence");
  }

  return {
    status,
    evidenceHash,
    original,
    restored,
    observable: { state, logs },
  };
}

/** 读取 runtime 元数据。 */
function runtimeOf(audit: AuditView) {
  const value = Reflect.get(audit, "runtime");

  if (!isObject(value)) {
    throw new Error("missing runtime evidence");
  }

  const runtime = Reflect.get(value, "runtime");
  const configHash = Reflect.get(value, "configHash");
  const environmentHash = Reflect.get(value, "environmentHash");

  if (
    typeof runtime !== "string" ||
    typeof configHash !== "string" ||
    typeof environmentHash !== "string"
  ) {
    throw new Error("malformed runtime evidence");
  }

  return { runtime, configHash, environmentHash };
}

/** 读取 output lint 证据。 */
function lintOf(audit: AuditView) {
  const clean = Reflect.get(audit, "clean");
  const lint = isObject(clean) ? Reflect.get(clean, "lint") : null;
  const status = isObject(lint) ? Reflect.get(lint, "status") : null;

  if (typeof status !== "string") {
    throw new Error("missing lint evidence");
  }

  return { status };
}

/** 读取 sandbox pre-pass 证据。 */
function prepareOf(audit: AuditView) {
  const prepare = Reflect.get(audit, "prepare");

  if (!isObject(prepare)) {
    throw new Error("missing prepare evidence");
  }

  const status = Reflect.get(prepare, "status");
  const equivalence = Reflect.get(prepare, "equivalence");
  const equivalenceStatus = isObject(equivalence)
    ? Reflect.get(equivalence, "status")
    : null;

  if (typeof status !== "string" || typeof equivalenceStatus !== "string") {
    throw new Error("malformed prepare evidence");
  }

  return { status, equivalence: { status: equivalenceStatus } };
}

/** 读取 fail-closed reversal 的拒绝证据。 */
function rejectionOf(audit: AuditView) {
  const rejection = Reflect.get(audit, "rejection");

  if (!isObject(rejection)) {
    throw new Error("missing rejection evidence");
  }

  const code = Reflect.get(rejection, "code");
  const check = Reflect.get(rejection, "check");
  const message = Reflect.get(rejection, "message");

  if (
    typeof code !== "string" ||
    typeof check !== "string" ||
    typeof message !== "string"
  ) {
    throw new Error("malformed rejection evidence");
  }

  const stage = Reflect.get(rejection, "stage");

  return typeof stage === "string"
    ? { code, check, message, stage }
    : { code, check, message };
}

interface Scenario {
  id: string;
  title: string;
  requirements: string[];
  lanes: string[];
  tests: string[];
}

/**
 * §5 BDD 场景到 §4 需求与 §6 V&V lane 的机读映射（R8）。
 *
 * `tests` 由 `scenarioIt()` 在注册时填充；若某个场景的测试被删除，
 * `tests` 会为空，traceability 测试随之失败。这样验收套件不会因为
 * 空循环而“假通过”。
 */
export const scenarios: Scenario[] = [
  {
    id: "S1",
    title: "dead-code cleanup is verified and equivalent",
    requirements: ["R3", "R7"],
    lanes: ["validate/restore"],
    tests: [],
  },
  {
    id: "S2",
    title: "getter / Proxy reads are preserved",
    requirements: ["R2", "R3"],
    lanes: ["validate/rebuild", "validate/restore"],
    tests: [],
  },
  {
    id: "S3",
    title: "random and clock reads are preserved and reproducible",
    requirements: ["R1", "R3"],
    lanes: ["validate/restore"],
    tests: [],
  },
  {
    id: "S4",
    title: "state modifications are preserved",
    requirements: ["R2", "R3"],
    lanes: ["validate/restore"],
    tests: [],
  },
  {
    id: "S5",
    title: "forced verification failures revert",
    requirements: ["R3", "R4"],
    lanes: ["validate/restore"],
    tests: [],
  },
  {
    id: "S6",
    title: "module sources and vm runtime are never claimed equivalent",
    requirements: ["R5"],
    lanes: ["validate/restore"],
    tests: [],
  },
  {
    id: "S7",
    title: "output lint gate",
    requirements: ["R6"],
    lanes: ["check/output-lint"],
    tests: [],
  },
  {
    id: "S8",
    title: "determinism and idempotence",
    requirements: ["R3", "R7"],
    lanes: ["validate/restore"],
    tests: [],
  },
  {
    id: "S9",
    title: "sandbox pre-pass is behaviorally verified or reverted",
    requirements: ["R9"],
    lanes: ["validate/clean", "validate/restore"],
    tests: [],
  },
];

const scenarioById = new Map(
  scenarios.map((scenario) => [scenario.id, scenario])
);

const registered: string[] = [];

function scenarioIt(
  id: string,
  title: string,
  fn: TestFunction,
  timeout?: number
) {
  const scenario = scenarioById.get(id);

  if (!scenario) {
    throw new Error(`unknown acceptance scenario: ${id}`);
  }

  const fullTitle = `[${id} ${scenario.requirements.join(",")}] ${title}`;
  scenario.tests.push(fullTitle);
  registered.push(id);

  return it(fullTitle, fn, timeout);
}

const DEAD_CODE_BUNDLE = `(function () {
  var unused = 1;
  0;
  if (false) {
    globalThis.__cj_acceptance_dead = 1;
  }
  return 7;
})();`;

const LINT_CLEAN_FIXTURE = `(function () {
  var dead = 1;
  if (false) {
    return 2;
  }
  return 7;
})();`;

const RANDOM_CLOCK_BUNDLE = `(function () {
  var unused = 1;
  return [Math.random(), Date.now(), performance.now()].join(",");
})();`;

const OBSERVED_READS: readonly (readonly [string, string])[] = [
  [
    "a getter",
    `(function () {
      var unused;
      var obj = { get x() { return 41; } };
      return obj.x + 1;
    })();`,
  ],
  [
    "a Proxy get trap",
    `(function () {
      var unused;
      var proxy = new Proxy({}, { get: function () { return 2; } });
      return proxy.anything * 3;
    })();`,
  ],
];

const WRITE_ORDER_BUNDLE = `(function () {
  var unused;
  var s = 0;
  var o = { a: 1 };
  s++;
  o.a = 2;
  delete o.b;
  var log = [];
  Promise.resolve().then(function () { log.push("microtask"); });
  log.push("sync");
  return [s, o.a, "b" in o, log.join(",")].join("|");
})();`;

async function withTempFile(
  source: string,
  body: (file: string) => void | Promise<void>
) {
  const directory = await mkdtemp(join(tmpdir(), "cj-acceptance-lint-"));
  const file = join(directory, "output.js");

  try {
    await writeFile(file, source, "utf-8");

    return await body(file);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

interface OxlintReport {
  diagnostics: unknown[];
}

function runOxlint(file: string) {
  const result = spawnSync(
    process.execPath,
    [OXLINT_BIN, "-D", "correctness", "--deny-warnings", "-f", "json", file],
    { cwd: dirname(file), encoding: "utf-8" }
  );

  if (result.error) {
    throw result.error;
  }

  // SAFETY: oxlint -f json emits a JSON report with a diagnostics array.
  return {
    exitCode: result.status,
    report: JSON.parse(result.stdout) as OxlintReport,
  };
}

describe("bundle cleaner acceptance: S1 dead-code cleanup", () => {
  scenarioIt(
    "S1",
    "Given a bundle with dead local code, When cleanBundle runs, Then it is verified, equivalent and changed",
    async () => {
      const result = await cleanBundle(DEAD_CODE_BUNDLE, { replays: REPLAYS });
      const { original, restored } = equivalenceEvidenceOf(result.audit);

      expect(result.audit.status).toBe("verified");
      expect(result.audit.mode).toBe("clean");
      expect(equivalenceSummaryOf(result.audit).status).toBe("equivalent");
      expect(original.fingerprints[0]).toBe(restored.fingerprints[0]);
      expect(original.stable).toBe(true);
      expect(restored.stable).toBe(true);
      expect(runtimeOf(result.audit).runtime).toBe("quickjs");
      expect(result.audit.guarantees).toContain("behavioral-equivalence");
      expect(result.changed).toBe(true);
      expect(result.code).not.toBe(DEAD_CODE_BUNDLE);
      expect(result.code).not.toContain("unused");
      // Output stays parseable.
      expect(() => new Function(result.code)).not.toThrow();
      // The host never executed the input; only the closed runtime did.
      expect(Reflect.get(globalThis, "__cj_acceptance_dead")).toBeUndefined();
    },
    30_000
  );
});

describe("bundle cleaner acceptance: S2 getter / Proxy preservation", () => {
  for (const [label, program] of OBSERVED_READS) {
    scenarioIt(
      "S2",
      `Given a program that reads ${label}, When clean runs, Then the result is verified-equivalent or reverted, never a verified behavior change`,
      async () => {
        const result = await cleanBundle(program, { replays: REPLAYS });
        const { status } = result.audit;

        expect(["verified", "reverted"]).toContain(status);
        expect(
          status === "verified" &&
            equivalenceSummaryOf(result.audit).status !== "equivalent"
        ).toBe(false);

        if (status === "verified") {
          const { original, restored } = equivalenceEvidenceOf(result.audit);

          expect(equivalenceSummaryOf(result.audit).status).toBe("equivalent");
          expect(original.fingerprints[0]).toBe(restored.fingerprints[0]);
        } else {
          expect(result.code).toBe(program);
          expect(result.changed).toBe(false);
        }
      },
      30_000
    );
  }

  scenarioIt(
    "S2",
    "Given differing getter and Proxy reads, When the closed runtime compares them, Then it reports a behavioral difference",
    async () => {
      const pairs: readonly (readonly [string, string])[] = [
        ["({ get x() { return 1; } }).x", "({ get x() { return 2; } }).x"],
        [
          "new Proxy({}, { get: function () { return 1; } }).x",
          "new Proxy({}, { get: function () { return 2; } }).x",
        ],
      ];

      for (const [left, right] of pairs) {
        const report = await verifyEquivalence(left, right, {
          replays: REPLAYS,
        });

        expect(report.status).toBe("different");
        expect(report.original.stable).toBe(true);
        expect(report.restored.stable).toBe(true);
      }
    },
    30_000
  );
});

describe("bundle cleaner acceptance: S3 random / clock preservation", () => {
  scenarioIt(
    "S3",
    "Given Math.random, Date.now and performance.now calls, When clean runs twice with one seed and once with another, Then fingerprints are stable and seed-sensitive",
    async () => {
      const first = await cleanBundle(RANDOM_CLOCK_BUNDLE, {
        replays: REPLAYS,
        seed: 12_345,
      });

      const second = await cleanBundle(RANDOM_CLOCK_BUNDLE, {
        replays: REPLAYS,
        seed: 12_345,
      });

      const other = await cleanBundle(RANDOM_CLOCK_BUNDLE, {
        replays: REPLAYS,
        seed: 54_321,
      });

      for (const result of [first, second, other]) {
        expect(result.audit.status).toBe("verified");
        expect(equivalenceSummaryOf(result.audit).status).toBe("equivalent");
        // Random / clock calls are preserved, never folded away.
        expect(result.code).toContain("Math.random");
        expect(result.code).toContain("Date.now");
        expect(result.code).toContain("performance.now");
      }

      expect(second.audit.outputHash).toBe(first.audit.outputHash);
      expect(equivalenceEvidenceOf(second.audit).evidenceHash).toBe(
        equivalenceEvidenceOf(first.audit).evidenceHash
      );
      expect(equivalenceEvidenceOf(second.audit).original.fingerprints[0]).toBe(
        equivalenceEvidenceOf(first.audit).original.fingerprints[0]
      );

      // Math.random is seed-driven, so a different seed must change at least
      // one fingerprint that depends on it.
      expect(
        equivalenceEvidenceOf(other.audit).original.fingerprints[0]
      ).not.toBe(equivalenceEvidenceOf(first.audit).original.fingerprints[0]);
    },
    30_000
  );

  scenarioIt(
    "S3",
    "Given differing Math.random and Date.now reads, When the closed runtime compares them, Then it reports a behavioral difference",
    async () => {
      for (const [left, right] of [
        ["Math.random()", "Math.random() + 1"],
        ["Date.now()", "Date.now() + 1"],
      ] as const) {
        const report = await verifyEquivalence(left, right, {
          replays: REPLAYS,
        });

        expect(report.status).toBe("different");
      }
    },
    30_000
  );
});

describe("bundle cleaner acceptance: S4 state modification preservation", () => {
  const MUTATING_PROGRAM = `(function () {
    var unused = 1;
    globalThis.__cj_acceptance_state = (globalThis.__cj_acceptance_state || 0) + 1;
    localStorage.setItem("cj-acceptance", "value");
    console.log("cj-acceptance-log");
    return globalThis.__cj_acceptance_state;
  })();`;

  scenarioIt(
    "S4",
    "Given a program with global, storage and console effects, When clean runs, Then the post-execution state is observed and the result is verified-equivalent",
    async () => {
      const result = await cleanBundle(MUTATING_PROGRAM, { replays: REPLAYS });
      const { observable } = equivalenceEvidenceOf(result.audit);

      expect(result.audit.status).toBe("verified");
      expect(equivalenceSummaryOf(result.audit).status).toBe("equivalent");
      expect(result.changed).toBe(true);
      expect(observable.state).toMatch(/added-globals/);
      expect(observable.state).toMatch(/storage/);
      expect(observable.logs).toMatch(/preview/);
      expect(equivalenceEvidenceOf(result.audit).original.fingerprints[0]).toBe(
        equivalenceEvidenceOf(result.audit).restored.fingerprints[0]
      );
      // Restore itself never mutates the host environment.
      expect(Reflect.get(globalThis, "__cj_acceptance_state")).toBeUndefined();
    },
    30_000
  );

  scenarioIt(
    "S4",
    "Given increment, property assignment, delete and microtask ordering, When clean runs, Then no write/async effect is reordered or dropped",
    async () => {
      const result = await cleanBundle(WRITE_ORDER_BUNDLE, {
        replays: REPLAYS,
      });

      expect(result.audit.status).toBe("verified");
      expect(equivalenceSummaryOf(result.audit).status).toBe("equivalent");
      expect(equivalenceEvidenceOf(result.audit).original.fingerprints[0]).toBe(
        equivalenceEvidenceOf(result.audit).restored.fingerprints[0]
      );
    },
    30_000
  );

  scenarioIt(
    "S4",
    "Given divergent global and storage mutations, When the closed runtime compares them, Then the post-execution state difference is detected",
    async () => {
      const globalState = await verifyEquivalence(
        "globalThis.__cj_acceptance_probe = 1; void 0",
        "globalThis.__cj_acceptance_probe = 2; void 0",
        { replays: REPLAYS }
      );

      const storageState = await verifyEquivalence(
        'localStorage.setItem("k", "A"); void 0',
        'localStorage.setItem("k", "B"); void 0',
        { replays: REPLAYS }
      );

      expect(globalState.status).toBe("different");
      expect(storageState.status).toBe("different");
    },
    30_000
  );
});

describe("bundle cleaner acceptance: S5 fail-closed revert", () => {
  for (const verdict of ["different", "unstable"] as const) {
    scenarioIt(
      "S5",
      `Given a forced equivalence verdict "${verdict}", When cleanBundle runs, Then status is "reverted", code equals the input and guarantees are empty`,
      async () => {
        const result = await cleanBundle(DEAD_CODE_BUNDLE, {
          replays: REPLAYS,
          __forceEquivalence: verdict,
        });

        expect(result.audit.status).toBe("reverted");
        expect(result.code).toBe(DEAD_CODE_BUNDLE);
        expect(result.changed).toBe(false);
        expect(result.audit.inputHash).toBe(result.audit.outputHash);
        expect(equivalenceSummaryOf(result.audit).status).toBe(verdict);
        expect(rejectionOf(result.audit)).toMatchObject({
          code: "behavior-mismatch",
          check: "equivalence",
        });
        expect(rejectionOf(result.audit).message).toMatch(new RegExp(verdict));
        expect(result.audit.guarantees).toEqual([]);
      },
      30_000
    );
  }
});

describe("bundle cleaner acceptance: S6 module / vm", () => {
  scenarioIt(
    "S6",
    "Given a changing ES module, When clean runs, Then it is reverted with module-source-not-executable, never verified",
    async () => {
      const source = "export const value = 0x10;\n";
      const result = await cleanBundle(source, { replays: REPLAYS });

      expect(result.audit.status).toBe("reverted");
      expect(result.code).toBe(source);
      expect(result.changed).toBe(false);
      expect(equivalenceSummaryOf(result.audit)).toMatchObject({
        status: "skipped",
        reason: "module-source-not-executable",
      });
      expect(result.audit.guarantees).toEqual([]);
    },
    30_000
  );

  scenarioIt(
    "S6",
    "Given an unchanged ES module, When clean runs, Then it is verified via no-change-identity only",
    async () => {
      const source = rebuildBundle("export const value = 16;\n").code;
      const result = await cleanBundle(source, { replays: REPLAYS });

      expect(result.audit.status).toBe("verified");
      expect(result.changed).toBe(false);
      expect(equivalenceSummaryOf(result.audit)).toMatchObject({
        status: "skipped",
        reason: "no-candidate-changes",
      });
      expect(result.audit.guarantees).toContain("no-change-identity");
      expect(result.audit.guarantees).not.toContain("behavioral-equivalence");
    },
    30_000
  );

  scenarioIt(
    "S6",
    'Given the "vm" runtime, When clean runs, Then it is rejected outright, never verified',
    async () => {
      await expect(
        cleanBundle(DEAD_CODE_BUNDLE, { runtime: "vm", replays: 1 })
      ).rejects.toThrow(/quickjs/);
    },
    30_000
  );
});

describe("bundle cleaner acceptance: S7 output lint gate", () => {
  scenarioIt(
    "S7",
    "Given a verified clean output, When written to a temp file and linted with -D correctness --deny-warnings -f json, Then there are zero diagnostics and lint passed",
    async () => {
      const result = await cleanBundle(LINT_CLEAN_FIXTURE, {
        replays: REPLAYS,
      });

      expect(result.audit.status).toBe("verified");
      expect(lintOf(result.audit).status).toBe("pass");
      expect(result.changed).toBe(true);

      await withTempFile(result.code, (file) => {
        const { exitCode, report } = runOxlint(file);

        expect(exitCode).toBe(0);
        expect(report.diagnostics).toEqual([]);
      });
    },
    30_000
  );

  scenarioIt(
    "S7",
    "Given a known-defective file, When linted under the same gate, Then diagnostics are reported",
    async () => {
      const defective = `(function () {
        var unused = 1;
        return 7;
      })();\n`;

      await withTempFile(defective, (file) => {
        const { exitCode, report } = runOxlint(file);

        expect(exitCode).not.toBe(0);
        expect(report.diagnostics.length).toBeGreaterThan(0);
      });
    },
    30_000
  );

  scenarioIt(
    "S7",
    "Given only style/restriction residue (var and no-unused-vars), When the shared differential lane runs, Then it passes and the bytes are unchanged",
    async () => {
      const source = "(function () { var unused = 1; return 7; })();\n";
      const hash = (value: string) =>
        createHash("sha256").update(value).digest("hex");
      const before = hash(source);

      const lint = lintCleanOutput(source, source);

      expect(lint.status).toBe("pass");
      expect(lint.introduced).toEqual([]);
      expect(hash(source)).toBe(before);
    },
    30_000
  );
});

describe("bundle cleaner acceptance: S8 determinism", () => {
  scenarioIt(
    "S8",
    "Given deterministic input, When restoreProgram is called twice, Then output, status and evidence hashes are identical",
    async () => {
      const first = await restoreProgram(DEAD_CODE_BUNDLE, {
        replays: REPLAYS,
      });

      const second = await restoreProgram(DEAD_CODE_BUNDLE, {
        replays: REPLAYS,
      });

      expect(second.code).toBe(first.code);
      expect(second.changed).toBe(first.changed);
      expect(second.audit.status).toBe(first.audit.status);
      expect(equivalenceSummaryOf(second.audit).status).toBe(
        equivalenceSummaryOf(first.audit).status
      );
      expect(second.audit.inputHash).toBe(first.audit.inputHash);
      expect(second.audit.outputHash).toBe(first.audit.outputHash);
      expect(runtimeOf(second.audit).configHash).toBe(
        runtimeOf(first.audit).configHash
      );
      expect(runtimeOf(second.audit).environmentHash).toBe(
        runtimeOf(first.audit).environmentHash
      );
      expect(equivalenceEvidenceOf(second.audit).evidenceHash).toBe(
        equivalenceEvidenceOf(first.audit).evidenceHash
      );
    },
    30_000
  );

  scenarioIt(
    "S8",
    "Given clean is deterministic, When run twice and then on its own output, Then hashes match and clean(clean(x)) is idempotent",
    async () => {
      const first = await cleanBundle(DEAD_CODE_BUNDLE, {
        replays: REPLAYS,
        seed: 3,
      });

      const second = await cleanBundle(DEAD_CODE_BUNDLE, {
        replays: REPLAYS,
        seed: 3,
      });

      const third = await cleanBundle(first.code, {
        replays: REPLAYS,
        seed: 3,
      });

      expect(first.audit.status).toBe("verified");
      expect(second.audit.outputHash).toBe(first.audit.outputHash);
      expect(equivalenceEvidenceOf(second.audit).evidenceHash).toBe(
        equivalenceEvidenceOf(first.audit).evidenceHash
      );

      expect(third.code).toBe(first.code);
      expect(third.audit.outputHash).toBe(first.audit.outputHash);
      expect(third.changed).toBe(false);
      expect(third.audit.guarantees).toContain("no-change-identity");
    },
    30_000
  );
});

describe("bundle cleaner acceptance: R8 ATDD traceability", () => {
  it("maps every BDD scenario S1-S9 to R requirements, V&V lanes and executed tests", () => {
    expect(scenarios.map((scenario) => scenario.id)).toEqual([
      "S1",
      "S2",
      "S3",
      "S4",
      "S5",
      "S6",
      "S7",
      "S8",
      "S9",
    ]);

    const seen = new Set();

    for (const scenario of scenarios) {
      expect(seen.has(scenario.id), `duplicate scenario ${scenario.id}`).toBe(
        false
      );

      seen.add(scenario.id);

      expect(
        scenario.requirements.length,
        `${scenario.id} must map to at least one R requirement`
      ).toBeGreaterThan(0);

      for (const requirement of scenario.requirements) {
        expect(
          requirement,
          `${scenario.id} has an invalid requirement id`
        ).toMatch(/^R[1-9]$/);
      }

      expect(
        scenario.lanes.length,
        `${scenario.id} must map to at least one V&V lane`
      ).toBeGreaterThan(0);

      expect(
        scenario.tests.length,
        `${scenario.id} has no executed test (deleting its scenario test must fail acceptance)`
      ).toBeGreaterThan(0);
    }

    // Every scenario must have registered at least one test.
    expect(new Set(registered)).toEqual(seen);
  });
});

describe("bundle cleaner acceptance: S9 sandbox pre-pass", () => {
  const XOR_DECODER = `(function () {
    function dec(s, k) {
      var r = "";
      for (var i = 0; i < s.length; i++) {
        r += String.fromCharCode(s.charCodeAt(i) ^ k);
      }
      return r;
    }
    return dec("\\x10\\x1d\\x14\\x14\\x17", 0x78);
  })();`;

  const CROSS_CALL_STATE = `function dec(x) {
    dec.count = (dec.count || 0) + 1;
    return x + dec.count;
  }
  var a = dec(10);
  var b = dec(10);
  console.log(a, b);`;

  scenarioIt(
    "S9",
    "Given a decoder that needs sandbox execution, When clean --sandbox runs, Then the pre-pass is verified against the original and the final output is equivalent",
    async () => {
      const result = await cleanBundle(XOR_DECODER, {
        sandbox: true,
        sandboxOptions: { timeoutMs: 500 },
        replays: REPLAYS,
      });

      expect(result.audit.status).toBe("verified");
      expect(prepareOf(result.audit).status).toBe("verified");
      expect(prepareOf(result.audit).equivalence.status).toBe("equivalent");
      expect(equivalenceSummaryOf(result.audit).status).toBe("equivalent");
      expect(lintOf(result.audit).status).toBe("pass");
      expect(result.code).toContain('"hello"');
    },
    60_000
  );

  scenarioIt(
    "S9",
    "Given decoder state shared across call sites, When replay cannot reproduce it, Then clean returns the original input",
    async () => {
      const result = await cleanBundle(CROSS_CALL_STATE, {
        sandbox: true,
        sandboxOptions: { timeoutMs: 500 },
        replays: REPLAYS,
      });

      expect(result.audit.status).toBe("reverted");
      expect(result.code).toBe(CROSS_CALL_STATE);
      expect(result.changed).toBe(false);
      expect(rejectionOf(result.audit)).toMatchObject({
        code: "behavior-mismatch",
        check: "prepare-equivalence",
        stage: "prepare",
      });
    },
    60_000
  );
});

describe("bundle cleaner acceptance: S9 real samples", () => {
  for (const name of ["jsconfuser", "sojson.v7", "obfuscator-io"]) {
    scenarioIt(
      "S9",
      `Given sample/${name}.js, When clean --sandbox runs, Then the pre-pass and final output are verified equivalent with clean lint`,
      async () => {
        const source = readFileSync(
          new URL(`../../../../sample/${name}.js`, import.meta.url),
          "utf-8"
        );
        const result = await cleanBundle(source, {
          sandbox: true,
          sandboxOptions: { timeoutMs: 3000 },
          replays: REPLAYS,
        });

        expect(result.audit.status).toBe("verified");
        expect(prepareOf(result.audit).status).toBe("verified");
        expect(prepareOf(result.audit).equivalence.status).toBe("equivalent");
        expect(equivalenceSummaryOf(result.audit).status).toBe("equivalent");
        expect(lintOf(result.audit).status).toBe("pass");
        expect(result.code.length).toBeLessThan(source.length);
      },
      120_000
    );
  }
});
