import {
  buildEnvironmentSource,
  createSandbox,
  normalizeLimits,
  resolveConfig,
} from "@cj/engine";
import type { JsonObject, JsonSerializable } from "@cj/engine/hash.js";
import { createQuickJSVM } from "@cj/engine/quickjs-wasi.js";
import type { DecodedValue } from "@cj/engine/runtime/serialize.js";
import { browserScriptUrl } from "@cj/engine/shim/environment.js";
import { runProbes } from "@cj/engine/verify/index.js";
import { describe, expect, it } from "vitest";

import { recordOf, withSandbox } from "./engine/sandbox-fixture.js";

const LIMITS = { timeoutMs: 1000 };

const isJsonObject = (
  value: JsonSerializable | undefined
): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function requireJsonObject(value: JsonSerializable | undefined, label: string) {
  if (!isJsonObject(value)) {
    throw new TypeError(`expected ${label} to be an object`);
  }

  return value;
}

describe("wave 6: config and environment hardening", () => {
  it("drops unsafe keys from cloned array items without prototype pollution", () => {
    const payload: JsonObject = { safe: 1 };

    Object.defineProperty(payload, "__proto__", {
      value: { polluted: true },
      writable: true,
      enumerable: true,
      configurable: true,
    });
    Object.defineProperty(payload, "constructor", {
      value: { x: 1 },
      writable: true,
      enumerable: true,
      configurable: true,
    });

    const config = resolveConfig({
      overrides: { navigator: { languages: [payload] } },
    });
    const navigator = requireJsonObject(config.navigator, "navigator");
    const languages = navigator.languages;

    if (!Array.isArray(languages)) {
      throw new TypeError("expected languages array");
    }

    const item = requireJsonObject(languages[0], "language item");

    expect(Object.getPrototypeOf(item)).toBe(Object.prototype);
    expect(Object.hasOwn(item, "__proto__")).toBe(false);
    expect(Object.hasOwn(item, "constructor")).toBe(false);
    expect(item.polluted).toBeUndefined();
    expect(item.safe).toBe(1);
    expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
  });

  it("rejects non-object overrides and empty shim selections", () => {
    // SAFETY: deliberately malformed JSON fixtures exercise the config boundary.
    const invalidOverrides = JSON.parse("[]") as JsonObject;
    // SAFETY: deliberately malformed JSON fixtures exercise the config boundary.
    const invalidShims = JSON.parse('["core",7]') as string[];

    expect(() => resolveConfig({ overrides: invalidOverrides })).toThrow(
      /overrides must be an object/
    );
    expect(() => resolveConfig({ shims: invalidShims })).toThrow(
      /config.shims/
    );
    expect(() =>
      buildEnvironmentSource(resolveConfig({}), normalizeLimits(LIMITS), {
        shims: [],
      })
    ).toThrow(/config.shims must be a non-empty array/);
  });

  it("derives self-consistent location fields from an href override", () => {
    const config = resolveConfig({
      location: { href: "http://collector.example:8080/path?q=1#h" },
    });
    const location = requireJsonObject(config.location, "location");

    expect(location).toMatchObject({
      href: "http://collector.example:8080/path?q=1#h",
      origin: "http://collector.example:8080",
      protocol: "http:",
      host: "collector.example:8080",
      hostname: "collector.example",
      port: "8080",
      pathname: "/path",
      search: "?q=1",
      hash: "#h",
    });
  });

  it("inspects browserScriptUrl without invoking getters", () => {
    let touched = false;
    const config: JsonObject = {
      location: {
        get href() {
          touched = true;
          return "https://evil.example/";
        },
      },
    };

    expect(browserScriptUrl(config)).toBe("https://example.com/");
    expect(touched).toBe(false);
  });
});

describe("wave 6: prelude and Date shim", () => {
  it("keeps Date and Date.prototype prototype chains browser-shaped", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const result = sandbox.evaluate(`
        ({
          ctorProto: Object.getPrototypeOf(Date) === Function.prototype,
          protoProto: Object.getPrototypeOf(Date.prototype) === Object.prototype,
          constructor: Date.prototype.constructor === Date,
          instance: new Date(0) instanceof Date,
          tag: Object.prototype.toString.call(new Date(0)),
          source: Function.prototype.toString.call(Date)
        })
      `);

      expect(result.value).toEqual({
        ctorProto: true,
        protoProto: true,
        constructor: true,
        instance: true,
        tag: "[object Date]",
        source: "function Date() { [native code] }",
      });
    });
  });

  it("keeps setFullYear literal years while setYear applies 1900 mapping", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const result = sandbox.evaluate(`
        (function () {
          var date = new Date(2000, 0, 1);
          date.setFullYear(50);
          var literal = date.getFullYear();
          date.setYear(50);
          return { literal: literal, mapped: date.getFullYear() };
        })()
      `);

      expect(result.value).toEqual({ literal: 50, mapped: 1950 });
    });
  });

  it("rejects misplaced base64 padding and tags URL objects", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const result = sandbox.evaluate(`
        (function () {
          var threw = false;
          try { atob("ab=c"); } catch (error) { threw = true; }
          var url = new URL("https://example.com/x?y=1");
          return {
            threw: threw,
            decoded: atob("aGVsbG8"),
            urlTag: Object.prototype.toString.call(url),
            paramsTag: Object.prototype.toString.call(url.searchParams)
          };
        })()
      `);

      expect(result.value).toEqual({
        threw: true,
        decoded: "hello",
        urlTag: "[object URL]",
        paramsTag: "[object URLSearchParams]",
      });
    });
  });
});

describe("wave 6: guest serializer safety", () => {
  it("does not trust spoofed Symbol.toStringTag or invoke getter traps", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const result = sandbox.evaluate(`
        (function () {
          globalThis.spoofTouched = 0;
          var value = {};
          Object.defineProperty(value, Symbol.toStringTag, { value: "Date" });
          Object.defineProperty(value, "getTime", {
            get: function () {
              globalThis.spoofTouched += 1;
              return 0;
            }
          });
          return value;
        })()
      `);

      expect(result.ok).toBe(true);
      expect(recordOf(result.value).$type).toBeUndefined();
      expect(sandbox.evaluate("spoofTouched").value).toBe(0);
    });
  });

  it("serializes arrays with holes and accessors without invoking getters", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const result = sandbox.evaluate(`
        (function () {
          globalThis.protoTouched = 0;
          var proto = {};
          Object.defineProperty(proto, "1", {
            configurable: true,
            get: function () {
              globalThis.protoTouched += 1;
              return 42;
            }
          });
          var array = [1, , 3];
          Object.setPrototypeOf(array, proto);
          return array;
        })()
      `);

      expect(result.ok).toBe(true);

      const value = result.value;

      if (!Array.isArray(value)) {
        throw new TypeError("expected decoded array");
      }

      expect(value).toHaveLength(3);
      expect(1 in value).toBe(false);
      expect(sandbox.evaluate("protoTouched").value).toBe(0);

      const accessorResult = sandbox.evaluate(`
        (function () {
          globalThis.ownTouched = 0;
          var array = [1, 2];
          Object.defineProperty(array, 0, {
            enumerable: true,
            configurable: true,
            get: function () {
              globalThis.ownTouched += 1;
              return 9;
            }
          });
          return array;
        })()
      `);

      expect(accessorResult.ok).toBe(true);

      const accessorValue = accessorResult.value;

      if (!Array.isArray(accessorValue)) {
        throw new TypeError("expected decoded array");
      }

      expect(accessorValue[0]).toEqual({
        $type: "accessor",
        get: true,
        set: false,
      });
      expect(sandbox.evaluate("ownTouched").value).toBe(0);
    });
  });

  it("serializes Maps and Sets through captured prototype methods", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const result = sandbox.evaluate(`
        (function () {
          var map = new Map([["a", 1]]);
          var set = new Set([2]);
          Map.prototype.forEach = function () { throw new Error("guest map"); };
          Set.prototype.forEach = function () { throw new Error("guest set"); };
          return { map: map, set: set };
        })()
      `);

      expect(result.ok).toBe(true);

      const value = recordOf(result.value);
      const map = value.map;
      const set = value.set;

      if (!(map instanceof Map) || !(set instanceof Set)) {
        throw new TypeError("expected decoded Map and Set");
      }

      expect([...map]).toEqual([["a", 1]]);
      expect([...set]).toEqual([2]);
    });
  });

  it("serializes error name/message without triggering guest getters", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const result = sandbox.evaluate(`
        (function () {
          globalThis.errorTouched = 0;
          var error = new Error("boom");
          Object.defineProperty(error, "name", {
            configurable: true,
            get: function () {
              globalThis.errorTouched += 1;
              return "Spoof";
            }
          });
          return error;
        })()
      `);

      expect(result.ok).toBe(true);
      expect(recordOf(result.value)).toMatchObject({
        $type: "error",
        name: "Error",
        message: "boom",
      });
      expect(sandbox.evaluate("errorTouched").value).toBe(0);
    });
  });
});

describe("wave 6: platform, webapi and network shims", () => {
  it("clones Blobs, preserves File lastModified 0 and FormData coercion", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const result = sandbox.evaluate(`
        (function () {
          var blob = new Blob(["hello"], { type: "text/plain" });
          var clone = structuredClone(blob);
          var file = new File(["x"], "a.txt", { lastModified: 0 });
          var form = new FormData();
          form.append("null", null);
          form.append("blob", blob);
          return {
            cloneTag: Object.prototype.toString.call(clone),
            cloneSize: clone.size,
            cloneType: clone.type,
            cloneIsSame: clone === blob,
            lastModified: file.lastModified,
            formHas: form.has("null"),
            formValue: form.get("null"),
            blobEntry: form.get("blob") instanceof Blob
          };
        })()
      `);

      expect(result.value).toEqual({
        cloneTag: "[object Blob]",
        cloneSize: 5,
        cloneType: "text/plain",
        cloneIsSame: false,
        lastModified: 0,
        formHas: true,
        formValue: "null",
        blobEntry: true,
      });
    });
  });

  it("rejects media and service-worker operations with DOMException", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      sandbox.evaluate(`
        globalThis.__mediaError = null;
        globalThis.__workerError = null;
        navigator.mediaDevices.getUserMedia({ video: true }).catch(function (error) {
          globalThis.__mediaError = {
            name: error.name,
            isDom: error instanceof DOMException,
            tag: Object.prototype.toString.call(error)
          };
        });
        navigator.serviceWorker.register("sw.js").then(function (registration) {
          return registration.update();
        }).catch(function (error) {
          globalThis.__workerError = {
            name: error.name,
            isDom: error instanceof DOMException,
            tag: Object.prototype.toString.call(error)
          };
        });
        0
      `);

      expect(sandbox.evaluate("__mediaError").value).toEqual({
        name: "NotAllowedError",
        isDom: true,
        tag: "[object DOMException]",
      });
      expect(sandbox.evaluate("__workerError").value).toEqual({
        name: "NetworkError",
        isDom: true,
        tag: "[object DOMException]",
      });
    });
  });

  it("returns the previous WebAssembly.Memory page count from grow", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const result = sandbox.evaluate(`
        (function () {
          var memory = new WebAssembly.Memory({ initial: 1 });
          var previous = memory.grow(2);
          return { previous: previous, pages: memory.buffer.byteLength / 65536 };
        })()
      `);

      expect(result.value).toEqual({ previous: 1, pages: 3 });
    });
  });

  it("tags network constructors and accepts Headers pair arrays", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const result = sandbox.evaluate(`
        ({
          request: Object.prototype.toString.call(new Request("https://e.com/")),
          websocket: Object.prototype.toString.call(new WebSocket("wss://e.com/")),
          worker: Object.prototype.toString.call(new Worker("https://e.com/w.js")),
          eventsource: Object.prototype.toString.call(new EventSource("https://e.com/s")),
          header: new Headers([["X-Test", "1"]]).get("x-test")
        })
      `);

      expect(result.value).toEqual({
        request: "[object Request]",
        websocket: "[object WebSocket]",
        worker: "[object Worker]",
        eventsource: "[object EventSource]",
        header: "1",
      });
    });
  });

  it("implements CSS.escape edge cases and async scheduler.postTask rejection", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      sandbox.evaluate(`
        globalThis.__postTask = [];
        scheduler.postTask(42).catch(function (error) {
          globalThis.__postTask.push("reject:" + error.name);
        });
        scheduler.postTask(function () { throw new RangeError("x"); }).catch(function (error) {
          globalThis.__postTask.push("throw:" + error.name);
        });
        scheduler.postTask(function () { return 7; }).then(function (value) {
          globalThis.__postTask.push("ok:" + value);
        });
        0
      `);

      const result = sandbox.evaluate(`
        ({
          digit: CSS.escape("1a"),
          dash: CSS.escape("-"),
          nonAscii: CSS.escape("é"),
          space: CSS.escape("a b"),
          postTask: globalThis.__postTask
        })
      `);

      expect(result.value).toEqual({
        digit: "\\31 a",
        dash: "\\-",
        nonAscii: "é",
        space: "a\\ b",
        postTask: ["reject:TypeError", "throw:RangeError", "ok:7"],
      });
    });
  });
});

describe("wave 6: events, location and storage semantics", () => {
  it("distinguishes capture listeners and supports Event.initEvent", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const result = sandbox.evaluate(`
        (function () {
          var target = new EventTarget();
          var calls = 0;
          function handler() { calls += 1; }
          target.addEventListener("x", handler, true);
          target.addEventListener("x", handler, false);
          target.dispatchEvent(new Event("x"));
          var afterAdd = calls;
          target.removeEventListener("x", handler, true);
          target.dispatchEvent(new Event("x"));

          var event = new Event("a");
          event.initEvent("b", true, true);

          var current = null;
          target.addEventListener("y", function (entry) { current = entry.currentTarget; });
          var dispatched = new Event("y");
          target.dispatchEvent(dispatched);

          return {
            afterAdd: afterAdd,
            afterRemove: calls,
            type: event.type,
            bubbles: event.bubbles,
            cancelable: event.cancelable,
            currentWasTarget: current === target,
            currentReset: dispatched.currentTarget === null
          };
        })()
      `);

      expect(result.value).toEqual({
        afterAdd: 2,
        afterRemove: 3,
        type: "b",
        bubbles: true,
        cancelable: true,
        currentWasTarget: true,
        currentReset: true,
      });
    });
  });

  it("synchronizes location.href and derived fields across setters", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const result = sandbox.evaluate(`
        (function () {
          var loc = location;
          loc.hash = "#a";
          var href1 = loc.href;
          loc.search = "x=1";
          var href2 = loc.href;
          loc.pathname = "/p";
          var href3 = loc.href;
          loc.host = "other.test:8080";
          return {
            href1: href1,
            href2: href2,
            href3: href3,
            origin: loc.origin,
            host: loc.host,
            hostname: loc.hostname,
            port: loc.port,
            href4: loc.href
          };
        })()
      `);

      expect(result.value).toEqual({
        href1: "https://example.com/#a",
        href2: "https://example.com/?x=1#a",
        href3: "https://example.com/p?x=1#a",
        origin: "https://other.test:8080",
        host: "other.test:8080",
        hostname: "other.test",
        port: "8080",
        href4: "https://other.test:8080/p?x=1#a",
      });
    });
  });

  it("deletes named Storage properties from the backing store", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const result = sandbox.evaluate(`
        (function () {
          localStorage.setItem("a", "1");
          var deleted = delete localStorage.a;
          localStorage.b = "2";
          var deletedB = delete localStorage.b;
          return {
            deleted: deleted,
            deletedB: deletedB,
            a: localStorage.getItem("a"),
            b: localStorage.b,
            keys: Object.keys(localStorage)
          };
        })()
      `);

      expect(result.value).toEqual({
        deleted: true,
        deletedB: true,
        a: null,
        b: undefined,
        keys: [],
      });
    });
  });
});

describe("wave 6: Intl formatter correctness", () => {
  it("formats currency, minimum fractions, compact suffixes and signs", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const result = sandbox.evaluate(`
        ({
          currency: new Intl.NumberFormat("en-US", {
            style: "currency",
            currency: "USD"
          }).format(1),
          negativeCurrency: new Intl.NumberFormat("en-US", {
            style: "currency",
            currency: "USD"
          }).format(-1),
          minFraction: new Intl.NumberFormat("en-US", {
            minimumFractionDigits: 2
          }).format(1),
          compact: new Intl.NumberFormat("en-US", {
            notation: "compact"
          }).format(1200),
          noSign: new Intl.NumberFormat("en-US", {
            signDisplay: "never"
          }).format(-5)
        })
      `);

      expect(result.value).toEqual({
        currency: "$1.00",
        negativeCurrency: "-$1.00",
        minFraction: "1.00",
        compact: "1.2K",
        noSign: "5",
      });
    });
  });

  it("applies UTC timezone to formatted values consistently", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const result = sandbox.evaluate(`
        (function () {
          var utcTime = new Intl.DateTimeFormat("en-US", {
            timeZone: "UTC",
            hour: "2-digit",
            hour12: false,
            minute: "2-digit"
          });
          var utcDate = new Intl.DateTimeFormat("en-US", { timeZone: "UTC" });
          return {
            time: utcTime.format(new Date(0)),
            date: utcDate.format(new Date(0)),
            zone: utcTime.resolvedOptions().timeZone
          };
        })()
      `);

      expect(result.value).toEqual({
        time: "00:00",
        date: "1/1/1970",
        zone: "UTC",
      });
    });
  });

  it("honors Collator sensitivity, auto relative time and ordinal ranges", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const result = sandbox.evaluate(`
        (function () {
          var accent = new Intl.Collator("en-US", { sensitivity: "accent" });
          var caseSensitive = new Intl.Collator("en-US", { sensitivity: "case" });
          var base = new Intl.Collator("en-US", { sensitivity: "base" });
          var relative = new Intl.RelativeTimeFormat("en-US", { numeric: "auto" });
          var ordinal = new Intl.PluralRules("en-US", { type: "ordinal" });
          return {
            accentCase: accent.compare("a", "A"),
            accentMark: accent.compare("a", "á") !== 0,
            caseFold: caseSensitive.compare("a", "A") !== 0,
            caseAccent: caseSensitive.compare("a", "á"),
            baseAccent: base.compare("a", "á"),
            today: relative.format(0, "day"),
            now: relative.format(0, "second"),
            yesterday: relative.format(-1, "day"),
            tomorrow: relative.format(1, "day"),
            range: ordinal.selectRange(2, 2)
          };
        })()
      `);

      expect(result.value).toEqual({
        accentCase: 0,
        accentMark: true,
        caseFold: true,
        caseAccent: 0,
        baseAccent: 0,
        today: "today",
        now: "now",
        yesterday: "yesterday",
        tomorrow: "tomorrow",
        range: "two",
      });
    });
  });
});

describe("wave 6: verify probes and runner evidence", () => {
  it("keeps location, stack and fractional timezone probes config-aware", async () => {
    const sandbox = await createSandbox({
      runtime: "quickjs",
      limits: LIMITS,
      location: { href: "https://collector.example/path?q=1" },
      clock: {
        timezoneOffsetMinutes: 330,
        timezoneId: "Asia/Kolkata",
        timezoneShort: "IST",
        timezoneName: "India Standard Time",
      },
    });

    try {
      const report = runProbes(sandbox, {
        filter: (probe) =>
          probe.id === "identity.location-fields" ||
          probe.id === "identity.location-mutation" ||
          probe.id === "identity.timezone-consistency" ||
          probe.id === "identity.intl" ||
          probe.id === "isolation.stack-v8-shape",
      });
      const failures = report.results.filter(
        (entry) => entry.status !== "pass"
      );

      expect(failures, JSON.stringify(failures, null, 2)).toEqual([]);
      expect(report.status).toBe("pass");
    } finally {
      await sandbox.dispose();
    }
  });

  it("includes all step values in the probe digest", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const probesFor = (first: string) => [
        {
          id: "digest.probe",
          category: "digest",
          description: "same final value, different first step",
          steps: [{ code: first }, { code: "2" }],
          check(value: DecodedValue) {
            return value === 2;
          },
        },
      ];
      const left = runProbes(sandbox, { probes: probesFor("1") });
      const right = runProbes(sandbox, { probes: probesFor("0") });

      expect(left.results[0]?.status).toBe("pass");
      expect(right.results[0]?.status).toBe("pass");
      expect(left.results[0]?.actual).toBe(right.results[0]?.actual);
      expect(left.results[0]?.valuesHash).not.toBe(
        right.results[0]?.valuesHash
      );
      expect(left.digest).not.toBe(right.digest);
    });
  });
});

describe("wave 6: quickjs-wasi option validation", () => {
  it("rejects non-finite or negative stack limits before loading wasm", async () => {
    await expect(createQuickJSVM({ maxStackSize: Number.NaN })).rejects.toThrow(
      /maxStackSize/
    );
    await expect(createQuickJSVM({ maxStackSize: -1 })).rejects.toThrow(
      /maxStackSize/
    );
  });
});
