import { describe, expect, it } from "vitest";

import {
  DEFAULT_LIMITS,
  buildEnvironmentSource,
  createSandbox,
  fingerprintEnvironment,
  hashJson,
  normalizeLimits,
  resolveConfig,
} from "../../src/engine/index.js";

const LIMITS = { timeoutMs: 1000, maxResultDepth: 4, maxResultEntries: 20 };

describe("engine config and environment", () => {
  it("resolves profiles and applies overrides without mutating input", () => {
    const input = {
      seed: "demo",
      overrides: { navigator: { platform: "Win32" } },
    };

    const config = resolveConfig(input);

    expect(config.profile).toBe("chrome-120-macos");
    expect(config.navigator.platform).toBe("Win32");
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
    const first = buildEnvironmentSource(config, LIMITS);
    const second = buildEnvironmentSource(config, LIMITS);

    expect(second).toBe(first);
    expect(first).not.toContain("__MULBERRY_SOURCE__");
    expect(fingerprintEnvironment(config, LIMITS).sourceHash).toHaveLength(64);
    expect(hashJson({ b: 2, a: 1 })).toBe(hashJson({ a: 1, b: 2 }));
  });

  it("changes the environment fingerprint with the seed", () => {
    const a = fingerprintEnvironment(resolveConfig({ seed: 1 }), LIMITS);
    const b = fingerprintEnvironment(resolveConfig({ seed: 2 }), LIMITS);
    expect(a.sourceHash).not.toBe(b.sourceHash);
  });
});

describe("engine evaluation contract", () => {
  it("returns primitives, arrays, objects and undefined members", async () => {
    const sandbox = await createSandbox({ runtime: "quickjs", limits: LIMITS });

    try {
      expect(sandbox.evaluate("1 + 2").value).toBe(3);
      expect(sandbox.evaluate("'a' + 'b'").value).toBe("ab");
      expect(sandbox.evaluate("null").value).toBeNull();

      const { value } = sandbox.evaluate("({ a: 1, b: [2, 3], c: undefined })");
      expect(value).toEqual({ a: 1, b: [2, 3], c: undefined });
    } finally {
      await sandbox.dispose();
    }
  });

  it("reports guest errors without host paths", async () => {
    const sandbox = await createSandbox({ runtime: "quickjs", limits: LIMITS });

    try {
      const result = sandbox.evaluate("throw new TypeError('boom')");
      expect(result.ok).toBe(false);
      expect(result.error.name).toBe("TypeError");
      expect(result.error.message).toContain("boom");
      expect(result.error.message).not.toMatch(/\/Users\//);
    } finally {
      await sandbox.dispose();
    }
  });

  it("does not invoke result getters", async () => {
    const sandbox = await createSandbox({ runtime: "quickjs", limits: LIMITS });

    try {
      const result = sandbox.evaluate(
        "({ get trap() { throw new Error('must not run'); } })"
      );

      expect(result.ok).toBe(true);
      expect(result.value.trap).toEqual({
        $type: "accessor",
        get: true,
        set: false,
      });
    } finally {
      await sandbox.dispose();
    }
  });

  it("survives a Proxy whose ownKeys trap throws", async () => {
    const sandbox = await createSandbox({ runtime: "quickjs", limits: LIMITS });

    try {
      const result = sandbox.evaluate(
        "new Proxy({}, { ownKeys: function () { throw new Error('trap'); } })"
      );

      expect(result.ok).toBe(true);
      expect(result.value).toEqual({ $type: "opaque", tag: "Unreadable" });
    } finally {
      await sandbox.dispose();
    }
  });

  it("truncates deep and wide results", async () => {
    const sandbox = await createSandbox({
      runtime: "quickjs",
      limits: { timeoutMs: 1000, maxResultDepth: 2, maxResultEntries: 3 },
    });

    try {
      const deep = sandbox.evaluate("({ a: { b: { c: { d: 1 } } } })");
      expect(deep.truncated).toBe(true);

      const wide = sandbox.evaluate("[1, 2, 3, 4, 5, 6]");
      expect(wide.truncated).toBe(true);
      expect(wide.value).toHaveLength(4);
    } finally {
      await sandbox.dispose();
    }
  });

  it("enforces the source length limit", async () => {
    const sandbox = await createSandbox({
      runtime: "quickjs",
      limits: { ...LIMITS, maxSourceLength: 8 },
    });

    try {
      const result = sandbox.evaluate("var a = 1; a");
      expect(result.ok).toBe(false);
      expect(result.error.message).toMatch(/too large/);
    } finally {
      await sandbox.dispose();
    }
  });

  it("keeps working after guest code overwrites a bootstrap-style global", async () => {
    const sandbox = await createSandbox({ runtime: "quickjs", limits: LIMITS });

    try {
      expect(
        sandbox.evaluate(
          "globalThis.__cj_serialize = function () { return 1; }"
        ).ok
      ).toBe(true);
      expect(sandbox.evaluate("({ a: 1 })").value).toEqual({ a: 1 });
    } finally {
      await sandbox.dispose();
    }
  });

  it("refuses to evaluate after disposal", async () => {
    const sandbox = await createSandbox({ runtime: "quickjs", limits: LIMITS });
    await sandbox.dispose();
    const result = sandbox.evaluate("1");
    expect(result.ok).toBe(false);
    expect(result.error.message).toMatch(/disposed/);
  });
});

describe("engine virtual clock", () => {
  it("advances deterministically and fires timers", async () => {
    const sandbox = await createSandbox({ runtime: "quickjs", limits: LIMITS });

    try {
      expect(sandbox.now()).toBe(sandbox.config.clock.startEpochMs);

      const result = sandbox.evaluate(
        "globalThis.tick = 0; setTimeout(function () { globalThis.tick = 1; }, 10); performance.now()"
      );

      expect(result.value).toBe(0);
      expect(sandbox.advance(9)).toBe(0);
      expect(sandbox.evaluate("tick").value).toBe(0);
      expect(sandbox.advance(1)).toBe(1);
      expect(sandbox.evaluate("tick").value).toBe(1);
      expect(sandbox.evaluate("performance.now()").value).toBe(10);
    } finally {
      await sandbox.dispose();
    }
  });
});
