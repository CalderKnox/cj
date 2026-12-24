import type { ClosedRuntime, ClosedRuntimeOptions } from "@cj/engine/closed.js";
import type { EngineEvaluation } from "@cj/engine/runtime/contracts.js";
import type { DecodedValue } from "@cj/engine/runtime/serialize.js";
import {
  createClosedRuntime,
  fingerprintResult,
  replayProgram,
  restoreProgram,
  verifyEquivalence,
} from "@cj/restore";
import type { RestoreOptions } from "@cj/restore/restore.js";
import { describe, expect, it } from "vitest";

const CLOCK_SNAPSHOT = "[Date.now(), performance.now()]";

const RANDOM_SEQUENCE =
  "JSON.stringify([Math.random(), Math.random(), Math.random()])";

const CRYPTO_BYTES = `(function () {
  if (typeof crypto === "undefined" || typeof crypto.getRandomValues !== "function") {
    return "crypto-unavailable";
  }
  return JSON.stringify(Array.from(crypto.getRandomValues(new Uint8Array(8))));
})()`;

type FingerprintInput = Pick<
  EngineEvaluation,
  "ok" | "value" | "error" | "logs" | "droppedLogs" | "timedOut" | "truncated"
>;

const SAMPLE_RESULT: FingerprintInput = Object.freeze({
  ok: true,
  value: undefined,
  error: null,
  logs: [],
  droppedLogs: 0,
  timedOut: false,
  truncated: false,
});

function fingerprintOf(patch: Partial<FingerprintInput> = {}) {
  // SAFETY: fingerprintResult reads only these engine-evaluation fields.
  return fingerprintResult({
    ...SAMPLE_RESULT,
    ...patch,
  } as EngineEvaluation);
}

async function withRuntime<T>(
  options: ClosedRuntimeOptions,
  body: (runtime: ClosedRuntime) => T | Promise<T>
) {
  const runtime = await createClosedRuntime(options);

  try {
    return await body(runtime);
  } finally {
    await runtime.dispose();
  }
}

function getGlobal(name: string) {
  const value: unknown = Reflect.get(globalThis, name);

  return value;
}

function setGlobal(name: string, value: string) {
  Reflect.set(globalThis, name, value);
}

function deleteGlobal(name: string) {
  Reflect.deleteProperty(globalThis, name);
}

/** 读取字符串完成值（熵序列夹具总是返回 JSON 字符串）。 */
function decodedString(value: DecodedValue) {
  if (typeof value !== "string") {
    throw new Error("expected a string completion value");
  }

  return value;
}

/** 读取虚拟时钟快照 `[Date.now(), performance.now()]`。 */
function clockPair(value: DecodedValue) {
  if (!Array.isArray(value)) {
    throw new Error("expected a clock snapshot array");
  }

  const [start, now] = value;

  if (typeof start !== "number" || typeof now !== "number") {
    throw new Error("expected numeric clock snapshot values");
  }

  const pair: readonly [number, number] = [start, now];

  return pair;
}

describe("adversarial closed runtime: virtual clock", () => {
  it("starts independent sandboxes on the same frozen clock", async () => {
    const first = await createClosedRuntime();
    const second = await createClosedRuntime();

    try {
      const left = first.evaluate(CLOCK_SNAPSHOT).value;
      const right = second.evaluate(CLOCK_SNAPSHOT).value;

      expect(left).toHaveLength(2);
      expect(right).toEqual(left);
      // Reading the clock does not advance it inside a single sandbox either.
      expect(first.evaluate(CLOCK_SNAPSHOT).value).toEqual(left);
      expect(second.evaluate(CLOCK_SNAPSHOT).value).toEqual(right);
    } finally {
      await first.dispose();
      await second.dispose();
    }
  });

  it("advances Date.now and performance.now by the same deterministic delta", async () => {
    const first = await createClosedRuntime();
    const second = await createClosedRuntime();

    try {
      const start = clockPair(first.evaluate(CLOCK_SNAPSHOT).value);

      expect(second.evaluate(CLOCK_SNAPSHOT).value).toEqual(start);

      expect(first.advance(250)).toBe(0);
      expect(second.advance(250)).toBe(0);

      const firstAfter = first.evaluate(CLOCK_SNAPSHOT).value;
      const after = clockPair(firstAfter);

      expect(after[0] - start[0]).toBe(250);
      expect(after[1] - start[1]).toBe(250);
      expect(first.now()).toBe(after[0]);
      expect(second.evaluate(CLOCK_SNAPSHOT).value).toEqual(firstAfter);

      // A zero-length advance leaves the clock untouched.
      expect(first.advance(0)).toBe(0);
      expect(first.evaluate(CLOCK_SNAPSHOT).value).toEqual(firstAfter);
    } finally {
      await first.dispose();
      await second.dispose();
    }
  });
});

describe("adversarial closed runtime: deterministic randomness", () => {
  it("reproduces Math.random sequences for the same seed and diverges otherwise", async () => {
    const sequence = (seed: number) =>
      withRuntime({ seed }, (runtime) =>
        decodedString(runtime.evaluate(RANDOM_SEQUENCE).value)
      );

    const [left, repeated, other] = await Promise.all([
      sequence(1234),
      sequence(1234),
      sequence(1235),
    ]);

    expect(JSON.parse(repeated)).toEqual(JSON.parse(left));
    expect(JSON.parse(other)).not.toEqual(JSON.parse(left));
    expect(JSON.parse(left)).toHaveLength(3);

    for (const value of JSON.parse(left)) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
  });

  it("reproduces crypto.getRandomValues under the same seed", async () => {
    const bytes = (seed: number) =>
      withRuntime({ seed }, (runtime) =>
        decodedString(runtime.evaluate(CRYPTO_BYTES).value)
      );

    const [left, repeated, other] = await Promise.all([
      bytes(77),
      bytes(77),
      bytes(78),
    ]);

    expect(left).not.toBe("crypto-unavailable");
    expect(JSON.parse(repeated)).toEqual(JSON.parse(left));
    expect(JSON.parse(other)).not.toEqual(JSON.parse(left));
    expect(JSON.parse(left)).toHaveLength(8);
  });
});

describe("adversarial fingerprint observations", () => {
  it("includes console.log output in the fingerprint", async () => {
    const [alpha, alphaAgain, beta] = await Promise.all([
      withRuntime({}, (runtime) =>
        runtime.fingerprint('console.log("alpha"); 1')
      ),
      withRuntime({}, (runtime) =>
        runtime.fingerprint('console.log("alpha"); 1')
      ),
      withRuntime({}, (runtime) =>
        runtime.fingerprint('console.log("beta"); 1')
      ),
    ]);

    expect(alphaAgain).toBe(alpha);
    expect(beta).not.toBe(alpha);
  });

  it("distinguishes thrown primitives from Error values", async () => {
    await withRuntime({}, (runtime) => {
      const fingerprint = (code: string) =>
        fingerprintResult(runtime.evaluate(code));

      // `throw 42` / `throw "boom"` are observably different from an Error
      // with the same message; the engine preserves the thrown type via the
      // JSException handle so the fingerprint must distinguish them.
      expect(fingerprint('throw "boom"')).not.toBe(
        fingerprint('throw new Error("boom")')
      );
      expect(fingerprint("throw 42")).not.toBe(
        fingerprint('throw new Error("42")')
      );
      expect(fingerprint("throw 42")).not.toBe(fingerprint('throw "boom"'));
      expect(runtime.evaluate("throw 42").error).toEqual({
        name: "Throw:number",
        message: "42",
        code: null,
      });

      expect(fingerprint('throw new RangeError("boom")')).not.toBe(
        fingerprint('throw new Error("boom")')
      );
      expect(fingerprint('throw new Error("boom!")')).not.toBe(
        fingerprint('throw new Error("boom")')
      );
    });
  });

  it("gives undefined, null, NaN and -0 distinct fingerprints", () => {
    const undefinedFp = fingerprintOf();
    const nullFp = fingerprintOf({ value: null });
    const nanFp = fingerprintOf({ value: Number.NaN });
    const negativeZeroFp = fingerprintOf({ value: -0 });
    const zeroFp = fingerprintOf({ value: 0 });

    expect(new Set([undefinedFp, nullFp, nanFp, negativeZeroFp]).size).toBe(4);
    expect(negativeZeroFp).not.toBe(zeroFp);
  });

  it("marks truncated results and timed-out results distinctly", async () => {
    await withRuntime({}, (runtime) => {
      const shallow = runtime.evaluate("1");

      const deep = runtime.evaluate(
        `(function () {
          var root = [];
          var node = root;
          for (var i = 0; i < 20; i++) {
            var next = [];
            node.push(next);
            node = next;
          }
          return root;
        })()`
      );

      expect(shallow.truncated).toBe(false);
      expect(deep.truncated).toBe(true);
      expect(fingerprintResult(deep)).not.toBe(fingerprintResult(shallow));
      expect(fingerprintOf({ value: 1, truncated: true })).not.toBe(
        fingerprintOf({ value: 1 })
      );
      expect(fingerprintOf({ ok: false, timedOut: true })).not.toBe(
        fingerprintOf({ ok: false })
      );
    });
  });

  it("fingerprints a real timeout reproducibly with a short budget", async () => {
    // Warm the engine so the 100ms budget is spent on the spin, not first-use setup.
    await withRuntime({}, () => {});

    const run = () =>
      withRuntime({ limits: { timeoutMs: 100 } }, (runtime) => {
        const result = runtime.evaluate("while (true) {}");

        expect(result.timedOut).toBe(true);

        return fingerprintResult(result);
      });

    const first = await run();
    const second = await run();

    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(second).toBe(first);
  });
});

describe("adversarial equivalence verdicts", () => {
  it("is symmetric for equivalent and different programs", async () => {
    const left = "(function () { var n = 3; return n * n; })()";

    const [forward, backward] = await Promise.all([
      verifyEquivalence(left, "9", { replays: 1 }),
      verifyEquivalence("9", left, { replays: 1 }),
    ]);

    expect(forward.status).toBe("equivalent");
    expect(backward.status).toBe(forward.status);
    expect(backward.replays).toBe(forward.replays);

    const [differentForward, differentBackward] = await Promise.all([
      verifyEquivalence("true", "false", { replays: 1 }),
      verifyEquivalence("false", "true", { replays: 1 }),
    ]);

    expect(differentForward.status).toBe("different");
    expect(differentBackward.status).toBe(differentForward.status);
  });

  it("treats the same completion with different logs as different", async () => {
    const [different, same] = await Promise.all([
      verifyEquivalence('console.log("left"); 7', 'console.log("right"); 7', {
        replays: 1,
      }),
      verifyEquivalence('console.log("same"); 7', 'console.log("same"); 7', {
        replays: 1,
      }),
    ]);

    expect(different.status).toBe("different");
    expect(different.original.fingerprints[0]).not.toBe(
      different.restored.fingerprints[0]
    );
    expect(same.status).toBe("equivalent");
  });

  it("matches thrown errors by type and message", async () => {
    const same = await verifyEquivalence(
      'throw new RangeError("bad range")',
      '(function () { throw new RangeError("bad range"); })()',
      { replays: 1 }
    );

    expect(same.status).toBe("equivalent");

    const differentMessage = await verifyEquivalence(
      'throw new RangeError("bad range")',
      'throw new RangeError("worse range")',
      { replays: 1 }
    );

    expect(differentMessage.status).toBe("different");

    const differentType = await verifyEquivalence(
      'throw new RangeError("bad range")',
      'throw new TypeError("bad range")',
      { replays: 1 }
    );

    expect(differentType.status).toBe("different");
  });

  it("reports the replay count and folds it into the evidence hash", async () => {
    const [single, double] = await Promise.all([
      verifyEquivalence("Math.random()", "Math.random()", { replays: 1 }),
      verifyEquivalence("Math.random()", "Math.random()", { replays: 2 }),
    ]);

    expect(single.replays).toBe(1);
    expect(single.original.fingerprints).toHaveLength(1);
    expect(single.original.stable).toBe(true);
    expect(single.status).toBe("equivalent");

    expect(double.replays).toBe(2);
    expect(double.original.fingerprints).toHaveLength(2);
    expect(double.original.stable).toBe(true);
    expect(double.status).toBe("equivalent");

    expect(single.evidenceHash).not.toBe(double.evidenceHash);
  });
});

describe("adversarial isolation", () => {
  it("does not leak guest globals between replays or fresh sandboxes", async () => {
    const report = await replayProgram(
      "(globalThis.__cj_adversarial_counter = (globalThis.__cj_adversarial_counter || 0) + 1)",
      { replays: 3, seed: 4242 }
    );

    expect(report.stable).toBe(true);
    expect(report.fingerprints).toHaveLength(3);
    expect(new Set(report.fingerprints).size).toBe(1);

    const first = await createClosedRuntime({ seed: 4242 });
    const second = await createClosedRuntime({ seed: 4242 });

    try {
      expect(
        first.evaluate("globalThis.__cj_adversarial_leak = 'set'").ok
      ).toBe(true);
      expect(
        second.evaluate("typeof globalThis.__cj_adversarial_leak").value
      ).toBe("undefined");
      expect(getGlobal("__cj_adversarial_leak")).toBeUndefined();
    } finally {
      await first.dispose();
      await second.dispose();
    }
  });

  it("does not mutate host globals while restoring", async () => {
    setGlobal("__cj_adversarial_sentinel", "original");

    try {
      const input = `(function () {
        globalThis.__cj_adversarial_sentinel = "hacked";
        globalThis.__cj_adversarial_new = 1;
        return 3;
      })();`;

      const result = await restoreProgram(input, { replays: 1 });

      expect(result.audit.status).toBe("verified");
      expect(getGlobal("__cj_adversarial_sentinel")).toBe("original");
      expect(getGlobal("__cj_adversarial_new")).toBeUndefined();
    } finally {
      deleteGlobal("__cj_adversarial_sentinel");
      deleteGlobal("__cj_adversarial_new");
    }
  });
});

describe("adversarial fail-closed restore", () => {
  const FAIL_CLOSED_INPUT = `(function () {
    var leftover;
    if (false) { globalThis.__cj_adversarial_dead = 1; }
    return 13;
  })();`;

  it("reverts to the original source when a rebuild contract fails", async () => {
    // SAFETY: `__forceContractFailure` is the restore test hook (clean-spec
    // §5 S5); it exists at runtime but is intentionally absent from the public
    // `RestoreOptions` type.
    const result = await restoreProgram(FAIL_CLOSED_INPUT, {
      __forceContractFailure: "moduleLinkage",
      replays: 1,
    } as RestoreOptions & { __forceContractFailure?: string });

    expect(result.audit.status).toBe("reverted");
    expect(result.code).toBe(FAIL_CLOSED_INPUT);
    expect(result.changed).toBe(false);
    expect(result.audit.inputHash).toBe(result.audit.outputHash);
    expect(result.audit.rejection).toMatchObject({
      code: "contract-violation",
      check: "moduleLinkage",
    });
    expect(result.audit.guarantees).toEqual([]);
  });

  it("returns the unverified candidate when strict is disabled", async () => {
    // SAFETY: `__forceContractFailure` is the restore test hook (clean-spec
    // §5 S5); it exists at runtime but is intentionally absent from the public
    // `RestoreOptions` type.
    const result = await restoreProgram(FAIL_CLOSED_INPUT, {
      strict: false,
      __forceContractFailure: "parse",
      replays: 1,
    } as RestoreOptions & { __forceContractFailure?: string });

    expect(result.audit.status).toBe("unverified");
    expect(result.code).not.toBe(FAIL_CLOSED_INPUT);
    expect(result.changed).toBe(true);
    expect(result.audit.rejection).toMatchObject({
      code: "contract-violation",
      check: "parse",
    });
    expect(result.audit.guarantees).toEqual([]);
    // Verification still ran, even though the candidate is not trusted.
    expect(result.audit.equivalence.status).toBe("equivalent");
  });
});
