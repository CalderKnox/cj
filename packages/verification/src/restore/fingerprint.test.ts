import type {
  ClosedMeasurement,
  ClosedRuntimeOptions,
} from "@cj/engine/closed.js";
import type { DecodedRecord } from "@cj/engine/runtime/serialize.js";
import { createClosedRuntime, verifyEquivalence } from "@cj/restore";
import { describe, expect, it } from "vitest";

async function fingerprint(code: string) {
  const runtime = await createClosedRuntime();

  try {
    return runtime.fingerprint(code);
  } finally {
    await runtime.dispose();
  }
}

describe("restore fingerprint: observable value coverage", () => {
  it("distinguishes Map and Set contents, not just their size", async () => {
    const mapA = await fingerprint("new Map([['a', 1], ['b', 2]])");
    const mapB = await fingerprint("new Map([['a', 1], ['b', 3]])");
    const setA = await fingerprint("new Set([1, 2])");
    const setB = await fingerprint("new Set([2, 1])");

    expect(mapA).not.toBe(mapB);
    expect(setA).not.toBe(setB);
  });

  it("distinguishes undefined / null / NaN / -0", async () => {
    const values = await Promise.all(
      ["undefined", "null", "NaN", "-0"].map((expression) =>
        fingerprint(expression)
      )
    );

    expect(new Set(values).size).toBe(4);
  });

  it("distinguishes primitive throws from Error throws", async () => {
    const primitive = await verifyEquivalence(
      "throw 42",
      'throw new Error("42")'
    );

    const stringPrimitive = await verifyEquivalence(
      "throw 'boom'",
      'throw new Error("boom")'
    );

    expect(primitive.status).toBe("different");
    expect(stringPrimitive.status).toBe("different");
  });

  it("includes the guest error code", async () => {
    const report = await verifyEquivalence(
      'var e = new Error("x"); e.code = "A"; throw e',
      'var e = new Error("x"); e.code = "B"; throw e'
    );

    expect(report.status).toBe("different");
  });

  it("preserves bigint, Date and RegExp values", async () => {
    const bigint = await verifyEquivalence("10n", "10n");
    const date = await verifyEquivalence("new Date(0)", "new Date(0)");
    const regexp = await verifyEquivalence("/a+/g", "/a+/g");
    const differentDate = await verifyEquivalence("new Date(0)", "new Date(1)");

    expect(bigint.status).toBe("equivalent");
    expect(date.status).toBe("equivalent");
    expect(regexp.status).toBe("equivalent");
    expect(differentDate.status).toBe("different");
  });

  it("includes console output and thrown errors", async () => {
    const withLog = await fingerprint('console.log("a"); 1');
    const withoutLog = await fingerprint("1");

    expect(withLog).not.toBe(withoutLog);

    const error = await verifyEquivalence(
      'throw new Error("x")',
      'throw new TypeError("x")'
    );

    expect(error.status).toBe("different");
  });

  it("ignores stack line numbers when comparing errors", async () => {
    const report = await verifyEquivalence(
      'throw new Error("same")',
      '(function () {\n  throw new Error("same");\n})()'
    );

    expect(report.status).toBe("equivalent");
  });

  it("observes microtask effects", async () => {
    const different = await verifyEquivalence(
      'Promise.resolve().then(function () { console.log("A"); }); 0',
      'Promise.resolve().then(function () { console.log("B"); }); 0'
    );

    const same = await verifyEquivalence(
      'Promise.resolve().then(function () { console.log("A"); }); 0',
      'Promise.resolve().then(function () { console.log("A"); }); 0'
    );

    expect(different.status).toBe("different");
    expect(same.status).toBe("equivalent");
  });

  it("observes zero-delay timer callbacks", async () => {
    const report = await verifyEquivalence(
      'setTimeout(function () { console.log("A"); }, 0); 0',
      'setTimeout(function () { console.log("B"); }, 0); 0'
    );

    expect(report.status).toBe("different");
  });

  it("observes post-execution global and storage state", async () => {
    const globals = await verifyEquivalence(
      "globalThis.__cj_probe = 1; void 0",
      "globalThis.__cj_probe = 2; void 0"
    );

    const storage = await verifyEquivalence(
      'localStorage.setItem("k", "A"); void 0',
      'localStorage.setItem("k", "B"); void 0'
    );

    expect(globals.status).toBe("different");
    expect(storage.status).toBe("different");
  });

  it("does not let guest code hide state by tampering with intrinsics", async () => {
    const hidden = await verifyEquivalence(
      "Object.keys = function () { return []; }; globalThis.__p = 1; 0",
      "0"
    );

    const pair = await verifyEquivalence(
      "Object.keys = function () { return []; }; globalThis.__p = 1; 0",
      "Object.keys = function () { return []; }; globalThis.__p = 2; 0"
    );

    const replaced = await verifyEquivalence(
      "globalThis.console = null; 1",
      "1"
    );

    expect(hidden.status).toBe("different");
    expect(pair.status).toBe("different");
    expect(replaced.status).toBe("different");
  });

  it("observes accessor and symbol-keyed global additions", async () => {
    const accessor = await verifyEquivalence(
      'Object.defineProperty(globalThis, "__g", { get: function () { return 1; }, enumerable: true }); 0',
      "0"
    );

    const symbol = await verifyEquivalence(
      'globalThis[Symbol.for("x")] = 1; 0',
      'globalThis[Symbol.for("x")] = 2; 0'
    );

    expect(accessor.status).toBe("different");
    expect(symbol.status).toBe("different");
  });

  it("preserves constructor/__proto__ keys in completion values", async () => {
    const report = await verifyEquivalence(
      "({ constructor: 1 })",
      "({ constructor: 2 })"
    );

    expect(report.status).toBe("different");
  });

  it("observes state mutated by timer-queued microtasks", async () => {
    const report = await verifyEquivalence(
      "setTimeout(function () { Promise.resolve().then(function () { globalThis.__p = 1; }); }, 0); 0",
      "setTimeout(function () { Promise.resolve().then(function () { globalThis.__p = 2; }); }, 0); 0"
    );

    expect(report.status).toBe("different");
  });

  it("observes microtask and timer exceptions", async () => {
    const microtask = await verifyEquivalence(
      'Promise.resolve().then(function () { throw new Error("A"); }); 0',
      'Promise.resolve().then(function () { throw new Error("B"); }); 0'
    );

    const timer = await verifyEquivalence(
      'setTimeout(function () { throw new Error("A"); }, 0); 0',
      'setTimeout(function () { throw new Error("B"); }, 0); 0'
    );

    expect(microtask.status).toBe("different");
    expect(timer.status).toBe("different");
  });

  it("does not treat an interrupted timer as 'no timer'", async () => {
    const report = await verifyEquivalence(
      "setTimeout(function () { while (true) {} }, 0); 0",
      "0",
      { replays: 1, limits: { timeoutMs: 120 } }
    );

    expect(report.status).not.toBe("equivalent");
  });

  it("keeps Map/Date log differences observable", async () => {
    const map = await verifyEquivalence(
      'console.log(new Map([["a", 1]])); 0',
      'console.log(new Map([["b", 2]])); 0'
    );

    const date = await verifyEquivalence(
      "console.log(new Date(0)); 0",
      "console.log(new Date(1000)); 0"
    );

    expect(map.status).toBe("different");
    expect(date.status).toBe("different");
  });
});

describe("fingerprint: virtual timers are drained within a bounded horizon", () => {
  interface TimerSnapshot {
    pendingDelayed: number;
    pendingIntervals: number;
    pendingFrames: number;
    pendingIdleCallbacks: number;
  }

  function numericTimerField(record: DecodedRecord, key: string) {
    const value = record[key];

    if (typeof value !== "number") {
      throw new Error(`expected numeric timer field: ${key}`);
    }

    return value;
  }

  /**
   * 取出计时器快照。封闭运行时把执行后状态序列化为普通对象；
   * 这里校验该形状后返回，避免在每条断言里重复窄化。
   */
  function timerState(measured: ClosedMeasurement) {
    const state = measured.state;

    if (
      state === null ||
      typeof state !== "object" ||
      Array.isArray(state) ||
      state instanceof Date ||
      state instanceof RegExp ||
      state instanceof Map ||
      state instanceof Set ||
      ArrayBuffer.isView(state)
    ) {
      throw new Error("expected a decoded object state with a timer snapshot");
    }

    // SAFETY: the closed-runtime fixture always serializes its timer section
    // as a decoded record with four numeric counters.
    const timer = state.timer as DecodedRecord;
    const snapshot: TimerSnapshot = {
      pendingDelayed: numericTimerField(timer, "pendingDelayed"),
      pendingIntervals: numericTimerField(timer, "pendingIntervals"),
      pendingFrames: numericTimerField(timer, "pendingFrames"),
      pendingIdleCallbacks: numericTimerField(timer, "pendingIdleCallbacks"),
    };

    return snapshot;
  }

  async function measure(code: string, options: ClosedRuntimeOptions = {}) {
    const runtime = await createClosedRuntime(options);

    try {
      return runtime.measure(code);
    } finally {
      await runtime.dispose();
    }
  }

  it("settles a non-zero delay timer within the horizon", async () => {
    const measured = await measure(
      'setTimeout(function () { console.log("A"); }, 50); 0'
    );

    expect(measured.truncated).toBe(false);
    expect(timerState(measured).pendingDelayed).toBe(0);
    expect(measured.result.logs).toEqual([{ level: "log", text: "A" }]);
  });

  it("settles a zero-delay timer without truncation", async () => {
    const measured = await measure(
      'setTimeout(function () { console.log("A"); }, 0); 0'
    );

    expect(measured.truncated).toBe(false);
    expect(timerState(measured).pendingDelayed).toBe(0);
    expect(measured.result.logs).toEqual([{ level: "log", text: "A" }]);
  });

  it("stops counting a non-zero timer once it is cleared", async () => {
    const measured = await measure(
      'var id = setTimeout(function () { console.log("A"); }, 50); clearTimeout(id); 0'
    );

    expect(measured.truncated).toBe(false);
    expect(timerState(measured).pendingDelayed).toBe(0);
  });

  it("marks a pending interval as truncated", async () => {
    const measured = await measure(
      'setInterval(function () { console.log("A"); }, 0); 0'
    );

    expect(measured.truncated).toBe(true);
    expect(timerState(measured).pendingIntervals).toBe(1);
  });

  it("settles an animation frame callback within the horizon", async () => {
    const measured = await measure(
      'requestAnimationFrame(function () { console.log("A"); }); 0'
    );

    expect(measured.truncated).toBe(false);
    expect(timerState(measured).pendingFrames).toBe(0);
    expect(measured.result.logs).toEqual([{ level: "log", text: "A" }]);
  });

  it("settles an idle callback within the horizon", async () => {
    const measured = await measure(
      'requestIdleCallback(function () { console.log("A"); }); 0'
    );

    expect(measured.truncated).toBe(false);
    expect(timerState(measured).pendingIdleCallbacks).toBe(0);
    expect(measured.result.logs).toEqual([{ level: "log", text: "A" }]);
  });

  it("stops counting a cancelled animation frame", async () => {
    const measured = await measure(
      '(function () { var id = requestAnimationFrame(function () { console.log("A"); }); cancelAnimationFrame(id); })(); 0'
    );

    expect(measured.truncated).toBe(false);
    expect(timerState(measured).pendingFrames).toBe(0);
  });

  it("stops counting a cancelled idle callback", async () => {
    const measured = await measure(
      '(function () { var id = requestIdleCallback(function () { console.log("A"); }); cancelIdleCallback(id); })(); 0'
    );

    expect(measured.truncated).toBe(false);
    expect(timerState(measured).pendingIdleCallbacks).toBe(0);
  });

  it("untracks a frame callback once the clock advances to it", async () => {
    const runtime = await createClosedRuntime();

    try {
      runtime.evaluate(
        'requestAnimationFrame(function () { console.log("A"); }); 0'
      );

      expect(runtime.advance(16)).toBe(1);

      const measured = runtime.measure("0");

      expect(timerState(measured).pendingFrames).toBe(0);
      expect(measured.truncated).toBe(false);
      expect(measured.result.logs).toEqual([{ level: "log", text: "A" }]);
    } finally {
      await runtime.dispose();
    }
  });

  it("settles setImmediate at zero delay without truncation", async () => {
    const measured = await measure(
      'setImmediate(function () { console.log("A"); }); 0'
    );

    expect(measured.truncated).toBe(false);
    expect(timerState(measured).pendingDelayed).toBe(0);
    expect(measured.result.logs).toEqual([{ level: "log", text: "A" }]);
  });

  it("ticks an interval until the horizon and leaves it pending", async () => {
    const measured = await measure(
      'setInterval(function () { console.log("A"); }, 100); 0'
    );

    expect(measured.truncated).toBe(true);
    expect(timerState(measured).pendingIntervals).toBe(1);
    expect(measured.result.logs).toHaveLength(10);
  });

  it("honours a smaller maxTimerHorizonMs", async () => {
    const measured = await measure(
      'setTimeout(function () { console.log("A"); }, 50); 0',
      {
        limits: { maxTimerHorizonMs: 10 },
      }
    );

    expect(measured.truncated).toBe(true);
    expect(timerState(measured).pendingDelayed).toBe(1);
    expect(measured.result.logs).toEqual([]);
  });

  it("marks a timer beyond the horizon as truncated", async () => {
    const measured = await measure(
      'setTimeout(function () { console.log("A"); }, 5000); 0'
    );

    expect(measured.truncated).toBe(true);
    expect(timerState(measured).pendingDelayed).toBe(1);
    expect(measured.result.logs).toEqual([]);
  });

  it("marks a callback-budget overflow as truncated", async () => {
    const measured = await measure(
      'setTimeout(function () { console.log("A"); }, 10); setTimeout(function () { console.log("B"); }, 20); setTimeout(function () { console.log("C"); }, 30); 0',
      { limits: { maxTimerCallbacks: 2 } }
    );

    expect(measured.truncated).toBe(true);
    expect(measured.result.logs).toEqual([
      { level: "log", text: "A" },
      { level: "log", text: "B" },
    ]);
    expect(timerState(measured).pendingDelayed).toBe(1);
  });

  it("truncates a self-rescheduling zero-delay timer after the callback budget", async () => {
    const measured = await measure(
      "(function again() { setTimeout(again, 0); })(); 0"
    );

    expect(measured.truncated).toBe(true);
  });

  it("marks an unavailable state snapshot as truncated", async () => {
    const runtime = await createClosedRuntime();
    await runtime.dispose();

    const measured = runtime.measure("1");

    expect(measured.state).toBeNull();
    expect(measured.truncated).toBe(true);
  });
});

describe("restore fingerprint: fail-closed observation", () => {
  it("marks an engine-refused oversized source as truncated, not equivalent", async () => {
    const left = `var x = 1;${" ".repeat(200)}`;
    const right = `var x = 2;${" ".repeat(200)}`;

    const report = await verifyEquivalence(left, right, {
      replays: 1,
      limits: { maxSourceLength: 50 },
    });

    expect(report.status).toBe("inconclusive");
    expect(report.original.truncated || report.restored.truncated).toBe(true);
  });

  it("removes the snapshot bootstrap hook from the guest global object", async () => {
    const runtime = await createClosedRuntime();

    try {
      const result = runtime.evaluate(
        'Object.getOwnPropertyNames(globalThis).filter(function (name) { return name.indexOf("__cj") === 0; })'
      );

      expect(result.value).toEqual([]);
      expect(runtime.snapshotCaptured).toBe(true);
    } finally {
      await runtime.dispose();
    }
  });

  it("normalizes timer wrapper source and arity", async () => {
    const runtime = await createClosedRuntime();

    try {
      const source = runtime.evaluate("setTimeout.toString()").value;
      const length = runtime.evaluate("setTimeout.length").value;

      expect(source).toBe("function setTimeout() { [native code] }");
      expect(length).toBe(0);
    } finally {
      await runtime.dispose();
    }
  });

  it("parses local date strings with the configured offset, not the host TZ", async () => {
    const runtime = await createClosedRuntime();

    try {
      // SAFETY: `getTimezoneOffset()` always returns a number.
      const offset = runtime.evaluate("new Date(0).getTimezoneOffset()")
        .value as number;
      const parsed = runtime.evaluate(
        'Date.parse("Nov 14, 2023 12:00:00")'
      ).value;
      const constructed = runtime.evaluate(
        'new Date("Nov 14, 2023 12:00:00").getTime()'
      ).value;

      expect(parsed).toBe(Date.UTC(2023, 10, 14, 12, 0, 0) + offset * 60_000);
      expect(constructed).toBe(parsed);
    } finally {
      await runtime.dispose();
    }
  });
});
