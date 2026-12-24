import type {
  DecodedRecord,
  DecodedValue,
} from "@cj/engine/runtime/serialize.js";
import { createClosedRuntime, replayProgram } from "@cj/restore";
import { describe, expect, it } from "vitest";

/** 读取封闭运行时序列化后的普通对象。 */
function decodeRecord(value: DecodedValue) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    value instanceof Date ||
    value instanceof RegExp ||
    value instanceof Map ||
    value instanceof Set ||
    ArrayBuffer.isView(value)
  ) {
    throw new Error("expected a decoded object state");
  }

  const record: DecodedRecord = value;

  return record;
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

const OBSERVABLE = `(function () {
  var log = [];
  log.push(String(Math.random()));
  log.push(String(Date.now()));
  log.push(String(performance.now()));
  return log.join("|");
})()`;

describe("closed runtime: fixed randomness, time and clock", () => {
  it("gives identical fingerprints for the same seal", async () => {
    const first = await createClosedRuntime();
    const second = await createClosedRuntime();

    try {
      expect(first.runtime).toBe("quickjs");
      expect(first.configHash).toBe(second.configHash);
      expect(first.environmentHash).toBe(second.environmentHash);
      expect(first.fingerprint(OBSERVABLE)).toBe(
        second.fingerprint(OBSERVABLE)
      );
    } finally {
      await first.dispose();
      await second.dispose();
    }
  });

  it("changes random-dependent behavior when the seed changes", async () => {
    const left = await replayProgram("Math.random()", { seed: 1, replays: 1 });
    const right = await replayProgram("Math.random()", { seed: 2, replays: 1 });

    expect(left.runtime.seed).not.toBe(right.runtime.seed);
    expect(left.fingerprints[0]).not.toBe(right.fingerprints[0]);
  });

  it("replays the same program to the same fingerprint", async () => {
    const report = await replayProgram(OBSERVABLE, { replays: 3 });

    expect(report.stable).toBe(true);
    expect(new Set(report.fingerprints).size).toBe(1);
    expect(report.fingerprints).toHaveLength(3);
  });

  it("rejects a real clock", async () => {
    await expect(
      createClosedRuntime({ clock: { mode: "real" } })
    ).rejects.toThrow(/virtual/);
  });

  it("rejects non-deterministic random overrides", async () => {
    await expect(
      createClosedRuntime({ overrides: { random: { deterministic: false } } })
    ).rejects.toThrow(/deterministic/);
  });

  it("rejects the weak vm runtime in restoreProgram", async () => {
    const { restoreProgram } = await import("@cj/restore");

    await expect(restoreProgram("1", { runtime: "vm" })).rejects.toThrow(
      /quickjs/
    );
  });

  it("validates the replay count", async () => {
    await expect(replayProgram("1", { replays: 0 })).rejects.toThrow(
      /positive integer/
    );
  });
});

const ENTROPY_PROGRAM = `(function () {
  var bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return {
    math: Math.random(),
    bytes: Array.prototype.slice.call(bytes),
    uuid: crypto.randomUUID(),
    date: Date.now(),
    perf: performance.now(),
  };
})()`;

describe("R1 closed runtime: seed drives Math.random and crypto entropy", () => {
  it("reproduces the same entropy fingerprint for the same seed", async () => {
    const first = await createClosedRuntime({ seed: "alpha" });
    const second = await createClosedRuntime({ seed: "alpha" });

    try {
      expect(first.fingerprint(ENTROPY_PROGRAM)).toBe(
        second.fingerprint(ENTROPY_PROGRAM)
      );
    } finally {
      await first.dispose();
      await second.dispose();
    }
  });

  it("changes Math.random, getRandomValues and randomUUID when the seed changes", async () => {
    const left = await createClosedRuntime({ seed: 1 });
    const right = await createClosedRuntime({ seed: 2 });

    try {
      const leftValue = decodeRecord(left.evaluate(ENTROPY_PROGRAM).value);
      const rightValue = decodeRecord(right.evaluate(ENTROPY_PROGRAM).value);

      // 时钟部分不依赖 seed；三段随机流必须全部被 seed 驱动，而不是装饰。
      expect(leftValue.date).toBe(rightValue.date);
      expect(leftValue.perf).toBe(rightValue.perf);
      expect(leftValue.math).not.toBe(rightValue.math);
      expect(leftValue.bytes).not.toEqual(rightValue.bytes);
      expect(leftValue.uuid).not.toBe(rightValue.uuid);
      expect(left.fingerprint(ENTROPY_PROGRAM)).not.toBe(
        right.fingerprint(ENTROPY_PROGRAM)
      );
    } finally {
      await left.dispose();
      await right.dispose();
    }
  });
});

describe("R1 closed runtime: virtual clock", () => {
  const CLOCK_START = 1_700_000_000_123;

  it("freezes Date.now and performance.now during one synchronous evaluation", async () => {
    const runtime = await createClosedRuntime({
      clock: { startEpochMs: CLOCK_START, performanceOriginMs: CLOCK_START },
    });

    try {
      const reads = runtime.evaluate(
        "[Date.now(), Date.now(), performance.now(), performance.now()]"
      ).value;

      expect(reads).toEqual([CLOCK_START, CLOCK_START, 0, 0]);
    } finally {
      await runtime.dispose();
    }
  });

  it("moves both clocks by exactly the advanced delta", async () => {
    const runtime = await createClosedRuntime({
      clock: { startEpochMs: CLOCK_START, performanceOriginMs: CLOCK_START },
    });

    try {
      const before = clockPair(
        runtime.evaluate("[Date.now(), performance.now()]").value
      );

      expect(runtime.advance(250)).toBe(0);

      const after = clockPair(
        runtime.evaluate("[Date.now(), performance.now()]").value
      );

      expect(after[0] - before[0]).toBe(250);
      expect(after[1] - before[1]).toBe(250);
      expect(runtime.now()).toBe(CLOCK_START + 250);
    } finally {
      await runtime.dispose();
    }
  });

  it("gives deterministic clock reads across independent runtimes", async () => {
    const clock = {
      startEpochMs: CLOCK_START,
      performanceOriginMs: CLOCK_START,
    };

    const first = await createClosedRuntime({ clock });
    const second = await createClosedRuntime({ clock });

    try {
      const code = "[Date.now(), performance.now(), new Date().getTime()]";

      expect(first.evaluate(code).value).toEqual(second.evaluate(code).value);
    } finally {
      await first.dispose();
      await second.dispose();
    }
  });
});

describe("R1 closed runtime: fail-closed overrides", () => {
  it("rejects a real clock supplied through overrides", async () => {
    await expect(
      createClosedRuntime({ overrides: { clock: { mode: "real" } } })
    ).rejects.toThrow(/virtual/);
  });

  it("rejects non-deterministic random supplied through overrides", async () => {
    await expect(
      createClosedRuntime({ overrides: { random: { deterministic: false } } })
    ).rejects.toThrow(/deterministic/);
  });
});

describe("closed runtime: host isolation", () => {
  it("does not let guest writes reach the host realm", async () => {
    const original = getGlobal("__cj_host_probe");
    setGlobal("__cj_host_probe", "host");

    const runtime = await createClosedRuntime();

    try {
      const probe = runtime.evaluate(`({
        host: typeof __cj_host_probe,
        guest: (globalThis.__cj_guest_probe = 1),
      })`);
      const probeValue = decodeRecord(probe.value);

      expect(probeValue.host).toBe("undefined");
      expect(probeValue.guest).toBe(1);
      expect(getGlobal("__cj_host_probe")).toBe("host");
      expect(getGlobal("__cj_guest_probe")).toBeUndefined();
      expect(Reflect.get({}, "__cj_guest_probe")).toBeUndefined();
    } finally {
      await runtime.dispose();

      if (original === undefined) {
        deleteGlobal("__cj_host_probe");
      } else {
        Reflect.set(globalThis, "__cj_host_probe", original);
      }
    }
  });

  it("crosses the boundary only as serialized data", async () => {
    const runtime = await createClosedRuntime();

    try {
      const guestFunction = runtime.evaluate(
        "(function secret() { return 1; })"
      ).value;

      expect(guestFunction).toBeTypeOf("object");
      expect(guestFunction).toEqual({
        $type: "function",
        name: "secret",
        length: 0,
      });
      expect(decodeRecord(guestFunction).call).toBeUndefined();
    } finally {
      await runtime.dispose();
    }
  });
});

describe("R1 closed runtime: bounded timer horizon", () => {
  it("binds maxTimerHorizonMs into configHash", async () => {
    const short = await createClosedRuntime({
      limits: { maxTimerHorizonMs: 10 },
    });

    const long = await createClosedRuntime({
      limits: { maxTimerHorizonMs: 100 },
    });

    try {
      expect(short.configHash).not.toBe(long.configHash);
    } finally {
      await short.dispose();
      await long.dispose();
    }
  });

  it("replays drained delayed timers deterministically", async () => {
    const report = await replayProgram(
      "setTimeout(function () { console.log(String(Math.random())); }, 25); 0",
      { replays: 3 }
    );

    expect(report.stable).toBe(true);
    expect(report.truncated).toBe(false);
  });
});

describe("closed runtime: method binding", () => {
  it("allows fingerprint and measure to be destructured", async () => {
    const runtime = await createClosedRuntime();

    try {
      const { fingerprint, measure } = runtime;

      expect(fingerprint("1")).toMatch(/^[0-9a-f]{64}$/);
      expect(measure("1").truncated).toBe(false);
    } finally {
      await runtime.dispose();
    }
  });
});
