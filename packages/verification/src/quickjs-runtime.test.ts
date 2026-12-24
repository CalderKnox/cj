import fs from "node:fs";
import process from "node:process";

import { createQuickJSSandbox } from "@cj/engine/quickjs-sandbox.js";
import { createQuickJSVM, loadQuickJSWasm } from "@cj/engine/quickjs-wasi.js";
import { describe, expect, it } from "vitest";

describe("quickjs-wasi runtime", () => {
  it("replaces quickjs-emscripten in package metadata", () => {
    const readManifest = (path: string) =>
      JSON.parse(fs.readFileSync(new URL(path, import.meta.url), "utf-8"));
    const engine = readManifest("../../../packages/engine/package.json");
    const cli = readManifest("../../../packages/cj/package.json");
    const root = readManifest("../../../package.json");

    expect(engine.dependencies["quickjs-wasi"]).toBeDefined();
    expect(cli.dependencies["quickjs-wasi"]).toBeDefined();
    expect(root.dependencies?.["quickjs-emscripten"]).toBeUndefined();
    expect(root.devDependencies["quickjs-emscripten"]).toBeUndefined();
  });

  it("compiles the WASM module once and reuses it", async () => {
    const first = await loadQuickJSWasm();
    const second = await loadQuickJSWasm();

    expect(first).toBeInstanceOf(WebAssembly.Module);
    expect(second).toBe(first);
  });

  it("creates isolated VMs", async () => {
    const a = await createQuickJSVM();
    const b = await createQuickJSVM();

    try {
      a.evalCode("globalThis.shared = 'a'").dispose();
      const result = b.evalCode("typeof globalThis.shared").toString();

      expect(result).toBe("undefined");
    } finally {
      a.dispose();
      b.dispose();
    }
  });
});

describe("quickjs-wasi decoder sandbox", () => {
  it("executes prepared sources synchronously", async () => {
    const sandbox = await createQuickJSSandbox({ timeoutMs: 500 });
    await sandbox.prepare([
      'atob("aGVsbG8=")',
      "1 + 1",
      "({ a: 1 })",
      "while (true) {}",
    ]);

    expect(sandbox.evaluate('atob("aGVsbG8=")')).toEqual({
      ok: true,
      value: "hello",
    });
    expect(sandbox.evaluate("1 + 1")).toEqual({ ok: true, value: 2 });
    expect(sandbox.evaluate("({ a: 1 })").ok).toBe(false);
    expect(sandbox.evaluate("while (true) {}").ok).toBe(false);
  });

  it("refuses to evaluate sources that were not prepared", async () => {
    const sandbox = await createQuickJSSandbox();

    expect(sandbox.evaluate("1 + 1")).toMatchObject({
      ok: false,
      error: { name: "SandboxError", message: "sandbox result not prepared" },
    });
  });

  it("enforces the source-length limit", async () => {
    const sandbox = await createQuickJSSandbox({ maxSourceLength: 4 });
    await sandbox.prepare(["1 + 1 + 1"]);

    expect(sandbox.evaluate("1 + 1 + 1").ok).toBe(false);
  });

  it("accepts deterministic sources after a double replay", async () => {
    const sandbox = await createQuickJSSandbox({ timeoutMs: 500 });
    await sandbox.prepareReplays(["1 + 1", 'atob("aGVsbG8=")']);

    expect(sandbox.evaluate("1 + 1")).toEqual({ ok: true, value: 2 });
    expect(sandbox.evaluate('atob("aGVsbG8=")')).toEqual({
      ok: true,
      value: "hello",
    });
  });

  it("rejects nondeterministic replay results", async () => {
    const sandbox = await createQuickJSSandbox({ timeoutMs: 500 });
    const source =
      "var t = Date.now(); while (Date.now() - t < 10) {} Date.now()";
    await sandbox.prepareReplays([source]);

    expect(sandbox.evaluate(source)).toMatchObject({
      ok: false,
      error: { message: "nondeterministic replay" },
    });
  });

  it("enforces replay source-length and execution budgets", async () => {
    const short = await createQuickJSSandbox({ maxReplaySourceLength: 4 });
    await short.prepareReplays(["1 + 1 + 1"]);

    expect(short.evaluate("1 + 1 + 1").ok).toBe(false);

    const budget = await createQuickJSSandbox({ maxReplayExecutions: 1 });
    await budget.prepareReplays(["1 + 1"]);

    expect(budget.evaluate("1 + 1")).toMatchObject({
      ok: false,
      error: { message: "replay execution budget exceeded" },
    });
  });
});

describe("quickjs decoder sandbox execution stats", () => {
  it("reports direct, replay and double-run counters", async () => {
    const sandbox = await createQuickJSSandbox({ timeoutMs: 500 });
    await sandbox.prepare(["1 + 1"]);
    await sandbox.prepareReplays(["2 + 2"]);

    const stats = sandbox.stats();

    expect(stats.direct).toMatchObject({
      sources: 1,
      executions: 1,
      failed: 0,
    });
    expect(stats.replay).toMatchObject({
      sources: 1,
      executions: 2,
      failed: 0,
      refused: 0,
    });
    expect(stats.doubleRun).toMatchObject({
      checked: 1,
      agreed: 1,
      mismatched: 0,
      failed: 0,
    });
    expect(stats.limits.maxReplayExecutions).toBeGreaterThan(0);
  });
});

describe("quickjs decoder sandbox double-run direct sources", () => {
  it("executes deterministic direct sources twice and agrees", async () => {
    const sandbox = await createQuickJSSandbox({
      timeoutMs: 500,
      doubleRunDirect: true,
    });
    await sandbox.prepare(["1 + 1"]);

    expect(sandbox.evaluate("1 + 1")).toEqual({ ok: true, value: 2 });

    const stats = sandbox.stats();

    expect(stats.direct.executions).toBe(2);
    expect(stats.doubleRun).toMatchObject({
      checked: 1,
      agreed: 1,
      mismatched: 0,
      failed: 0,
    });
    expect(stats.limits.doubleRunDirect).toBe(true);
  });

  it("rejects nondeterministic direct sources", async () => {
    const sandbox = await createQuickJSSandbox({
      timeoutMs: 500,
      doubleRunDirect: true,
    });
    const source =
      "var t = Date.now(); while (Date.now() - t < 10) {} Date.now()";
    await sandbox.prepare([source]);

    expect(sandbox.evaluate(source)).toMatchObject({
      ok: false,
      error: { message: "nondeterministic direct decoder" },
    });
    expect(sandbox.stats().doubleRun.mismatched).toBe(1);
  });

  it("decodes local Date values in host-independent UTC", async () => {
    const savedTimezone = process.env.TZ;

    try {
      process.env.TZ = "America/New_York";
      const western = await createQuickJSSandbox({ timeoutMs: 500 });
      const offsetSource = "new Date(0).getTimezoneOffset()";

      await western.prepare([offsetSource]);

      expect(western.evaluate(offsetSource)).toEqual({ ok: true, value: 0 });

      process.env.TZ = "Asia/Tokyo";
      const eastern = await createQuickJSSandbox({ timeoutMs: 500 });
      const localSource = "new Date(0).getHours()";

      await eastern.prepare([offsetSource, localSource]);

      expect(eastern.evaluate(offsetSource)).toEqual({ ok: true, value: 0 });
      expect(eastern.evaluate(localSource)).toEqual({ ok: true, value: 0 });
    } finally {
      if (savedTimezone === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = savedTimezone;
      }
    }
  });
});
