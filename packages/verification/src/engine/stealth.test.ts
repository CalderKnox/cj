import { createSandbox } from "@cj/engine";
import { createQuickJSSandbox } from "@cj/engine/quickjs-sandbox.js";
import type { SandboxOutcome } from "@cj/engine/quickjs-sandbox.js";
import { runProbes } from "@cj/engine/verify/index.js";
import { describe, expect, it } from "vitest";

import { recordOf, withSandbox } from "./sandbox-fixture.js";

const at: <T>(items: readonly T[], index: number) => T = (items, index) => {
  const item = items.at(index);

  if (item === undefined) {
    throw new RangeError(`missing index ${index}`);
  }

  return item;
};

function successValue(outcome: SandboxOutcome) {
  if (!outcome.ok) {
    throw new Error("expected a successful sandbox lookup");
  }

  return outcome.value;
}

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
    await withSandbox({ runtime: "quickjs" }, (sandbox) => {
      const result = sandbox.evaluate(
        "[Function.prototype.toString.call(Object), Function.prototype.toString.call(Array.prototype.push), (function f() {}).bind(null).toString()]"
      );

      expect(result.value).toEqual([
        "function Object() { [native code] }",
        "function push() { [native code] }",
        "function () { [native code] }",
      ]);
    });
  });

  it("emits V8-shaped stacks without host or interpreter traces", async () => {
    await withSandbox({ runtime: "quickjs" }, (sandbox) => {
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
    });
  });

  it("vm: resists guest attempts to disable or replace stack scrubbing", async () => {
    await withSandbox({ runtime: "vm" }, (sandbox) => {
      const result = sandbox.evaluate(`
        (function () {
          "use strict";
          var RealError = Error;
          var steps = [];
          try { delete Error.prepareStackTrace; steps.push("deleted"); } catch (error) { steps.push("blocked:" + error.name); }
          try {
            Error.prepareStackTrace = function (value, frames) {
              return "LEAK:" + frames.map(function (frame) { return frame.getFileName(); }).join(",");
            };
            steps.push("overwritten");
          } catch (error) { steps.push("blocked:" + error.name); }
          try {
            Object.defineProperty(Error, "prepareStackTrace", {
              value: function () { return "LEAK2"; },
              configurable: true
            });
            steps.push("redefined");
          } catch (error) { steps.push("blocked:" + error.name); }
          try {
            globalThis.Error = function Fake() {};
            // Node 26's vm global proxy silently ignores assignment to a
            // non-writable global instead of throwing in strict mode.
            steps.push(globalThis.Error === RealError ? "blocked:noop" : "replaced");
          } catch (error) { steps.push("blocked:" + error.name); }
          return {
            steps: steps,
            errorIntact: globalThis.Error === RealError,
            stack: new RealError("probe").stack,
            capture: typeof Error.captureStackTrace,
            prepare: typeof Error.prepareStackTrace
          };
        })()
      `);

      expect(result.ok).toBe(true);

      const value = recordOf(result.value);

      expect(value.steps).toEqual([
        "blocked:TypeError",
        "blocked:TypeError",
        "blocked:TypeError",
        expect.stringMatching(/^blocked:(?:TypeError|noop)$/),
      ]);
      expect(value.errorIntact).toBe(true);
      expect(value.capture).toBe("undefined");
      expect(value.prepare).toBe("function");
      expect(value.stack).toMatch(/^Error: probe\n/);
      expect(value.stack).not.toMatch(
        /LEAK|\/Users\/|\/home\/|node:|file:|cj-engine|internal\//i
      );
    });
  });

  it("exposes deterministic Intl output aligned with the configured timezone", async () => {
    await withSandbox({ runtime: "quickjs" }, (sandbox) => {
      const result = sandbox.evaluate(
        "({ tag: Object.prototype.toString.call(Intl), number: new Intl.NumberFormat().format(1234.5), date: new Intl.DateTimeFormat().format(new Date(0)), zone: new Intl.DateTimeFormat().resolvedOptions().timeZone, local: new Date(0).toString() })"
      );

      expect(recordOf(result.value).tag).toBe("[object Intl]");
      expect(recordOf(result.value).number).toBe("1,234.5");
      expect(recordOf(result.value).date).toBe("12/31/1969");
      expect(recordOf(result.value).zone).toBe("America/Los_Angeles");
      expect(recordOf(result.value).local).toContain("GMT-0800");
      expect(recordOf(result.value).local).toContain("Pacific Standard Time");
    });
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
    await withSandbox({ runtime: "quickjs" }, (sandbox) => {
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

      expect(recordOf(result.value).div).toEqual([
        "[object HTMLDivElement]",
        true,
        true,
        true,
      ]);
      expect(recordOf(result.value).canvas).toEqual([
        "[object HTMLCanvasElement]",
        "[object CanvasRenderingContext2D]",
        true,
        "[object WebGLRenderingContext]",
      ]);
      expect(recordOf(result.value).image).toEqual(["[object ImageData]", 16]);
      expect(recordOf(result.value).platform).toEqual([
        1,
        true,
        1,
        "[object AudioContext]",
        "[object RTCPeerConnection]",
        "[object MessageChannel]",
        "[object CSS]",
        "[object VisualViewport]",
      ]);
    });
  });

  it("passes the probe set including the new stealth probes", async () => {
    await withSandbox({ runtime: "quickjs" }, (sandbox) => {
      const report = runProbes(sandbox);

      expect(report.total).toBeGreaterThanOrEqual(64);

      // SAFETY: `failures` is a legacy field removed from the probe report; the
      // expectation documents that no failure list is produced.
      const failures = (report as { failures?: unknown[] }).failures;

      expect(failures?.length ?? 0).toBe(0);
      expect(report.results.filter((entry) => entry.status !== "pass")).toEqual(
        []
      );
    });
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

    expect(sandbox.evaluate(at(sources, 0))).toEqual({
      ok: true,
      value: "function Object() { [native code] }",
    });
    expect(sandbox.evaluate(at(sources, 1))).toEqual({
      ok: true,
      value: "undefined,undefined,undefined,undefined",
    });
    expect(successValue(sandbox.evaluate(at(sources, 2)))).toMatch(
      /^Error: probe\n {4}at https:\/\/example\.com\/:1:\d+/
    );
    expect(sandbox.evaluate(at(sources, 3))).toEqual({
      ok: true,
      value: "undefined,undefined",
    });
  });
});
