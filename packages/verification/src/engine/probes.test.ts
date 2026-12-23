import { createSandbox } from "@cj/engine";
import {
  PROBE_IDS,
  PROBE_SET_HASH,
  runProbes,
} from "@cj/engine/verify/index.js";
import { describeProbeValue } from "@cj/engine/verify/probes/types.js";
import { describe, expect, it } from "vitest";

import { withSandbox } from "./sandbox-fixture.js";

const RUNTIMES = ["quickjs", "vm"] as const;

for (const runtime of RUNTIMES) {
  describe(`adversarial probes (${runtime})`, () => {
    it("passes the full probe set", async () => {
      await withSandbox({ runtime }, (sandbox) => {
        const report = runProbes(sandbox);

        const failures = report.results.filter(
          (entry) => entry.status !== "pass"
        );

        expect(failures, JSON.stringify(failures, null, 2)).toEqual([]);
        expect(report.total).toBe(PROBE_IDS.length);
        expect(report.probeSetHash).toBe(PROBE_SET_HASH);
        expect(report.status).toBe("pass");
      });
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
      const filter = (probe: { category: string }) =>
        probe.category !== "isolation";
      const a = runProbes(quickjs, { filter });
      const b = runProbes(vm, { filter });

      const mismatches = a.results.flatMap((entry, index) => {
        const other = b.results[index];

        if (!other) {
          return [];
        }

        if (entry.status === other.status && entry.actual === other.actual) {
          return [];
        }

        return [{ id: entry.id, quickjs: entry.actual, vm: other.actual }];
      });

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
        const other = byId[entry.id];

        if (!other) {
          throw new Error(`missing vm result for ${entry.id}`);
        }

        if (entry.id === "isolation.function-codegen") {
          expect(entry.actual).toBe("42");
          expect(other.actual).toBe('"blocked:EvalError"');
        } else {
          expect(other.status).toBe(entry.status);
        }
      }
    } finally {
      await quickjs.dispose();
      await vm.dispose();
    }
  }, 30_000);
});

describe("probe value evidence", () => {
  it("preserves typed-array negative zero and DataView bytes", () => {
    expect(describeProbeValue(new Float32Array([-0, 0]))).toBe(
      "Float32Array([-0, 0])"
    );

    const left = new DataView(new ArrayBuffer(2));
    left.setUint8(0, 1);
    left.setUint8(1, 2);
    const right = new DataView(new ArrayBuffer(2));
    right.setUint8(0, 1);
    right.setUint8(1, 3);

    // SAFETY: describeProbeValue accepts decoded values, and its ArrayBufferView
    // branch also formats host DataView instances through this test-only input.
    const leftValue = left as never;
    // SAFETY: same host DataView test input as leftValue.
    const rightValue = right as never;

    expect(describeProbeValue(leftValue)).toBe("DataView([1, 2])");
    expect(describeProbeValue(leftValue)).not.toBe(
      describeProbeValue(rightValue)
    );
  });
});
