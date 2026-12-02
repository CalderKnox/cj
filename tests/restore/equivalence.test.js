import { describe, expect, it } from "vitest";

import { verifyEquivalence } from "../../src/restore/index.js";

describe("closed-runtime equivalence", () => {
  it("treats different spellings of the same value as equivalent", async () => {
    const report = await verifyEquivalence("1 + 1", "2");

    expect(report.status).toBe("equivalent");
    expect(report.runtime.runtime).toBe("quickjs");
    expect(report.runtime.isolation).toBe("strong");
    expect(report.evidenceHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("detects different completion values", async () => {
    const report = await verifyEquivalence("1", "2");
    expect(report.status).toBe("different");
  });

  it("compares thrown exceptions by name and message", async () => {
    const same = await verifyEquivalence(
      'throw new Error("boom")',
      '(function () { throw new Error("boom"); })()'
    );

    expect(same.status).toBe("equivalent");

    const different = await verifyEquivalence(
      'throw new Error("boom")',
      'throw new TypeError("boom")'
    );

    expect(different.status).toBe("different");
  });

  it("makes Math.random deterministic inside the sealed runtime", async () => {
    const report = await verifyEquivalence("Math.random()", "Math.random()");
    expect(report.status).toBe("equivalent");
  });

  it("includes replay stability in the verdict", async () => {
    const report = await verifyEquivalence("Date.now()", "Date.now()", {
      replays: 3,
    });

    expect(report.replays).toBe(3);
    expect(report.original.stable).toBe(true);
    expect(report.restored.stable).toBe(true);
    expect(report.status).toBe("equivalent");
    expect(report.stabilityChecked).toBe(true);
    expect(report.configMatch).toBe(true);
  });

  it("returns inconclusive when observation was truncated", async () => {
    const base = "Array.from({ length: 1200 }, function (_, i) { return i; })";

    const changed =
      "Array.from({ length: 1200 }, function (_, i) { return i === 1100 ? -1 : i; })";

    const report = await verifyEquivalence(base, changed, { replays: 1 });

    expect(report.status).toBe("inconclusive");
    expect(report.original.truncated || report.restored.truncated).toBe(true);
  });

  it("does not let a guest-thrown 'interrupted' masquerade as a timeout", async () => {
    const report = await verifyEquivalence(
      'throw new InternalError("interrupted")',
      "while (true) {}",
      { replays: 1, limits: { timeoutMs: 120 } }
    );

    expect(report.status).not.toBe("equivalent");
  });
});

describe("R4 equivalence: truncated observations are never equivalent", () => {
  it("marks a synchronous timeout as inconclusive", async () => {
    const report = await verifyEquivalence(
      "while (true) {}",
      "while (true) {}",
      {
        replays: 1,
        limits: { timeoutMs: 120 },
      }
    );

    expect(report.status).toBe("inconclusive");
    expect(report.original.truncated).toBe(true);
    expect(report.restored.truncated).toBe(true);
    expect(report.status).not.toBe("equivalent");
  });

  it("marks a timeout inside a timer callback as inconclusive", async () => {
    const code = "setTimeout(function () { while (true) {} }, 0); 0";

    const report = await verifyEquivalence(code, code, {
      replays: 1,
      limits: { timeoutMs: 120 },
    });

    expect(report.status).toBe("inconclusive");
    expect(report.original.truncated).toBe(true);
  });

  it("marks dropped logs as inconclusive", async () => {
    const report = await verifyEquivalence(
      "for (var i = 0; i < 12; i++) console.log(i); 0",
      "for (var i = 0; i < 12; i++) console.log(i + 100); 0",
      { replays: 1, limits: { maxLogEntries: 5 } }
    );

    expect(report.status).toBe("inconclusive");
    expect(report.original.truncated).toBe(true);
  });

  it("marks a truncated state snapshot as inconclusive", async () => {
    const deep = "globalThis.__deep = {a:{b:{c:{d:{e:{f:{g:{h:{i:1}}}}}}}}}; 0";

    const deeper =
      "globalThis.__deep = {a:{b:{c:{d:{e:{f:{g:{h:{i:2}}}}}}}}}; 0";

    const report = await verifyEquivalence(deep, deeper, { replays: 1 });

    expect(report.status).toBe("inconclusive");
    expect(report.original.truncated).toBe(true);
  });

  it("observes non-zero delay timers within the horizon", async () => {
    const different = await verifyEquivalence(
      'setTimeout(function () { console.log("A"); }, 100); 0',
      'setTimeout(function () { console.log("B"); }, 100); 0',
      { replays: 1 }
    );

    const same = await verifyEquivalence(
      'setTimeout(function () { console.log("A"); }, 100); 0',
      'setTimeout(function () { console.log("A"); }, 100); 0',
      { replays: 1 }
    );

    expect(different.status).toBe("different");
    expect(different.original.truncated).toBe(false);
    expect(different.restored.truncated).toBe(false);
    expect(same.status).toBe("equivalent");
  });

  it("ticks intervals within the horizon but stays inconclusive", async () => {
    const report = await verifyEquivalence(
      'setInterval(function () { console.log("A"); }, 100); 0',
      'setInterval(function () { console.log("B"); }, 100); 0',
      { replays: 1 }
    );

    expect(report.status).toBe("inconclusive");
    expect(report.original.truncated).toBe(true);
    expect(report.restored.truncated).toBe(true);
  });

  it("observes animation frame callbacks within the horizon", async () => {
    const report = await verifyEquivalence(
      'requestAnimationFrame(function () { console.log("A"); }); 0',
      'requestAnimationFrame(function () { console.log("B"); }); 0',
      { replays: 1 }
    );

    expect(report.status).toBe("different");
    expect(report.original.truncated).toBe(false);
    expect(report.restored.truncated).toBe(false);
  });

  it("observes idle callbacks within the horizon", async () => {
    const report = await verifyEquivalence(
      'requestIdleCallback(function () { console.log("A"); }); 0',
      'requestIdleCallback(function () { console.log("B"); }); 0',
      { replays: 1 }
    );

    expect(report.status).toBe("different");
    expect(report.original.truncated).toBe(false);
    expect(report.restored.truncated).toBe(false);
  });

  it("marks timers beyond the horizon as inconclusive", async () => {
    const report = await verifyEquivalence(
      'setTimeout(function () { console.log("A"); }, 5000); 0',
      'setTimeout(function () { console.log("B"); }, 5000); 0',
      { replays: 1 }
    );

    expect(report.status).toBe("inconclusive");
    expect(report.original.truncated).toBe(true);
    expect(report.restored.truncated).toBe(true);
  });

  it("marks a callback-budget overflow as inconclusive", async () => {
    const report = await verifyEquivalence(
      'setTimeout(function () { console.log("A"); }, 10); setTimeout(function () { console.log("B"); }, 20); setTimeout(function () { console.log("C"); }, 30); 0',
      'setTimeout(function () { console.log("A"); }, 10); setTimeout(function () { console.log("B"); }, 20); setTimeout(function () { console.log("C"); }, 30); 0',
      { replays: 1, limits: { maxTimerCallbacks: 2 } }
    );

    expect(report.status).toBe("inconclusive");
    expect(report.original.truncated).toBe(true);
  });

  it("replays drained delayed timers deterministically", async () => {
    const code =
      'setTimeout(function () { console.log("A" + Math.random()); }, 50); 0';

    const report = await verifyEquivalence(code, code, { replays: 3 });

    expect(report.status).toBe("equivalent");
    expect(report.original.stable).toBe(true);
    expect(report.restored.stable).toBe(true);
    expect(report.original.truncated).toBe(false);
  });

  it("compares exceptions thrown from drained callbacks", async () => {
    const different = await verifyEquivalence(
      'setTimeout(function () { throw new Error("A"); }, 50); 0',
      'setTimeout(function () { throw new Error("B"); }, 50); 0',
      { replays: 1 }
    );

    const same = await verifyEquivalence(
      'setTimeout(function () { throw new Error("A"); }, 50); 0',
      'setTimeout(function () { throw new Error("A"); }, 50); 0',
      { replays: 1 }
    );

    expect(different.status).toBe("different");
    expect(same.status).toBe("equivalent");
  });

  it("treats a cancelled animation frame as equivalent", async () => {
    const report = await verifyEquivalence(
      '(function () { var id = requestAnimationFrame(function () { console.log("A"); }); cancelAnimationFrame(id); })(); 0',
      '(function () { var id = requestAnimationFrame(function () { console.log("B"); }); cancelAnimationFrame(id); })(); 0',
      { replays: 1 }
    );

    expect(report.status).toBe("equivalent");
    expect(report.original.truncated).toBe(false);
    expect(report.restored.truncated).toBe(false);
  });

  it("treats a cancelled idle callback as equivalent", async () => {
    const report = await verifyEquivalence(
      '(function () { var id = requestIdleCallback(function () { console.log("A"); }); cancelIdleCallback(id); })(); 0',
      '(function () { var id = requestIdleCallback(function () { console.log("B"); }); cancelIdleCallback(id); })(); 0',
      { replays: 1 }
    );

    expect(report.status).toBe("equivalent");
    expect(report.original.truncated).toBe(false);
  });

  it("keeps settled setImmediate observable without truncation", async () => {
    const same = await verifyEquivalence(
      'setImmediate(function () { console.log("A"); }); 0',
      'setImmediate(function () { console.log("A"); }); 0',
      { replays: 1 }
    );

    const different = await verifyEquivalence(
      'setImmediate(function () { console.log("A"); }); 0',
      'setImmediate(function () { console.log("B"); }); 0',
      { replays: 1 }
    );

    expect(same.status).toBe("equivalent");
    expect(same.original.truncated).toBe(false);
    expect(different.status).toBe("different");
  });

  it("marks a self-rescheduling timer that exceeds the callback budget as inconclusive", async () => {
    const report = await verifyEquivalence(
      "(function again() { setTimeout(again, 0); })(); 0",
      "0",
      { replays: 1 }
    );

    expect(report.status).toBe("inconclusive");
    expect(report.original.truncated).toBe(true);
  });

  it("keeps settled zero-delay timers observable", async () => {
    const report = await verifyEquivalence(
      'setTimeout(function () { console.log("A"); }, 0); 0',
      'setTimeout(function () { console.log("B"); }, 0); 0',
      { replays: 1 }
    );

    expect(report.status).toBe("different");
    expect(report.original.truncated).toBe(false);
  });

  it("surfaces timer callback exceptions through the fingerprint", async () => {
    const different = await verifyEquivalence(
      'setTimeout(function () { throw new Error("A"); }, 0); 0',
      'setTimeout(function () { throw new Error("B"); }, 0); 0',
      { replays: 1 }
    );

    const same = await verifyEquivalence(
      'setTimeout(function () { throw new Error("A"); }, 0); 0',
      'setTimeout(function () { throw new Error("A"); }, 0); 0',
      { replays: 1 }
    );

    expect(different.status).toBe("different");
    expect(same.status).toBe("equivalent");
  });

  it("declares which timer classes are observed", async () => {
    const report = await verifyEquivalence("0", "0", { replays: 1 });
    expect(report.observable.timers).toMatch(/bounded-virtual-drain/);
    expect(report.observable.timers).toMatch(/beyond-horizon/);
  });
});
