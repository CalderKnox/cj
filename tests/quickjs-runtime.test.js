import fs from "node:fs";

import { describe, expect, it } from "vitest";

import { createQuickJSSandbox } from "../src/engine/quickjs-sandbox.js";
import { createQuickJSVM, loadQuickJSWasm } from "../src/utils/quickjs-wasi.js";

describe("quickjs-wasi runtime", () => {
  it("replaces quickjs-emscripten in package metadata", () => {
    const packageJson = JSON.parse(
      fs.readFileSync(new URL("../package.json", import.meta.url), "utf-8")
    );

    expect(packageJson.devDependencies["quickjs-wasi"]).toBeDefined();
    expect(packageJson.devDependencies["quickjs-emscripten"]).toBeUndefined();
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
