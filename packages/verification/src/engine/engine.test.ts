import {
  DEFAULT_LIMITS,
  buildEnvironmentSource,
  createSandbox,
  fingerprintEnvironment,
  hashJson,
  normalizeLimits,
  resolveConfig,
  stableStringify,
} from "@cj/engine";
import type { JsonObject, JsonSerializable } from "@cj/engine/hash.js";
import { describe, expect, it } from "vitest";

import { recordOf, withSandbox } from "./sandbox-fixture.js";

const LIMITS = { timeoutMs: 1000, maxResultDepth: 4, maxResultEntries: 20 };

type Sandbox = Awaited<ReturnType<typeof createSandbox>>;
type Evaluation = ReturnType<Sandbox["evaluate"]>;

function errorOf(result: Evaluation) {
  if (!result.error) {
    throw new Error("expected an evaluation error");
  }

  return result.error;
}

const isJsonObject = (
  value: JsonSerializable | undefined
): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function objectOf(value: JsonSerializable | undefined) {
  if (!isJsonObject(value)) {
    throw new TypeError("expected a JSON object");
  }

  return value;
}

describe("engine config and environment", () => {
  it("resolves profiles and applies overrides without mutating input", () => {
    const input = {
      seed: "demo",
      overrides: { navigator: { platform: "Win32" } },
    };

    const config = resolveConfig(input);

    expect(config.profile).toBe("chrome-120-macos");
    expect(objectOf(config.navigator).platform).toBe("Win32");
    expect(config.seed).toBeGreaterThan(0);
    expect(input.overrides.navigator.platform).toBe("Win32");
  });

  it("rejects unknown profiles", () => {
    expect(() => resolveConfig({ profile: "netscape-4" })).toThrow(
      /unknown profile/
    );
  });

  it("normalizes limits and rejects invalid ones", () => {
    expect(normalizeLimits({ timeoutMs: 12.7 }).timeoutMs).toBe(12);
    expect(normalizeLimits({}).memoryLimitBytes).toBe(
      DEFAULT_LIMITS.memoryLimitBytes
    );
    expect(() => normalizeLimits({ timeoutMs: 0 })).toThrow(/positive/);
    expect(() => normalizeLimits({ timeoutMs: Number.NaN })).toThrow(/finite/);
    expect(() => normalizeLimits({ maxResultDepth: -1 })).toThrow(
      /non-negative/
    );
  });

  it("builds a deterministic environment source", () => {
    const config = resolveConfig({ seed: 7 });
    const first = buildEnvironmentSource(config, normalizeLimits(LIMITS));
    const second = buildEnvironmentSource(config, normalizeLimits(LIMITS));

    expect(second).toBe(first);
    expect(first).not.toContain("__MULBERRY_SOURCE__");
    expect(
      fingerprintEnvironment(config, normalizeLimits(LIMITS)).sourceHash
    ).toHaveLength(64);
    expect(hashJson({ b: 2, a: 1 })).toBe(hashJson({ a: 1, b: 2 }));
  });

  it("hashes keys in deterministic code-unit order and preserves __proto__", () => {
    const parsed: JsonObject = {};

    Object.defineProperty(parsed, "__proto__", {
      value: { polluted: true },
      writable: true,
      enumerable: true,
      configurable: true,
    });
    parsed.a = 1;

    expect(stableStringify(parsed)).toBe(
      '{"__proto__":{"polluted":true},"a":1}'
    );
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
    expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
    expect(Reflect.get(Object.prototype, "polluted")).toBeUndefined();
    expect(stableStringify({ a: 1, B: 2, _: 3, "[": 4 })).toBe(
      '{"B":2,"[":4,"_":3,"a":1}'
    );
  });

  it("changes the environment fingerprint with the seed", () => {
    const a = fingerprintEnvironment(
      resolveConfig({ seed: 1 }),
      normalizeLimits(LIMITS)
    );
    const b = fingerprintEnvironment(
      resolveConfig({ seed: 2 }),
      normalizeLimits(LIMITS)
    );

    expect(a.sourceHash).not.toBe(b.sourceHash);
  });
});

describe("engine evaluation contract", () => {
  it("returns primitives, arrays, objects and undefined members", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      expect(sandbox.evaluate("1 + 2").value).toBe(3);
      expect(sandbox.evaluate("'a' + 'b'").value).toBe("ab");
      expect(sandbox.evaluate("null").value).toBeNull();

      const { value } = sandbox.evaluate("({ a: 1, b: [2, 3], c: undefined })");

      expect(value).toEqual({ a: 1, b: [2, 3], c: undefined });
    });
  });

  it("reports guest errors without host paths", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const result = sandbox.evaluate("throw new TypeError('boom')");

      expect(result.ok).toBe(false);
      expect(errorOf(result).name).toBe("TypeError");
      expect(errorOf(result).message).toContain("boom");
      expect(errorOf(result).message).not.toMatch(/\/Users\//);
    });
  });

  it("does not invoke result getters", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const result = sandbox.evaluate(
        "({ get trap() { throw new Error('must not run'); } })"
      );

      expect(result.ok).toBe(true);
      expect(recordOf(result.value).trap).toEqual({
        $type: "accessor",
        get: true,
        set: false,
      });
    });
  });

  it("survives a Proxy whose ownKeys trap throws", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const result = sandbox.evaluate(
        "new Proxy({}, { ownKeys: function () { throw new Error('trap'); } })"
      );

      expect(result.ok).toBe(true);
      expect(result.value).toEqual({ $type: "opaque", tag: "Unreadable" });
    });
  });

  it("truncates deep and wide results", async () => {
    await withSandbox(
      {
        runtime: "quickjs",
        limits: { timeoutMs: 1000, maxResultDepth: 2, maxResultEntries: 3 },
      },
      (sandbox) => {
        const deep = sandbox.evaluate("({ a: { b: { c: { d: 1 } } } })");

        expect(deep.truncated).toBe(true);

        const wide = sandbox.evaluate("[1, 2, 3, 4, 5, 6]");

        expect(wide.truncated).toBe(true);
        expect(wide.value).toHaveLength(4);
      }
    );
  });

  it("enforces the source length limit", async () => {
    await withSandbox(
      {
        runtime: "quickjs",
        limits: { ...LIMITS, maxSourceLength: 8 },
      },
      (sandbox) => {
        const result = sandbox.evaluate("var a = 1; a");

        expect(result.ok).toBe(false);
        expect(errorOf(result).message).toMatch(/too large/);
      }
    );
  });

  it("keeps working after guest code overwrites a bootstrap-style global", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      expect(
        sandbox.evaluate(
          "globalThis.__cj_serialize = function () { return 1; }"
        ).ok
      ).toBe(true);
      expect(sandbox.evaluate("({ a: 1 })").value).toEqual({ a: 1 });
    });
  });

  it("refuses to evaluate after disposal", async () => {
    const sandbox = await createSandbox({ runtime: "quickjs", limits: LIMITS });
    await sandbox.dispose();
    const result = sandbox.evaluate("1");

    expect(result.ok).toBe(false);
    expect(errorOf(result).message).toMatch(/disposed/);
  });

  it("fails closed with truncated results after disposal on every runtime", async () => {
    for (const runtime of ["quickjs", "vm"] as const) {
      const sandbox = await createSandbox({ runtime, limits: LIMITS });
      await sandbox.dispose();

      expect(sandbox.evaluate("1")).toMatchObject({
        ok: false,
        truncated: true,
        logs: [],
        droppedLogs: 0,
        timedOut: false,
        sourceHash: null,
        error: {
          name: "SandboxError",
          message: "sandbox disposed",
          code: null,
        },
      });
      expect(sandbox.drain(10, 10)).toEqual({
        fired: 0,
        truncated: true,
        pending: 0,
      });
      expect(sandbox.takeAsyncError()).toBeNull();
    }
  });
});

describe("engine virtual clock", () => {
  it("advances deterministically and fires timers", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const clock = sandbox.config.clock;

      if (!clock) {
        throw new Error("expected a resolved clock config");
      }

      // SAFETY: the resolved config carries `startEpochMs` at runtime; the
      // the public `RuntimeConfigView` narrows the clock shape to `mode`.
      const startEpochMs = (clock as { startEpochMs?: number }).startEpochMs;

      expect(sandbox.now()).toBe(startEpochMs);

      const result = sandbox.evaluate(
        "globalThis.tick = 0; setTimeout(function () { globalThis.tick = 1; }, 10); performance.now()"
      );

      expect(result.value).toBe(0);
      expect(sandbox.advance(9)).toBe(0);
      expect(sandbox.evaluate("tick").value).toBe(0);
      expect(sandbox.advance(1)).toBe(1);
      expect(sandbox.evaluate("tick").value).toBe(1);
      expect(sandbox.evaluate("performance.now()").value).toBe(10);
    });
  });
});
