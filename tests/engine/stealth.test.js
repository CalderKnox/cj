import { describe, expect, it } from "vitest";

import { createSandbox, runProbes } from "../../src/engine/index.js";
import { createQuickJSSandbox } from "../../src/engine/quickjs-sandbox.js";

describe("traceless browser surface", () => {
  it("removes interpreter-only globals and V8 host error APIs", async () => {
    const quickjs = await createSandbox({ runtime: "quickjs" });
    const vm = await createSandbox({ runtime: "vm" });

    try {
      const code =
        "({ internal: typeof InternalError, suppressed: typeof SuppressedError, disposable: typeof DisposableStack, float16: typeof Float16Array, iterator: typeof Iterator, sab: typeof SharedArrayBuffer, atomics: typeof Atomics, intl: typeof Intl, wasm: typeof WebAssembly, capture: typeof Error.captureStackTrace, prepare: typeof Error.prepareStackTrace })";

      expect(quickjs.evaluate(code).value).toEqual({
        internal: "undefined",
        suppressed: "undefined",
        disposable: "undefined",
        float16: "undefined",
        iterator: "undefined",
        sab: "undefined",
        atomics: "undefined",
        intl: "object",
        wasm: "object",
        capture: "undefined",
        prepare: "undefined",
      });

      // vm 为过滤宿主栈帧保留 prepareStackTrace；captureStackTrace 仍被移除。
      expect(vm.evaluate(code).value).toMatchObject({
        capture: "undefined",
        prepare: "function",
        intl: "object",
        wasm: "object",
      });
    } finally {
      await quickjs.dispose();
      await vm.dispose();
    }
  });

  it("normalizes native function source to the V8 single-line form", async () => {
    const sandbox = await createSandbox({ runtime: "quickjs" });

    try {
      const result = sandbox.evaluate(
        "[Function.prototype.toString.call(Object), Function.prototype.toString.call(Array.prototype.push), (function f() {}).bind(null).toString()]"
      );

      expect(result.value).toEqual([
        "function Object() { [native code] }",
        "function push() { [native code] }",
        "function () { [native code] }",
      ]);
    } finally {
      await sandbox.dispose();
    }
  });

  it("emits V8-shaped stacks without host or interpreter traces", async () => {
    const sandbox = await createSandbox({ runtime: "quickjs" });

    try {
      const result = sandbox.evaluate(
        '(function probeStack() { try { throw new Error("probe"); } catch (error) { return error.stack; } })()'
      );

      expect(result.value).toMatch(/^Error: probe\n/);
      expect(result.value).toContain(
        "    at probeStack (https://example.com/:1:"
      );
      expect(result.value).not.toMatch(
        /bundle\.js|quickjs|cj-engine|node:|file:|\/Users\/|\/home\/|internal\//i
      );
    } finally {
      await sandbox.dispose();
    }
  });

  it("exposes deterministic Intl output aligned with the configured timezone", async () => {
    const sandbox = await createSandbox({ runtime: "quickjs" });

    try {
      const result = sandbox.evaluate(
        "({ tag: Object.prototype.toString.call(Intl), number: new Intl.NumberFormat().format(1234.5), date: new Intl.DateTimeFormat().format(new Date(0)), zone: new Intl.DateTimeFormat().resolvedOptions().timeZone, local: new Date(0).toString() })"
      );

      expect(result.value.tag).toBe("[object Intl]");
      expect(result.value.number).toBe("1,234.5");
      expect(result.value.date).toBe("12/31/1969");
      expect(result.value.zone).toBe("America/Los_Angeles");
      expect(result.value.local).toContain("GMT-0800");
      expect(result.value.local).toContain("Pacific Standard Time");
    } finally {
      await sandbox.dispose();
    }
  });

  it("keeps navigator property presence profile-specific", async () => {
    const chrome = await createSandbox({
      runtime: "quickjs",
      profile: "chrome-120-macos",
    });
    const firefox = await createSandbox({
      runtime: "quickjs",
      profile: "firefox-121-windows",
    });
    const safari = await createSandbox({
      runtime: "quickjs",
      profile: "safari-17-macos",
    });

    const code =
      '({ oscpu: "oscpu" in navigator, deviceMemory: "deviceMemory" in navigator, uad: "userAgentData" in navigator, connection: "connection" in navigator, pdf: "pdfViewerEnabled" in navigator, chrome: typeof chrome, safari: typeof safari, frozen: Object.isFrozen(navigator.languages) })';

    try {
      expect(chrome.evaluate(code).value).toEqual({
        oscpu: false,
        deviceMemory: true,
        uad: true,
        connection: true,
        pdf: true,
        chrome: "object",
        safari: "undefined",
        frozen: true,
      });

      expect(firefox.evaluate(code).value).toMatchObject({
        oscpu: true,
        deviceMemory: false,
        uad: false,
        connection: false,
        pdf: true,
        chrome: "undefined",
        frozen: true,
      });

      expect(safari.evaluate(code).value).toMatchObject({
        oscpu: false,
        deviceMemory: false,
        uad: false,
        connection: false,
        pdf: true,
        chrome: "undefined",
        safari: "object",
        frozen: true,
      });
    } finally {
      await chrome.dispose();
      await firefox.dispose();
      await safari.dispose();
    }
  });

  it("implements the DOM / canvas / platform API surface", async () => {
    const sandbox = await createSandbox({ runtime: "quickjs" });

    try {
      const result = sandbox.evaluate(`
        (function () {
          var div = document.createElement("div");
          var canvas = document.createElement("canvas");
          var context = canvas.getContext("2d");
          var image = context.getImageData(0, 0, 2, 2);
          return {
            div: [
              Object.prototype.toString.call(div),
              div instanceof HTMLDivElement,
              div instanceof HTMLElement,
              div instanceof Node
            ],
            canvas: [
              Object.prototype.toString.call(canvas),
              Object.prototype.toString.call(context),
              context instanceof CanvasRenderingContext2D,
              Object.prototype.toString.call(canvas.getContext("webgl"))
            ],
            image: [Object.prototype.toString.call(image), image.data.length],
            platform: [
              structuredClone({ a: 1 }).a,
              (function () { var c = new AbortController(); c.abort(); return c.signal.aborted; })(),
              new Blob(["x"]).size,
              Object.prototype.toString.call(new AudioContext()),
              Object.prototype.toString.call(new RTCPeerConnection()),
              Object.prototype.toString.call(new MessageChannel()),
              Object.prototype.toString.call(CSS),
              Object.prototype.toString.call(visualViewport)
            ]
          };
        })()
      `);

      expect(result.value.div).toEqual([
        "[object HTMLDivElement]",
        true,
        true,
        true,
      ]);
      expect(result.value.canvas).toEqual([
        "[object HTMLCanvasElement]",
        "[object CanvasRenderingContext2D]",
        true,
        "[object WebGLRenderingContext]",
      ]);
      expect(result.value.image).toEqual(["[object ImageData]", 16]);
      expect(result.value.platform).toEqual([
        1,
        true,
        1,
        "[object AudioContext]",
        "[object RTCPeerConnection]",
        "[object MessageChannel]",
        "[object CSS]",
        "[object VisualViewport]",
      ]);
    } finally {
      await sandbox.dispose();
    }
  });

  it("passes the probe set including the new stealth probes", async () => {
    const sandbox = await createSandbox({ runtime: "quickjs" });

    try {
      const report = runProbes(sandbox);
      expect(report.total).toBeGreaterThanOrEqual(64);
      expect(report.failures?.length ?? 0).toBe(0);
      expect(report.results.filter((entry) => entry.status !== "pass")).toEqual(
        []
      );
    } finally {
      await sandbox.dispose();
    }
  });

  it("applies the same stealth surface to the decoder sandbox", async () => {
    const sandbox = await createQuickJSSandbox({ timeoutMs: 1000 });
    const sources = [
      "Function.prototype.toString.call(Object)",
      "typeof InternalError + ',' + typeof DisposableStack + ',' + typeof Iterator + ',' + typeof SharedArrayBuffer",
      '(function () { try { throw new Error("probe"); } catch (error) { return error.stack; } })()',
      "typeof Error.captureStackTrace + ',' + typeof Error.prepareStackTrace",
    ];

    await sandbox.prepare(sources);

    expect(sandbox.evaluate(sources[0])).toEqual({
      ok: true,
      value: "function Object() { [native code] }",
    });
    expect(sandbox.evaluate(sources[1])).toEqual({
      ok: true,
      value: "undefined,undefined,undefined,undefined",
    });
    expect(sandbox.evaluate(sources[2]).value).toMatch(
      /^Error: probe\n {4}at https:\/\/example\.com\/:1:\d+/
    );
    expect(sandbox.evaluate(sources[3])).toEqual({
      ok: true,
      value: "undefined,undefined",
    });
  });
});
