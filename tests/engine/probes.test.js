import { describe, expect, it } from "vitest";

import {
  PROBE_IDS,
  PROBE_SET_HASH,
  createSandbox,
  runProbes,
} from "../../src/engine/index.js";

const RUNTIMES = ["quickjs", "vm"];

for (const runtime of RUNTIMES) {
  describe(`adversarial probes (${runtime})`, () => {
    it("passes the full probe set", async () => {
      const sandbox = await createSandbox({ runtime });

      try {
        const report = runProbes(sandbox);

        const failures = report.results.filter(
          (entry) => entry.status !== "pass"
        );

        expect(failures, JSON.stringify(failures, null, 2)).toEqual([]);
        expect(report.total).toBe(PROBE_IDS.length);
        expect(report.probeSetHash).toBe(PROBE_SET_HASH);
        expect(report.status).toBe("pass");
      } finally {
        await sandbox.dispose();
      }
    }, 30_000);

    it("produces an identical digest on an identical sandbox", async () => {
      const first = await createSandbox({ runtime });
      const second = await createSandbox({ runtime });

      try {
        const a = runProbes(first);
        const b = runProbes(second);
        expect(b.digest).toBe(a.digest);
        expect(b.environmentHash).toBe(a.environmentHash);
        expect(b.configHash).toBe(a.configHash);
      } finally {
        await first.dispose();
        await second.dispose();
      }
    }, 30_000);
  });
}

describe("cross-runtime differential", () => {
  it("agrees on every runtime-independent category", async () => {
    const quickjs = await createSandbox({ runtime: "quickjs" });
    const vm = await createSandbox({ runtime: "vm" });

    try {
      const filter = (probe) => probe.category !== "isolation";
      const a = runProbes(quickjs, { filter });
      const b = runProbes(vm, { filter });

      const mismatches = a.results
        .map((entry, index) => ({ entry, other: b.results[index] }))
        .filter(
          ({ entry, other }) =>
            entry.status !== other.status || entry.actual !== other.actual
        )
        .map(({ entry, other }) => ({
          id: entry.id,
          quickjs: entry.actual,
          vm: other.actual,
        }));

      expect(mismatches, JSON.stringify(mismatches, null, 2)).toEqual([]);
      expect(b.digest).toBe(a.digest);
    } finally {
      await quickjs.dispose();
      await vm.dispose();
    }
  }, 30_000);

  it("intentionally diverges only on documented isolation capabilities", async () => {
    const quickjs = await createSandbox({ runtime: "quickjs" });
    const vm = await createSandbox({ runtime: "vm" });

    try {
      const a = runProbes(quickjs, {
        filter: (probe) => probe.category === "isolation",
      });

      const b = runProbes(vm, {
        filter: (probe) => probe.category === "isolation",
      });

      const byId = Object.fromEntries(
        b.results.map((entry) => [entry.id, entry])
      );

      for (const entry of a.results) {
        if (entry.id === "isolation.function-codegen") {
          expect(entry.actual).toBe("42");
          expect(byId[entry.id].actual).toBe('"blocked:EvalError"');
        } else {
          expect(byId[entry.id].status).toBe(entry.status);
        }
      }
    } finally {
      await quickjs.dispose();
      await vm.dispose();
    }
  }, 30_000);
});
