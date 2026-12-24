import {
  createClosedRuntime,
  createSandbox,
  normalizeLimits,
  resolveConfig,
} from "@cj/engine";
import type {
  EngineEvaluation,
  EngineSandbox,
} from "@cj/engine/runtime/contracts.js";
import { runProbes } from "@cj/engine/verify/index.js";
import type { Probe } from "@cj/engine/verify/probes/types.js";
import { describe, expect, it } from "vitest";

import { recordOf, withSandbox } from "./engine/sandbox-fixture.js";

const LIMITS = { timeoutMs: 1000 };

function baseOutcome(overrides: Partial<EngineEvaluation> = {}) {
  return {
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
  } satisfies EngineEvaluation;
}

function stubSandbox(outcome: EngineEvaluation) {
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
    evaluate: () => outcome,
    captureGlobal: () => {
      throw new Error("unused");
    },
    invokeCaptured: () => baseOutcome(),
    advance: () => 0,
    drain: () => ({ fired: 0, truncated: false, pending: 0 }),
    now: () => 0,
    takeAsyncError: () => null,
    dispose: async () => {},
  } satisfies EngineSandbox;
}

const runnerProbe: Probe = {
  id: "runner.validation",
  category: "runner",
  description: "validates malformed runtime outcomes",
  code: "1",
  check: () => true,
};

describe("core shim helper invocation", () => {
  it("installs getComputedStyle and matchMedia without leaking helper arguments", async () => {
    for (const runtime of ["quickjs", "vm"] as const) {
      const sandbox = await createSandbox({ runtime });

      try {
        const result = sandbox.evaluate(`(function () {
          var style = getComputedStyle(document.body);
          var list = matchMedia("(min-width: 100px)");
          return {
            styleTag: Object.prototype.toString.call(style),
            property: style.getPropertyValue("color"),
            priority: style.getPropertyPriority("color"),
            media: list.media,
            matches: list.matches,
            listTag: Object.prototype.toString.call(list),
            addListener: typeof list.addEventListener,
            dispatch: list.dispatchEvent()
          };
        })()`);

        expect(result.ok, JSON.stringify(result)).toBe(true);
        expect(result.value).toEqual({
          styleTag: "[object Object]",
          property: "",
          priority: "",
          media: "(min-width: 100px)",
          matches: false,
          listTag: "[object MediaQueryList]",
          addListener: "function",
          dispatch: true,
        });
      } finally {
        await sandbox.dispose();
      }
    }
  });

  it("rejects getComputedStyle when called as a plain property descriptor probe", async () => {
    const sandbox = await createSandbox({ runtime: "quickjs" });

    try {
      const descriptor = sandbox.evaluate(
        "Object.getOwnPropertyDescriptor(globalThis, 'getComputedStyle')"
      );

      expect(descriptor.ok).toBe(true);
      expect(descriptor.value).toMatchObject({
        enumerable: true,
        configurable: true,
        writable: true,
      });
      expect(sandbox.evaluate("getComputedStyle.length").value).toBe(0);
    } finally {
      await sandbox.dispose();
    }
  });
});

describe("closed runtime timer wrapper masking", () => {
  it("masks every installed timer wrapper as native code", async () => {
    const runtime = await createClosedRuntime();
    const names = [
      "setTimeout",
      "setInterval",
      "clearTimeout",
      "clearInterval",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "requestIdleCallback",
      "cancelIdleCallback",
    ];

    try {
      const result = runtime.evaluate(`(function () {
        var names = ${JSON.stringify(names)};
        var output = {};
        for (var index = 0; index < names.length; index++) {
          var name = names[index];
          var fn = globalThis[name];
          output[name] = {
            isFunction: typeof fn === "function",
            fnName: fn.name,
            source: Function.prototype.toString.call(fn)
          };
        }
        return output;
      })()`);

      for (const name of names) {
        expect(result.value, name).toMatchObject({
          [name]: {
            isFunction: true,
            fnName: name,
            source: `function ${name}() { [native code] }`,
          },
        });
      }
    } finally {
      await runtime.dispose();
    }
  });

  it("does not mask ordinary guest functions with similar names", async () => {
    const runtime = await createClosedRuntime();

    try {
      const result = runtime.evaluate(
        "(function () { var fn = function clearTimeoutLike() { return 7; }; return Function.prototype.toString.call(fn); })()"
      );

      expect(result.value).toBeTypeOf("string");
      expect(result.value).toContain("clearTimeoutLike");
      expect(result.value).toContain("return 7");
      expect(result.value).not.toContain("[native code]");
    } finally {
      await runtime.dispose();
    }
  });
});

describe("shim serializer tamper resistance", () => {
  it("keeps observing arrays, typed arrays and bigints after intrinsic tampering", async () => {
    const sandbox = await createSandbox({
      runtime: "quickjs",
      limits: LIMITS,
    });

    try {
      const result = sandbox.evaluate(`(function () {
        Math.floor = function () { return NaN; };
        Math.min = function () { return NaN; };
        String = function () { return "forged"; };
        return {
          list: [1, 2, 3],
          typed: new Uint8Array([4, 5]),
          big: 10n
        };
      })()`);

      expect(result.ok).toBe(true);
      expect(result.truncated).toBe(false);
      expect(result.value).toEqual({
        list: [1, 2, 3],
        typed: new Uint8Array([4, 5]),
        big: 10n,
      });
    } finally {
      await sandbox.dispose();
    }
  });

  it("does not invoke guest function name, length or accessor-name getters", async () => {
    const sandbox = await createSandbox({
      runtime: "quickjs",
      limits: LIMITS,
    });

    try {
      const functionResult = sandbox.evaluate(`(function () {
        globalThis.__nameTouched = 0;
        globalThis.__lengthTouched = 0;
        var fn = function (a) { return a; };
        Object.defineProperty(fn, "name", {
          configurable: true,
          get: function () {
            globalThis.__nameTouched += 1;
            return "spoof";
          }
        });
        Object.defineProperty(fn, "length", {
          configurable: true,
          get: function () {
            globalThis.__lengthTouched += 1;
            return 99;
          }
        });
        return fn;
      })()`);

      expect(functionResult.ok, JSON.stringify(functionResult)).toBe(true);
      expect(functionResult.value).toEqual({
        $type: "function",
        name: "",
        length: 0,
      });
      expect(sandbox.evaluate("__nameTouched").value).toBe(0);
      expect(sandbox.evaluate("__lengthTouched").value).toBe(0);

      const accessorResult = sandbox.evaluate(`(function () {
        globalThis.__getterTouched = 0;
        var getter = function () { return 1; };
        Object.defineProperty(getter, "name", {
          configurable: true,
          get: function () {
            globalThis.__getterTouched += 1;
            return "evilGetter";
          }
        });
        var value = {};
        Object.defineProperty(value, "x", {
          enumerable: false,
          configurable: false,
          get: getter
        });
        return value;
      })()`);

      expect(accessorResult.ok, JSON.stringify(accessorResult)).toBe(true);
      expect(accessorResult.value).toMatchObject({
        x: {
          $type: "accessor",
          get: true,
          set: false,
          enumerable: false,
          configurable: false,
          getterName: "",
          getterLength: 0,
        },
      });
      expect(sandbox.evaluate("__getterTouched").value).toBe(0);
    } finally {
      await sandbox.dispose();
    }
  });
});

describe("Date invalid-date setter semantics", () => {
  it("revives invalid dates only for setFullYear/setYear and keeps other setters NaN", async () => {
    const sandbox = await createSandbox({
      runtime: "quickjs",
      limits: LIMITS,
    });

    try {
      const result = sandbox.evaluate(`(function () {
        function invalidSetter(name, args) {
          var date = new Date(NaN);
          var returned = date[name].apply(date, args);
          return {
            returnedNaN: returned !== returned,
            stillInvalid: date.getTime() !== date.getTime()
          };
        }
        var full = new Date(NaN);
        var fullResult = full.setFullYear(2020);
        var withParts = new Date(NaN);
        var partsResult = withParts.setFullYear(2020, 5, 15);
        var legacy = new Date(NaN);
        var legacyResult = legacy.setYear(50);
        return {
          fullResult: fullResult,
          expectedFull: new Date(2020, 0, 1).getTime(),
          full: {
            year: full.getFullYear(),
            month: full.getMonth(),
            day: full.getDate(),
            hours: full.getHours(),
            minutes: full.getMinutes(),
            seconds: full.getSeconds(),
            millis: full.getMilliseconds()
          },
          partsResult: partsResult,
          expectedParts: new Date(2020, 5, 15).getTime(),
          parts: {
            year: withParts.getFullYear(),
            month: withParts.getMonth(),
            day: withParts.getDate(),
            hours: withParts.getHours()
          },
          legacyResult: legacyResult,
          expectedLegacy: new Date(1950, 0, 1).getTime(),
          legacy: {
            year: legacy.getFullYear(),
            month: legacy.getMonth(),
            day: legacy.getDate(),
            hours: legacy.getHours()
          },
          other: {
            month: invalidSetter("setMonth", [5]),
            date: invalidSetter("setDate", [15]),
            hours: invalidSetter("setHours", [12]),
            minutes: invalidSetter("setMinutes", [30]),
            seconds: invalidSetter("setSeconds", [30]),
            milliseconds: invalidSetter("setMilliseconds", [500])
          }
        };
      })()`);

      expect(result.ok, JSON.stringify(result)).toBe(true);

      const observed = recordOf(result.value);

      expect(observed).toMatchObject({
        fullResult: observed.expectedFull,
        partsResult: observed.expectedParts,
        legacyResult: observed.expectedLegacy,
        full: {
          year: 2020,
          month: 0,
          day: 1,
          hours: 0,
          minutes: 0,
          seconds: 0,
          millis: 0,
        },
        parts: { year: 2020, month: 5, day: 15, hours: 0 },
        legacy: { year: 1950, month: 0, day: 1, hours: 0 },
        other: {
          month: { returnedNaN: true, stillInvalid: true },
          date: { returnedNaN: true, stillInvalid: true },
          hours: { returnedNaN: true, stillInvalid: true },
          minutes: { returnedNaN: true, stillInvalid: true },
          seconds: { returnedNaN: true, stillInvalid: true },
          milliseconds: { returnedNaN: true, stillInvalid: true },
        },
      });
    } finally {
      await sandbox.dispose();
    }
  });
});

describe("shim timer budget and intrinsic capture", () => {
  it("bounds advance() callbacks by limits.maxTimerCallbacks", async () => {
    const sandbox = await createSandbox({
      runtime: "quickjs",
      limits: { timeoutMs: 1000, maxTimerCallbacks: 2 },
    });

    try {
      const setup = sandbox.evaluate(`(function () {
        globalThis.__fired = 0;
        for (var index = 0; index < 5; index++) {
          setTimeout(function () { globalThis.__fired += 1; }, 1);
        }
        return 0;
      })()`);

      expect(setup.ok, JSON.stringify(setup)).toBe(true);
      expect(sandbox.advance(10)).toBe(2);
      expect(sandbox.evaluate("__fired").value).toBe(2);
      expect(sandbox.advance(10)).toBe(2);
      expect(sandbox.evaluate("__fired").value).toBe(4);
      expect(sandbox.advance(10)).toBe(1);
      expect(sandbox.evaluate("__fired").value).toBe(5);
    } finally {
      await sandbox.dispose();
    }
  });

  it("does not cap advance() below the configured callback budget", async () => {
    const sandbox = await createSandbox({
      runtime: "quickjs",
      limits: { timeoutMs: 1000, maxTimerCallbacks: 5 },
    });

    try {
      sandbox.evaluate(`(function () {
        globalThis.__fired = 0;
        for (var index = 0; index < 3; index++) {
          setTimeout(function () { globalThis.__fired += 1; }, 1);
        }
        return 0;
      })()`);

      expect(sandbox.advance(10)).toBe(3);
      expect(sandbox.evaluate("__fired").value).toBe(3);
    } finally {
      await sandbox.dispose();
    }
  });

  it("keeps timer scheduling and advancement working after Number/Math tampering", async () => {
    const sandbox = await createSandbox({
      runtime: "quickjs",
      limits: LIMITS,
    });

    try {
      const start = sandbox.now();
      const setup = sandbox.evaluate(`(function () {
        Number = function () { return NaN; };
        Math.max = function () { return -1; };
        Math.floor = function () { return NaN; };
        globalThis.__fired = 0;
        setTimeout(function () { globalThis.__fired = 1; }, 5);
        return 0;
      })()`);

      expect(setup.ok, JSON.stringify(setup)).toBe(true);
      expect(sandbox.advance(3)).toBe(0);
      expect(sandbox.now()).toBe(start + 3);
      expect(sandbox.evaluate("__fired").value).toBe(0);
      expect(sandbox.advance(3)).toBe(1);
      expect(sandbox.now()).toBe(start + 6);
      expect(sandbox.evaluate("__fired").value).toBe(1);
    } finally {
      await sandbox.dispose();
    }
  });
});

describe("probe runner malformed outcome validation", () => {
  it("accepts valid error and async error descriptions", () => {
    const errorReport = runProbes(
      stubSandbox(
        baseOutcome({
          ok: false,
          error: { name: "TypeError", message: "boom", code: null },
        })
      ),
      { probes: [runnerProbe] }
    );

    expect(errorReport.results[0]).toMatchObject({
      status: "fail",
      reason: "TypeError: boom",
    });

    const asyncReport = runProbes(
      stubSandbox(
        baseOutcome({
          asyncError: { name: "Error", message: "late", code: null },
        })
      ),
      { probes: [runnerProbe] }
    );

    expect(asyncReport.results[0]).toMatchObject({
      status: "fail",
      asyncError: "Error: late",
      reason: "async error: Error: late",
    });
  });

  it("fails closed on malformed flags, logs and error shapes without throwing", () => {
    const cases: readonly [string, unknown, string][] = [
      [
        "asyncOnlyTruncated",
        { ...baseOutcome(), asyncOnlyTruncated: "yes" },
        "evaluation returned invalid asyncOnlyTruncated flag",
      ],
      [
        "droppedLogs",
        { ...baseOutcome(), droppedLogs: -1 },
        "evaluation returned invalid droppedLogs count",
      ],
      [
        "error",
        { ...baseOutcome(), error: { name: 1, message: "x" } },
        "evaluation returned invalid error",
      ],
      [
        "asyncError",
        {
          ...baseOutcome(),
          asyncError: { name: "Error", message: "x", code: 5 },
        },
        "evaluation returned invalid async error",
      ],
    ];

    for (const [label, outcome, reason] of cases) {
      const report = runProbes(
        // SAFETY: deliberately malformed runtime outcome fixture.
        stubSandbox(outcome as EngineEvaluation),
        { probes: [runnerProbe] }
      );

      expect(report.results[0], label).toMatchObject({
        status: "fail",
        reason,
      });
    }

    // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion -- deliberately hostile Proxy outcome fixture; SAFETY: no fields are read through EngineEvaluation directly
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error("outcome get trap");
        },
      }
    ) as unknown as EngineEvaluation;
    const hostileReport = runProbes(stubSandbox(hostile), {
      probes: [runnerProbe],
    });

    expect(hostileReport.results[0]).toMatchObject({
      status: "fail",
      reason: "evaluation returned an invalid outcome",
    });
  });

  it("refuses accessor-backed and missing outcome fields without invoking getters", () => {
    let getterTouched = 0;
    const accessorOk = baseOutcome();
    Object.defineProperty(accessorOk, "ok", {
      enumerable: true,
      configurable: true,
      get() {
        getterTouched += 1;
        throw new Error("ok getter must not run");
      },
    });
    const accessorOkReport = runProbes(stubSandbox(accessorOk), {
      probes: [runnerProbe],
    });

    expect(accessorOkReport.results[0]).toMatchObject({
      status: "fail",
      reason: "evaluation returned invalid ok flag",
    });
    expect(getterTouched).toBe(0);

    const accessorLogs = baseOutcome();
    Object.defineProperty(accessorLogs, "logs", {
      enumerable: true,
      configurable: true,
      get() {
        getterTouched += 1;
        throw new Error("logs getter must not run");
      },
    });

    expect(
      runProbes(stubSandbox(accessorLogs), { probes: [runnerProbe] }).results[0]
    ).toMatchObject({
      status: "fail",
      reason: "evaluation returned invalid logs",
    });

    const logEntry = { level: "log", text: "x" };
    Object.defineProperty(logEntry, "text", {
      enumerable: true,
      configurable: true,
      get() {
        getterTouched += 1;
        throw new Error("log getter must not run");
      },
    });

    expect(
      runProbes(stubSandbox(baseOutcome({ logs: [logEntry] })), {
        probes: [runnerProbe],
      }).results[0]
    ).toMatchObject({
      status: "fail",
      reason: "evaluation returned invalid log entry",
    });

    const errorValue = { name: "Error", message: "boom" };
    Object.defineProperty(errorValue, "message", {
      enumerable: true,
      configurable: true,
      get() {
        getterTouched += 1;
        throw new Error("error getter must not run");
      },
    });

    expect(
      runProbes(stubSandbox(baseOutcome({ ok: false, error: errorValue })), {
        probes: [runnerProbe],
      }).results[0]
    ).toMatchObject({
      status: "fail",
      reason: "evaluation returned invalid error",
    });

    expect(getterTouched).toBe(0);

    const missingTimedOut = baseOutcome();
    Reflect.deleteProperty(missingTimedOut, "timedOut");

    expect(
      runProbes(stubSandbox(missingTimedOut), { probes: [runnerProbe] })
        .results[0]
    ).toMatchObject({
      status: "fail",
      reason: "evaluation returned invalid timedOut flag",
    });

    const missingDroppedLogs = baseOutcome();
    Reflect.deleteProperty(missingDroppedLogs, "droppedLogs");

    expect(
      runProbes(stubSandbox(missingDroppedLogs), { probes: [runnerProbe] })
        .results[0]
    ).toMatchObject({
      status: "fail",
      reason: "evaluation returned invalid droppedLogs count",
    });
  });

  it("treats dropped logs as truncated evidence", () => {
    const dropped = runProbes(stubSandbox(baseOutcome({ droppedLogs: 2 })), {
      probes: [runnerProbe],
    });
    const clean = runProbes(stubSandbox(baseOutcome()), {
      probes: [runnerProbe],
    });

    expect(dropped.results[0]).toMatchObject({
      status: "fail",
      truncated: true,
      reason: "evaluation truncated",
    });
    expect(clean.results[0]).toMatchObject({
      status: "pass",
      truncated: false,
    });
    expect(dropped.digest).not.toBe(clean.digest);
  });

  it("refuses malformed drained async error descriptions", () => {
    let getterTouched = 0;
    const malformed = { name: "Error", message: "late", code: null };
    Object.defineProperty(malformed, "message", {
      enumerable: true,
      configurable: true,
      get() {
        getterTouched += 1;
        throw new Error("async error getter must not run");
      },
    });
    const sandbox = {
      ...stubSandbox(baseOutcome()),
      takeAsyncError: () => malformed,
    };
    const report = runProbes(sandbox, { probes: [runnerProbe] });

    expect(report.results[0]).toMatchObject({
      status: "fail",
      asyncError: "SandboxError: invalid async error description",
    });
    expect(getterTouched).toBe(0);

    const validSandbox = {
      ...stubSandbox(baseOutcome()),
      takeAsyncError: () => ({ name: "Error", message: "late", code: null }),
    };
    const validReport = runProbes(validSandbox, { probes: [runnerProbe] });

    expect(validReport.results[0]).toMatchObject({
      status: "fail",
      asyncError: "Error: late",
    });
  });
});

describe("probe runner intrinsic and symbol restoration", () => {
  it("restores poisoned intrinsic helpers, extra keys and symbol globals", async () => {
    for (const runtime of ["quickjs", "vm"] as const) {
      const sandbox = await createSandbox({ runtime, limits: LIMITS });

      try {
        const poison: Probe = {
          id: "state.intrinsic-poison",
          category: "state",
          description:
            "poisons restoration helpers and leaks intrinsic entries",
          code: `(function () {
            Array.prototype.__cj_leak = 1;
            Math.__cj_leak = 2;
            Set.prototype.has = function () { return true; };
            globalThis[Symbol.for("__cj_symbol_leak")] = 3;
            return 0;
          })()`,
          check: () => false,
        };
        const verifyProbe: Probe = {
          id: "state.intrinsic-verify",
          category: "state",
          description: "checks intrinsic, helper and symbol restoration",
          code: `({
            arrayLeak: Object.prototype.hasOwnProperty.call(Array.prototype, "__cj_leak"),
            mathLeak: Object.prototype.hasOwnProperty.call(Math, "__cj_leak"),
            setHas: new Set([1]).has(2),
            symbolLeak: Object.getOwnPropertySymbols(globalThis).some(function (symbol) {
              return String(symbol) === "Symbol(__cj_symbol_leak)";
            })
          })`,
          check(value) {
            const observed = recordOf(value);

            return (
              observed.arrayLeak === false &&
              observed.mathLeak === false &&
              observed.setHas === false &&
              observed.symbolLeak === false
            );
          },
        };
        const report = runProbes(sandbox, { probes: [poison, verifyProbe] });

        expect(report.results[0]).toMatchObject({ status: "fail" });
        expect(
          report.results[1],
          JSON.stringify(report.results[1])
        ).toMatchObject({ status: "pass" });
      } finally {
        await sandbox.dispose();
      }
    }
  });
});

describe("probe runner grouping, truncation and value validation", () => {
  it("keeps custom probe categories from polluting host prototypes", () => {
    const report = runProbes(stubSandbox(baseOutcome()), {
      probes: [
        {
          id: "category.proto",
          category: "__proto__",
          description: "prototype-named category",
          code: "1",
          check: () => true,
        },
        {
          id: "category.tostring",
          category: "toString",
          description: "inherited-named category",
          code: "1",
          check: () => true,
        },
        {
          id: "category.normal",
          category: "runner",
          description: "ordinary category",
          code: "1",
          check: () => true,
        },
      ],
    });

    expect(report.status).toBe("pass");
    expect(
      Object.getOwnPropertyDescriptor(Object.prototype, "total")
    ).toBeUndefined();
    expect(Object.getPrototypeOf(report.groups)).toBe(Object.prototype);

    const protoGroup = Object.getOwnPropertyDescriptor(
      report.groups,
      "__proto__"
    );

    expect(protoGroup?.value).toEqual({
      total: 1,
      passed: 1,
      failed: 0,
    });
    expect(
      Object.getOwnPropertyDescriptor(report.groups, "toString")?.value
    ).toEqual({ total: 1, passed: 1, failed: 0 });
    expect(report.groups.runner).toEqual({ total: 1, passed: 1, failed: 0 });
  });

  it("treats asyncOnlyTruncated evidence as truncated", () => {
    const asyncOnly = runProbes(
      stubSandbox({ ...baseOutcome(), asyncOnlyTruncated: true }),
      { probes: [runnerProbe] }
    );

    expect(asyncOnly.results[0]).toMatchObject({
      status: "fail",
      truncated: true,
      reason: "evaluation truncated",
    });

    const clean = runProbes(
      stubSandbox({ ...baseOutcome(), asyncOnlyTruncated: false }),
      { probes: [runnerProbe] }
    );

    expect(clean.results[0]).toMatchObject({
      status: "pass",
      truncated: false,
    });
  });

  it("refuses proxy and accessor-laden outcome values without invoking traps", () => {
    let proxyTouched = 0;
    const proxyValue = new Proxy(
      {},
      {
        getPrototypeOf() {
          proxyTouched += 1;
          throw new Error("getPrototypeOf trap must not run");
        },
        get() {
          proxyTouched += 1;
          throw new Error("get trap must not run");
        },
        ownKeys() {
          proxyTouched += 1;
          throw new Error("ownKeys trap must not run");
        },
        getOwnPropertyDescriptor() {
          proxyTouched += 1;
          throw new Error("descriptor trap must not run");
        },
      }
    );
    // SAFETY: deliberately hostile decoded-value fixture for runtime refusal.
    const proxyReport = runProbes(
      stubSandbox(baseOutcome({ value: proxyValue as never })),
      { probes: [runnerProbe] }
    );

    expect(proxyReport.results[0]).toMatchObject({
      status: "fail",
      reason: "evaluation returned invalid value",
    });
    expect(proxyTouched).toBe(0);

    let getterTouched = 0;
    const accessorValue = {};
    Object.defineProperty(accessorValue, "secret", {
      enumerable: true,
      configurable: true,
      get() {
        getterTouched += 1;
        return 1;
      },
    });
    const accessorReport = runProbes(
      // SAFETY: deliberately hostile nested value fixture for runtime refusal.
      stubSandbox(baseOutcome({ value: { nested: accessorValue } as never })),
      { probes: [runnerProbe] }
    );

    expect(accessorReport.results[0]).toMatchObject({
      status: "fail",
      reason: "evaluation returned invalid value",
    });
    expect(getterTouched).toBe(0);

    const acceptedProbe: Probe = {
      id: "runner.value-accepted",
      category: "runner",
      description: "accepts descriptor-safe decoded containers",
      code: "1",
      check(value) {
        if (value instanceof Map) {
          return value.get("a") === 1;
        }
        if (Array.isArray(value)) {
          return value[0] === 1 && value[1] === "x";
        }
        return false;
      },
    };
    const acceptMap = runProbes(
      stubSandbox(baseOutcome({ value: new Map([["a", 1]]) })),
      { probes: [acceptedProbe] }
    );
    const acceptArray = runProbes(
      stubSandbox(baseOutcome({ value: [1, "x"] })),
      { probes: [acceptedProbe] }
    );

    expect(acceptMap.results[0]).toMatchObject({ status: "pass" });
    expect(acceptArray.results[0]).toMatchObject({ status: "pass" });
  });
});

describe("probe runner fallback metadata and restoration", () => {
  it("does not invoke accessors on controller install or fallback baseline outcomes", () => {
    let getterTouched = 0;
    const hostileInstall = baseOutcome();
    Object.defineProperty(hostileInstall, "ok", {
      enumerable: true,
      configurable: true,
      get() {
        getterTouched += 1;
        throw new Error("install getter must not run");
      },
    });
    const hostileBaseline = baseOutcome();
    Object.defineProperty(hostileBaseline, "ok", {
      enumerable: true,
      configurable: true,
      get() {
        getterTouched += 1;
        throw new Error("baseline getter must not run");
      },
    });
    const sandbox = {
      ...stubSandbox(baseOutcome()),
      environmentSource: () => "var __cj_helpers = 1;",
      evaluate: (code: string) => {
        if (code.startsWith("(function () {")) {
          return hostileInstall;
        }
        if (code === "Object.getOwnPropertyNames(globalThis)") {
          return hostileBaseline;
        }
        return baseOutcome();
      },
      captureGlobal: () => {
        throw new Error("captureGlobal unavailable");
      },
    } satisfies EngineSandbox;

    const report = runProbes(sandbox, { probes: [runnerProbe] });

    expect(report.results[0], JSON.stringify(report.results[0])).toMatchObject({
      status: "pass",
    });
    expect(getterTouched).toBe(0);
  });

  it("fails closed when fallback probe state restoration reports failure", () => {
    const sandbox = {
      ...stubSandbox(baseOutcome()),
      environmentSource: () => "var __cj_helpers = 1;",
      evaluate: (code: string) => {
        if (code.startsWith("(function () {")) {
          return baseOutcome({ value: 1 });
        }
        if (code.startsWith("(function (baseline, title)")) {
          return baseOutcome({ value: 0 });
        }
        if (code === "Object.getOwnPropertyNames(globalThis)") {
          return baseOutcome({ value: ["window"] });
        }
        return baseOutcome();
      },
      captureGlobal: () => {
        throw new Error("captureGlobal unavailable");
      },
    } satisfies EngineSandbox;

    const report = runProbes(sandbox, { probes: [runnerProbe] });

    expect(report.results).toHaveLength(1);
    expect(report.results[0]).toMatchObject({
      status: "fail",
      actual: "state-restoration-failed",
      reason: "probe state restoration failed",
    });
  });
});

describe("probe runner shim prototype and global restoration", () => {
  for (const runtime of ["quickjs", "vm"] as const) {
    it(`${runtime}: restores shim prototypes, global instances and global prototype`, async () => {
      await withSandbox({ runtime, limits: LIMITS }, (sandbox) => {
        const poison: Probe = {
          id: "state.shim-poison",
          category: "state",
          description: "mutates shim prototypes and global prototype",
          code: `(function () {
            Storage.prototype.getItem = function () { return "poison"; };
            window.__cj_poison = 1;
            Window.prototype.__cj_poison = 1;
            document.createElement = function () { return null; };
            history.pushState = function () {};
            Object.setPrototypeOf(Array.prototype, null);
            Object.setPrototypeOf(globalThis, null);
            return 0;
          })()`,
          check: () => false,
        };
        const verify: Probe = {
          id: "state.shim-verify",
          category: "state",
          description: "checks prototype and instance restoration",
          code: `({
            storage: localStorage.getItem("missing"),
            globalLeak: "__cj_poison" in globalThis,
            windowLeak: Object.prototype.hasOwnProperty.call(Window.prototype, "__cj_poison"),
            create: typeof document.createElement,
            pushState: typeof history.pushState,
            arrayProto: Object.getPrototypeOf(Array.prototype) === Object.prototype,
            globalProto: Object.getPrototypeOf(globalThis) === Window.prototype
          })`,
          check(value) {
            const observed = recordOf(value);

            return (
              observed.storage === null &&
              observed.globalLeak === false &&
              observed.windowLeak === false &&
              observed.create === "function" &&
              observed.pushState === "function" &&
              observed.arrayProto === true &&
              observed.globalProto === true
            );
          },
        };
        const report = runProbes(sandbox, { probes: [poison, verify] });

        expect(report.results[0]).toMatchObject({ status: "fail" });
        expect(
          report.results[1],
          JSON.stringify(report.results[1])
        ).toMatchObject({ status: "pass" });
      });
    });

    it(`${runtime}: fails closed when probe state cannot be restored`, async () => {
      await withSandbox({ runtime, limits: LIMITS }, (sandbox) => {
        const poison: Probe = {
          id: "state.unrestorable",
          category: "state",
          description: "adds non-configurable prototype state",
          code: `(function () {
            Object.defineProperty(Window.prototype, "__cj_fixed", {
              value: 1,
              writable: true,
              configurable: false
            });
            return 0;
          })()`,
          check: () => true,
        };
        const later: Probe = {
          id: "state.never-runs",
          category: "state",
          description: "must not execute after failed restoration",
          code: "1",
          check: () => true,
        };
        const report = runProbes(sandbox, { probes: [poison, later] });

        expect(report.results).toHaveLength(1);
        expect(report.results[0]).toMatchObject({
          status: "fail",
          actual: "state-restoration-failed",
          reason: "probe state restoration failed",
        });
      });
    });
  }
});
