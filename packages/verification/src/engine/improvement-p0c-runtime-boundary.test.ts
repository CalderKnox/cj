import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";

import {
  SandboxIsolationError,
  SHIM_HOST_IO_CONTRACT,
  createSandbox,
  listRuntimeBoundaryContracts,
  parseExternalIsolation,
  resolveTrustBoundary,
  runtimeBoundaryContract,
} from "@cj/engine";
import { describe, expect, it, vi } from "vitest";

import { recordOf, withSandbox } from "./sandbox-fixture.js";

const RUNTIMES = ["quickjs", "vm"] as const;

describe("P0-C runtime boundary contract", () => {
  it("describes both in-process runtimes as non-hostile-safe", async () => {
    const contracts = listRuntimeBoundaryContracts();

    expect(contracts.map((entry) => entry.runtime)).toEqual(["quickjs", "vm"]);

    for (const runtime of RUNTIMES) {
      const contract = runtimeBoundaryContract(runtime);

      expect(contract).toMatchObject({
        runtime,
        mode: "in-process",
        hostileCodeSafe: false,
        processIsolated: false,
        externalIsolationRequired: true,
      });
      expect(runtimeBoundaryContract("unknown")).toBeNull();
    }

    for (const runtime of RUNTIMES) {
      await withSandbox({ runtime }, (sandbox) => {
        expect(sandbox.boundary).toEqual(runtimeBoundaryContract(runtime));
        expect(sandbox.boundary?.hostileCodeSafe).toBe(false);
        expect(sandbox.capabilities.hostileCodeSafe).toBe(false);
        expect(sandbox.capabilities.processIsolated).toBe(false);
        expect(sandbox.trust).toBe("trusted");
        expect(sandbox.externalIsolation).toBeNull();
      });
    }
  });

  it("treats externalIsolation as caller attestation and still runs in-process", async () => {
    const pid = process.pid;

    for (const runtime of RUNTIMES) {
      await withSandbox(
        {
          runtime,
          trust: "hostile",
          externalIsolation: { kind: "process", verified: true },
        },
        (sandbox) => {
          // `verified: true` is only the caller's attestation: the engine does
          // not spawn or verify a process / container boundary.
          expect(sandbox.boundary).toMatchObject({
            runtime,
            mode: "in-process",
            processIsolated: false,
            hostileCodeSafe: false,
            externalIsolationRequired: true,
          });
          expect(sandbox.capabilities.processIsolated).toBe(false);
          expect(sandbox.capabilities.hostileCodeSafe).toBe(false);
          expect(sandbox.trust).toBe("hostile");
          expect(sandbox.externalIsolation).toEqual({
            kind: "process",
            verified: true,
          });
          expect(sandbox.evaluate("1 + 1").value).toBe(2);
          expect(process.pid).toBe(pid);
        }
      );
    }
  });

  it("fails closed for hostile trust without external isolation", async () => {
    for (const runtime of RUNTIMES) {
      await expect(
        createSandbox({ runtime, trust: "hostile" })
      ).rejects.toMatchObject({
        name: "SandboxIsolationError",
        code: "hostile-input-requires-external-isolation",
      });
    }

    expect(() => resolveTrustBoundary("hostile", undefined)).toThrow(
      SandboxIsolationError
    );
  });

  it("accepts verified external isolation and rejects forged descriptors", async () => {
    expect(resolveTrustBoundary(undefined, undefined)).toEqual({
      trust: "trusted",
      externalIsolation: null,
    });
    expect(parseExternalIsolation({ kind: "process", verified: true })).toEqual(
      { kind: "process", verified: true }
    );
    expect(
      parseExternalIsolation({ kind: "container", verified: true })
    ).toEqual({ kind: "container", verified: true });

    const invalidValues = [
      null,
      [],
      {},
      new Proxy(
        {},
        {
          get() {
            throw new Error("proxy trap must not run");
          },
        }
      ),
      { kind: "vm", verified: true },
      { kind: "process", verified: false },
      { kind: "process", verified: "true" },
      { kind: "process", verified: true, extra: true },
      (() => {
        const value = { kind: "process" };
        Object.defineProperty(value, "verified", {
          enumerable: true,
          get() {
            throw new Error("accessor must not run");
          },
        });
        return value;
      })(),
    ];

    for (const value of invalidValues) {
      expect(parseExternalIsolation(value)).toBeNull();
      expect(() => resolveTrustBoundary("hostile", value)).toThrow(
        SandboxIsolationError
      );
    }

    await withSandbox(
      {
        runtime: "quickjs",
        trust: "hostile",
        externalIsolation: { kind: "container", verified: true },
      },
      (sandbox) => {
        expect(sandbox.trust).toBe("hostile");
        expect(sandbox.externalIsolation).toEqual({
          kind: "container",
          verified: true,
        });
        expect(sandbox.boundary?.hostileCodeSafe).toBe(false);
        expect(sandbox.evaluate("6 * 7").value).toBe(42);
      }
    );
  });
});

describe("P0-C shim no-host-I/O guarantees", () => {
  it("declares the host I/O contract and emits no host capability tokens", async () => {
    expect(SHIM_HOST_IO_CONTRACT).toMatchObject({
      hostIoSafe: true,
      networkEnabled: false,
      fileSystemAccess: false,
      workerExecution: false,
      hostCallbacks: false,
    });

    await withSandbox({ runtime: "quickjs" }, (sandbox) => {
      const source = sandbox.environmentSource();

      expect(source).not.toMatch(
        /\brequire\s*\(|process\.env|\bchild_process\b|node:(?:fs|net|http|https|tls|dns|child_process)|readFileSync|writeFileSync|spawnSync|execSync/
      );
    });
  });

  for (const runtime of RUNTIMES) {
    it(`${runtime}: network and worker shims never touch host I/O`, async () => {
      await withSandbox({ runtime, network: { enabled: true } }, (sandbox) => {
        const sentinel = `${process.cwd()}/package.json`;
        const originalFetch = globalThis.fetch;
        const fetchSpy = vi.fn<typeof globalThis.fetch>(() => {
          throw new Error("host fetch called");
        });

        globalThis.fetch = fetchSpy;

        const spies = [
          vi.spyOn(http, "request").mockImplementation(() => {
            throw new Error("host http.request called");
          }),
          vi.spyOn(http, "get").mockImplementation(() => {
            throw new Error("host http.get called");
          }),
          vi.spyOn(https, "request").mockImplementation(() => {
            throw new Error("host https.request called");
          }),
          vi.spyOn(https, "get").mockImplementation(() => {
            throw new Error("host https.get called");
          }),
          vi.spyOn(net, "connect").mockImplementation(() => {
            throw new Error("host net.connect called");
          }),
          vi.spyOn(tls, "connect").mockImplementation(() => {
            throw new Error("host tls.connect called");
          }),
          vi.spyOn(dns, "lookup").mockImplementation(() => {
            throw new Error("host dns.lookup called");
          }),
          vi.spyOn(fs, "readFileSync").mockImplementation(() => {
            throw new Error("host fs.readFileSync called");
          }),
          vi.spyOn(fs, "writeFileSync").mockImplementation(() => {
            throw new Error("host fs.writeFileSync called");
          }),
        ];

        try {
          const result = sandbox.evaluate(`(function () {
              globalThis.__net = {
                fetchState: "pending",
                xhrEvents: 0,
                wsEvents: 0,
                workerMessages: 0,
                sourceMessages: 0,
                hostProbe: {
                  requireType: typeof require,
                  processType: typeof process,
                  moduleType: typeof module,
                  importScriptsType: typeof importScripts,
                  fileRead: (function () {
                    try { return require("fs").readFileSync(${JSON.stringify(sentinel)}, "utf8").slice(0, 8); }
                    catch (error) { return "blocked:" + error.name; }
                  })()
                }
              };
              var state = globalThis.__net;
              fetch("https://example.com/").then(
                function () { state.fetchState = "resolved"; },
                function (error) { state.fetchState = error.name + ":" + error.message; }
              );
              var xhr = new XMLHttpRequest();
              xhr.onerror = function () { state.xhrEvents += 1; };
              xhr.onloadend = function () { state.xhrEvents += 1; };
              xhr.open("GET", "https://example.com/");
              xhr.send();
              state.xhr = xhr;
              var socket = new WebSocket("wss://example.com/");
              socket.onerror = function () { state.wsEvents += 1; };
              socket.onclose = function () { state.wsEvents += 1; };
              socket.send("payload");
              state.ws = socket;
              var worker = new Worker("https://example.com/worker.js");
              worker.onmessage = function () { state.workerMessages += 1; };
              worker.postMessage("ping");
              worker.terminate();
              state.worker = worker;
              var source = new EventSource("https://example.com/events");
              source.onmessage = function () { state.sourceMessages += 1; };
              source.close();
              state.source = source;
              return 0;
            })()`);

          expect(result.ok).toBe(true);

          sandbox.advance(1);
          sandbox.evaluate("0");

          const summary = recordOf(
            sandbox.evaluate(`({
                fetchState: __net.fetchState,
                xhrEvents: __net.xhrEvents,
                xhrReadyState: __net.xhr.readyState,
                xhrStatus: __net.xhr.status,
                wsEvents: __net.wsEvents,
                wsReadyState: __net.ws.readyState,
                workerMessages: __net.workerMessages,
                workerUrl: __net.worker.url,
                sourceMessages: __net.sourceMessages,
                sourceReadyState: __net.source.readyState,
                hostProbe: __net.hostProbe
              })`).value
          );

          expect(summary).toMatchObject({
            fetchState: "TypeError:Failed to fetch",
            xhrEvents: 2,
            xhrReadyState: 4,
            xhrStatus: 0,
            wsEvents: 2,
            wsReadyState: 3,
            workerMessages: 0,
            workerUrl: "https://example.com/worker.js",
            sourceMessages: 0,
            sourceReadyState: 2,
            hostProbe: {
              requireType: "undefined",
              processType: "undefined",
              moduleType: "undefined",
              importScriptsType: "undefined",
              fileRead: "blocked:ReferenceError",
            },
          });

          expect(fetchSpy).not.toHaveBeenCalled();

          for (const spy of spies) {
            expect(spy).not.toHaveBeenCalled();
          }
        } finally {
          globalThis.fetch = originalFetch;
          for (const spy of spies) {
            spy.mockRestore();
          }
        }
      });
    }, 20_000);
  }
});

describe("P0-C global escape and prototype isolation", () => {
  for (const runtime of RUNTIMES) {
    it(`${runtime}: blocks constructor-chain and module escape attempts`, async () => {
      await withSandbox({ runtime }, (sandbox) => {
        const result = sandbox.evaluate(`(function () {
          var results = {};
          function attempt(label, fn) {
            try {
              var value = fn();
              results[label] = typeof value === "string" ? value : typeof value;
            } catch (error) {
              results[label] = "blocked:" + error.name;
            }
          }
          var self = this;
          attempt("this", function () { return self.constructor.constructor("return process")(); });
          attempt("object", function () { return ({}).constructor.constructor("return process")(); });
          attempt("function", function () { return (function () {}).constructor.constructor("return process")(); });
          attempt("array", function () { return [].constructor.constructor("return process")(); });
          attempt("global", function () { return globalThis.constructor.constructor("return process")(); });
          attempt("proto", function () { return Object.getPrototypeOf(globalThis).constructor.constructor("return process")(); });
          attempt("module", function () { return typeof module.require("fs"); });
          attempt("process", function () { return typeof process; });
          attempt("require", function () { return typeof require; });
          return results;
        }).call(globalThis)`);

        expect(result.ok).toBe(true);

        const observed = recordOf(result.value);

        for (const [label, value] of Object.entries(observed)) {
          expect(
            [
              "undefined",
              "blocked:EvalError",
              "blocked:TypeError",
              "blocked:ReferenceError",
            ],
            `${label}=${String(value)}`
          ).toContain(value);
        }
      });
    });

    it(`${runtime}: guest prototype pollution stays inside the guest realm`, async () => {
      await withSandbox({ runtime }, (sandbox) => {
        const result = sandbox.evaluate(`(function () {
          Object.prototype.polluted = "guest";
          Array.prototype.pollutedArray = "guest";
          String.prototype.pollutedString = "guest";
          function GuestThing() {}
          GuestThing.prototype.own = "guest";
          return { a: 1, list: [2, 3], text: "hi" };
        })()`);

        expect(result.ok).toBe(true);
        expect(result.value).toEqual({ a: 1, list: [2, 3], text: "hi" });
        expect(Reflect.get(Object.prototype, "polluted")).toBeUndefined();
        expect(Reflect.get(Array.prototype, "pollutedArray")).toBeUndefined();
        expect(Reflect.get(String.prototype, "pollutedString")).toBeUndefined();
        expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
      });
    });
  }
});

describe("P0-C resource exhaustion bounds", () => {
  for (const runtime of RUNTIMES) {
    it(`${runtime}: bounds deep, wide, long, cyclic and typed-array results`, async () => {
      await withSandbox(
        {
          runtime,
          limits: {
            timeoutMs: 500,
            maxResultDepth: 4,
            maxResultEntries: 8,
            maxStringLength: 32,
            maxLogEntries: 4,
          },
        },
        (sandbox) => {
          const deep = sandbox.evaluate(
            "(function () { var root = {}; var node = root; for (var i = 0; i < 100; i++) { node.next = {}; node = node.next; } return root; })()"
          );

          expect(deep.ok).toBe(true);
          expect(deep.truncated).toBe(true);

          const wide = sandbox.evaluate(
            "(function () { var list = []; for (var i = 0; i < 1000; i++) list.push(i); return list; })()"
          );

          expect(wide.ok).toBe(true);
          expect(wide.truncated).toBe(true);
          expect(Array.isArray(wide.value)).toBe(true);
          expect(
            Array.isArray(wide.value) ? wide.value.length : 0
          ).toBeLessThanOrEqual(9);

          const long = sandbox.evaluate('"x".repeat(10000)');

          expect(long.ok).toBe(true);
          expect(long.truncated).toBe(true);
          expect(typeof long.value === "string" ? long.value.length : -1).toBe(
            32
          );

          const cyclic = sandbox.evaluate(
            "(function () { var node = { a: 1 }; node.self = node; return node; })()"
          );

          expect(cyclic.ok).toBe(true);
          expect(cyclic.truncated).toBe(true);

          const typed = sandbox.evaluate(
            "(function () { var bytes = new Uint8Array(1000); bytes[0] = 7; return bytes; })()"
          );

          expect(typed.ok).toBe(true);
          expect(typed.truncated).toBe(true);
          expect(typed.value).toBeInstanceOf(Uint8Array);

          if (typed.value instanceof Uint8Array) {
            expect(typed.value.length).toBeLessThanOrEqual(8);
            expect(typed.value[0]).toBe(7);
          }

          const smallTyped = sandbox.evaluate("new Uint8Array([1, 2, 3])");

          expect(smallTyped.ok).toBe(true);
          expect(smallTyped.truncated).toBe(false);
          expect(smallTyped.value).toBeInstanceOf(Uint8Array);

          if (smallTyped.value instanceof Uint8Array) {
            expect(Array.from(smallTyped.value)).toEqual([1, 2, 3]);
          }

          const logs = sandbox.evaluate(`(function () {
            var node = {};
            for (var i = 0; i < 20; i++) console.log("x".repeat(200), node);
            return 1;
          })()`);

          expect(logs.ok).toBe(true);
          expect(logs.logs.length).toBeLessThanOrEqual(4);

          for (const entry of logs.logs) {
            expect(entry.text.length).toBeLessThanOrEqual(32);
          }
        }
      );
    }, 20_000);
  }

  it("quickjs: fails closed on memory exhaustion", async () => {
    await withSandbox(
      {
        runtime: "quickjs",
        limits: { timeoutMs: 1000, memoryLimitBytes: 4 * 1024 * 1024 },
      },
      (sandbox) => {
        const result = sandbox.evaluate("new Uint8Array(100 * 1024 * 1024)");

        expect(result.ok).toBe(false);
        expect(result.error?.message ?? "").toMatch(/memory|interrupt|alloc/i);
      }
    );
  });
});
