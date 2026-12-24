import {
  DEFAULT_SHIMS,
  buildEnvironmentSource,
  normalizeLimits,
  resolveConfig,
  validateConfig,
} from "@cj/engine";
import type { JsonObject } from "@cj/engine/hash.js";
import type {
  EngineEvaluation,
  EngineSandbox,
} from "@cj/engine/runtime/contracts.js";
import { PROBES, runProbes } from "@cj/engine/verify/index.js";
import { describe, expect, it } from "vitest";

import { withSandbox } from "./engine/sandbox-fixture.js";

const LIMITS = { timeoutMs: 1000 };

describe("wave 7: environment shim selection", () => {
  it("canonicalizes duplicate shim selections and rejects malformed ones", () => {
    const config = resolveConfig({
      // SAFETY: intentionally non-canonical input exercises normalization.
      shims: ["stealth", "navigator", "core", "events", "core"] as string[],
    });

    expect(config.shims).toEqual(["core", "events", "navigator", "stealth"]);

    const resolved = resolveConfig({ seed: 1 });
    const source = buildEnvironmentSource(resolved, normalizeLimits(LIMITS), {
      shims: ["stealth", "navigator", "events", "core", "core"],
    });
    const core = source.indexOf("/* shim: core */");
    const events = source.indexOf("/* shim: events */");
    const navigator = source.indexOf("/* shim: navigator */");
    const stealth = source.indexOf("/* shim: stealth */");

    expect(core).toBeGreaterThanOrEqual(0);
    expect(core).toBeLessThan(events);
    expect(events).toBeLessThan(navigator);
    expect(navigator).toBeLessThan(stealth);
    expect(source.split("/* shim: core */").length - 1).toBe(1);

    expect(() =>
      // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion -- deliberately malformed shim field
      resolveConfig({ shims: "stealth" as unknown as string[] })
    ).toThrow(/config\.shims/);
    expect(() => resolveConfig({ shims: ["unknown-shim"] })).toThrow(
      /unknown shim/
    );
    expect(() =>
      resolveConfig({ shims: DEFAULT_SHIMS.filter((name) => name !== "core") })
    ).not.toThrow();
    expect(() =>
      validateConfig({
        ...resolveConfig({}),
        shims: ["core", "core"],
      })
    ).toThrow(/canonical/);
  });
});

describe("wave 7: config boundary validation", () => {
  it("rejects invalid location schemes, URLs and inconsistent derived fields", () => {
    expect(() =>
      resolveConfig({
        location: { href: ["java", "script:alert(1)"].join("") },
      })
    ).toThrow(/http/);
    expect(() => resolveConfig({ location: { href: "not a url" } })).toThrow(
      /valid URL/
    );
    expect(() =>
      resolveConfig({
        location: { href: "https://example.com/", origin: "https://evil.test" },
      })
    ).toThrow(/must match/);
    expect(() =>
      resolveConfig({
        overrides: {
          location: { href: "https://example.com/", host: "evil.test" },
        },
      })
    ).toThrow(/must match/);

    const valid = resolveConfig({
      location: { href: "https://collector.example/path?q=1#h" },
    });

    expect(valid.location).toMatchObject({
      href: "https://collector.example/path?q=1#h",
      origin: "https://collector.example",
      pathname: "/path",
      search: "?q=1",
      hash: "#h",
    });
  });

  it("rejects proxy, accessor and non-plain objects without invoking getters", () => {
    let trapCalls = 0;
    const proxy = new Proxy(
      {},
      {
        get() {
          trapCalls += 1;
          return "x";
        },
      }
    );

    expect(() =>
      // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion -- deliberately hostile proxy
      resolveConfig(proxy as unknown as JsonObject)
    ).toThrow(/proxy|object/);
    expect(trapCalls).toBe(0);

    let touched = 0;
    const withGetter = {
      navigator: {
        get platform() {
          touched += 1;
          return "Win32";
        },
      },
    };

    expect(() => resolveConfig({ overrides: withGetter })).toThrow(
      /data property/
    );
    expect(touched).toBe(0);

    // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion -- non-plain host value
    const dateOverride = new Date() as unknown as JsonObject;

    expect(() => resolveConfig({ overrides: { clock: dateOverride } })).toThrow(
      /plain object|object/
    );
    expect(() =>
      resolveConfig({
        overrides: {
          navigator: {
            // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion -- hostile array getter
            languages: [
              Object.defineProperty({}, "0", {
                enumerable: true,
                get() {
                  touched += 1;
                  return "en";
                },
              }),
            ] as unknown as string[],
          },
        },
      })
    ).toThrow(/plain object|data property/);
    expect(touched).toBe(0);
  });

  it("validates nested section field types, ranges and unknown fields", () => {
    const invalid: JsonObject[] = [
      { clock: { startEpochMs: "bad" } },
      { clock: { performanceOriginMs: -1 } },
      { clock: { timezoneOffsetMinutes: 900 } },
      { clock: { mode: "warp" } },
      { navigator: { userAgent: 7 } },
      { navigator: { languages: "en-US" } },
      { navigator: { hardwareConcurrency: 0 } },
      { screen: { width: -1 } },
      { screen: { devicePixelRatio: 0 } },
      { screen: { colorDepth: 0 } },
      { screen: { orientation: { type: "diagonal", angle: 0 } } },
      { document: { readyState: "finished" } },
      { document: { title: 1 } },
      { storage: { local: { nested: { bad: true } } } },
      { window: { name: 5 } },
      { network: { enabled: "yes" } },
      { random: { deterministic: 1 } },
      { policy: { cloakNative: "yes" } },
      { policy: { codeGeneration: "eval" } },
      { overrides: { clock: { bogus: 1 } } },
      { overrides: { bogusSection: {} } },
      { bogus: true },
    ];

    for (const input of invalid) {
      expect(
        // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- validated fixture casts to config input
        () => resolveConfig(input as Parameters<typeof resolveConfig>[0]),
        JSON.stringify(input)
      ).toThrow(/./);
    }

    expect(() =>
      resolveConfig({
        overrides: { clock: { startEpochMs: Number.POSITIVE_INFINITY } },
      })
    ).toThrow(/finite/);
  });

  it("keeps valid profile and override configurations working", () => {
    const config = resolveConfig({
      profile: "firefox-121-windows",
      seed: "demo",
      location: { href: "http://collector.example:8080/path?q=1#h" },
      storage: { local: { key: "v", getItem: "w", flag: true, count: 2 } },
      overrides: { navigator: { platform: "Win32" } },
    });

    expect(config.profile).toBe("firefox-121-windows");

    // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- resolveConfig returns a validated navigator record
    const navigatorConfig = config.navigator as JsonObject;

    expect(navigatorConfig.platform).toBe("Win32");
    expect(config.shims).toEqual([...DEFAULT_SHIMS]);
  });
});

describe("wave 7: core bootstrap postconditions", () => {
  it("installs Window prototype, own constructor and removes global toStringTag", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const result = sandbox.evaluate(`(function () {
        var ctor = Object.getOwnPropertyDescriptor(globalThis, "constructor");
        var tag = Object.getOwnPropertyDescriptor(globalThis, Symbol.toStringTag);
        return {
          ownConstructor: Boolean(ctor),
          ctorValue: Boolean(ctor && ctor.value === Window),
          ctorFlags: Boolean(ctor && ctor.writable === true && ctor.enumerable === false && ctor.configurable === true),
          tagAbsent: tag === undefined,
          protoLinked: Object.getPrototypeOf(window) === Window.prototype,
          instance: window instanceof Window,
          tag: Object.prototype.toString.call(window)
        };
      })()`);

      expect(result.ok).toBe(true);
      expect(result.value).toEqual({
        ownConstructor: true,
        ctorValue: true,
        ctorFlags: true,
        tagAbsent: true,
        protoLinked: true,
        instance: true,
        tag: "[object Window]",
      });
    });
  });
});

describe("wave 7: crypto ArrayBufferView hardening", () => {
  it("rejects duck-typed getter views and ignores shadowed length getters", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const result = sandbox.evaluate(`(function () {
        var buffer = new ArrayBuffer(8);
        var reads = 0;
        var fake = {
          get buffer() { reads += 1; return buffer; },
          get byteOffset() { reads += 1; return 0; },
          get byteLength() { reads += 1; return 1; }
        };
        var fakeRejected = false;
        try { crypto.getRandomValues(fake); } catch (error) { fakeRejected = error instanceof TypeError; }

        var view = new Uint8Array(4);
        var ownReads = 0;
        Object.defineProperty(view, "byteLength", {
          configurable: true,
          get: function () { ownReads += 1; return 1; }
        });
        var returned = crypto.getRandomValues(view);

        var large = new Uint8Array(65537);
        Object.defineProperty(large, "byteLength", {
          configurable: true,
          get: function () { return 1; }
        });
        var quotaName = null;
        try { crypto.getRandomValues(large); } catch (error) { quotaName = error.message; }

        return {
          fakeRejected: fakeRejected,
          fakeReads: reads,
          sameView: returned === view,
          ownReads: ownReads,
          viewLength: view.length,
          quota: quotaName
        };
      })()`);

      expect(result.ok).toBe(true);
      expect(result.value).toEqual({
        fakeRejected: true,
        fakeReads: 0,
        sameView: true,
        ownReads: 0,
        viewLength: 4,
        quota: "QuotaExceededError: The quota has been exceeded.",
      });
    });
  });

  it("rejects detached views and duck-typed digest buffers", async () => {
    await withSandbox({ runtime: "vm", limits: LIMITS }, (sandbox) => {
      const result = sandbox.evaluate(`(function () {
        var buffer = new ArrayBuffer(8);
        var view = new Uint8Array(buffer);
        var detachedResult = "skip";
        if (typeof buffer.transfer === "function") {
          buffer.transfer();
          detachedResult = "accepted";
          try { crypto.getRandomValues(view); } catch (error) { detachedResult = error.name; }
        }
        globalThis.__digestFake = "pending";
        crypto.subtle.digest("SHA-256", { buffer: new ArrayBuffer(4), byteOffset: 0, byteLength: 4 }).then(
          function () { globalThis.__digestFake = "accepted"; },
          function (error) { globalThis.__digestFake = error.name; }
        );
        return { detachedResult: detachedResult };
      })()`);

      expect(result.ok).toBe(true);
      expect(result.value).toEqual({ detachedResult: "TypeError" });
      expect(sandbox.evaluate("__digestFake").value).toBe("TypeError");
    });
  });
});

describe("wave 7: Storage proxy traps", () => {
  it("keeps defineProperty consistent and blocks prototype mutations", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const result = sandbox.evaluate(`(function () {
        "use strict";
        var protoBefore = localStorage.__proto__ === Storage.prototype;
        Object.defineProperty(localStorage, "defined", {
          value: "v",
          enumerable: true,
          configurable: true,
          writable: true
        });
        localStorage.setItem("__proto__", "stored");
        var desc = Object.getOwnPropertyDescriptor(localStorage, "defined");
        var protoAssign;
        try {
          localStorage.__proto__ = { polluted: true };
          protoAssign = "accepted";
        } catch (error) {
          protoAssign = error.name;
        }
        var reflectSet = Reflect.set(localStorage, "__proto__", { polluted: true });
        var constructorAssign = false;
        try {
          Object.defineProperty(localStorage, "constructor", { value: "x" });
        } catch (error) {
          constructorAssign = error instanceof TypeError;
        }
        return {
          protoBefore: protoBefore,
          protoAfter: Object.getPrototypeOf(localStorage) === Storage.prototype,
          defined: localStorage.defined,
          byMethod: localStorage.getItem("defined"),
          hasDefined: "defined" in localStorage,
          descValue: desc && desc.value,
          descFlags: Boolean(desc && desc.writable === true && desc.enumerable === true && desc.configurable === true),
          polluted: Object.hasOwn(Object.prototype, "polluted"),
          instancePolluted: localStorage.polluted === undefined,
          protoAssign: protoAssign,
          reflectSet: reflectSet,
          constructorAssign: constructorAssign,
          storedProto: localStorage.getItem("__proto__"),
          ownProto: Object.hasOwn(localStorage, "__proto__"),
          keys: Object.keys(localStorage).sort()
        };
      })()`);

      expect(result.ok).toBe(true);
      expect(result.value).toEqual({
        protoBefore: true,
        protoAfter: true,
        defined: "v",
        byMethod: "v",
        hasDefined: true,
        descValue: "v",
        descFlags: true,
        polluted: false,
        instancePolluted: true,
        protoAssign: "TypeError",
        reflectSet: false,
        constructorAssign: true,
        storedProto: "stored",
        ownProto: true,
        keys: ["__proto__", "defined"],
      });
    });
  });
});

describe("wave 7: timers queueMicrotask boundary", () => {
  it("uses captured Promise even when guest replaces Promise APIs", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const setup = sandbox.evaluate(`(function () {
        globalThis.__microtasks = [];
        Promise.resolve = function () { throw new Error("hijacked-resolve"); };
        Promise.prototype.then = function () { throw new Error("hijacked-then"); };
        globalThis.Promise = function () { throw new Error("hijacked-Promise"); };
        queueMicrotask(function () { __microtasks.push("ok"); });
        return 0;
      })()`);

      expect(setup.ok).toBe(true);
      expect(sandbox.evaluate("__microtasks").value).toEqual(["ok"]);
      expect(sandbox.takeAsyncError()).toBeNull();
    });
  });

  it("routes callback errors through the async error boundary", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const setup = sandbox.evaluate(
        'queueMicrotask(function () { throw new Error("micro-boom"); }); 0'
      );

      expect(setup.ok).toBe(true);
      expect(setup.asyncError).toEqual({
        name: "Error",
        message: "micro-boom",
        code: null,
      });
    });
  });
});

describe("wave 7: probe runner outcome and state isolation", () => {
  const baseOutcome = (overrides: Partial<EngineEvaluation> = {}) =>
    ({
      ok: true,
      value: 1,
      truncated: false,
      logs: [],
      droppedLogs: 0,
      error: null,
      timedOut: false,
      durationMs: 0,
      sourceHash: null,
      asyncError: null,
      ...overrides,
    }) satisfies EngineEvaluation;

  function stubSandbox(
    outcomes: readonly EngineEvaluation[],
    takeAsync?: () => NonNullable<EngineEvaluation["asyncError"]> | null
  ) {
    let index = 0;

    return {
      runtime: "stub",
      isolation: "none",
      capabilities: {
        hostIsolation: "weak",
        memoryLimit: false,
        deterministicTimers: true,
        strongIsolation: false,
      },
      config: resolveConfig({}),
      limits: normalizeLimits(LIMITS),
      shims: [],
      profile: "chrome-120-macos",
      seed: 1,
      configHash: "config",
      environmentHash: "environment",
      environmentSource: () => "",
      evaluate: () =>
        outcomes[Math.min(index++, outcomes.length - 1)] ?? baseOutcome(),
      captureGlobal: () => {
        throw new Error("unused");
      },
      invokeCaptured: () => baseOutcome(),
      advance: () => 0,
      drain: () => ({ fired: 0, truncated: false, pending: 0 }),
      now: () => 0,
      takeAsyncError: takeAsync ?? (() => null),
      dispose: async () => {},
    } satisfies EngineSandbox;
  }

  it("fails truncated, timed out and async-errored outcomes despite ok=true", () => {
    const probe = {
      id: "outcome.probe",
      category: "outcome",
      description: "clean outcome required",
      code: "1",
      check: () => true,
    };

    const truncated = runProbes(
      stubSandbox([baseOutcome({ truncated: true })]),
      { probes: [probe] }
    );

    expect(truncated.results[0]).toMatchObject({
      status: "fail",
      truncated: true,
      reason: "evaluation truncated",
    });

    const timedOut = runProbes(stubSandbox([baseOutcome({ timedOut: true })]), {
      probes: [probe],
    });

    expect(timedOut.results[0]).toMatchObject({
      status: "fail",
      timedOut: true,
      reason: "evaluation timed out",
    });

    const asyncError = runProbes(
      stubSandbox([
        baseOutcome({
          asyncError: { name: "Error", message: "late", code: null },
        }),
      ]),
      { probes: [probe] }
    );

    expect(asyncError.results[0]).toMatchObject({
      status: "fail",
      asyncError: "Error: late",
      reason: "async error: Error: late",
    });

    const clean = runProbes(stubSandbox([baseOutcome()]), {
      probes: [probe],
    });

    expect(clean.results[0]).toMatchObject({
      status: "pass",
      truncated: false,
      timedOut: false,
      asyncError: null,
    });
  });

  it("drains async errors per probe so they do not leak to the next probe", () => {
    let pending: NonNullable<EngineEvaluation["asyncError"]> | null = {
      name: "Error",
      message: "leaked",
      code: null,
    };
    const sandbox = stubSandbox([baseOutcome(), baseOutcome()], () => {
      const error = pending;
      pending = null;
      return error;
    });
    const probes = [
      {
        id: "async.first",
        category: "outcome",
        description: "first",
        code: "1",
        check: () => true,
      },
      {
        id: "async.second",
        category: "outcome",
        description: "second",
        code: "2",
        check: () => true,
      },
    ];
    const report = runProbes(sandbox, { probes });

    expect(report.results[0]).toMatchObject({
      status: "fail",
      asyncError: "Error: leaked",
    });
    expect(report.results[1]).toMatchObject({
      status: "pass",
      asyncError: null,
    });
  });

  it("reports truncation in the probe digest", () => {
    const probe = {
      id: "digest.truncated",
      category: "outcome",
      description: "digest includes truncation",
      code: "1",
      check: () => false,
    };
    const left = runProbes(stubSandbox([baseOutcome()]), { probes: [probe] });
    const right = runProbes(stubSandbox([baseOutcome({ truncated: true })]), {
      probes: [probe],
    });

    expect(right.results[0]?.truncated).toBe(true);
    expect(right.digest).not.toBe(left.digest);
  });

  it("repeats built-in probes deterministically on the same sandbox across filters", async () => {
    for (const runtime of ["quickjs", "vm"] as const) {
      await withSandbox({ runtime, limits: LIMITS }, (sandbox) => {
        const first = runProbes(sandbox);

        expect(first.status).toBe("pass");
        expect(first.digest).toMatch(/^[0-9a-f]{64}$/);
        expect(
          sandbox.evaluate(
            'Object.getOwnPropertyNames(globalThis).filter(function (name) { return name.indexOf("__orbit") === 0 || name === "__digest" || name === "__cj_probe"; })'
          ).value
        ).toEqual([]);
        expect(sandbox.evaluate("document.title").value).toBe("");

        const filtered = runProbes(sandbox, {
          filter: (probe) =>
            probe.id === "dom.ready-state" ||
            probe.id === "dom.title-mutation" ||
            probe.id === "timing.random.deterministic" ||
            probe.id === "timing.crypto.random" ||
            probe.id === "timing.clock.performance",
        });

        expect(filtered.status).toBe("pass");

        const second = runProbes(sandbox);

        expect(second.status).toBe("pass");
        expect(second.digest).toBe(first.digest);
        expect(second.total).toBe(PROBES.length);
      });
    }
  });
});
