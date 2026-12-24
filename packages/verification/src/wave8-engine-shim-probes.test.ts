import { normalizeLimits, resolveConfig } from "@cj/engine";
import type {
  EngineEvaluation,
  EngineSandbox,
} from "@cj/engine/runtime/contracts.js";
import {
  PROBE_SET_HASH,
  PROBES,
  getProbe,
  runProbes,
} from "@cj/engine/verify/index.js";
import { probeSetHashFor } from "@cj/engine/verify/probes/index.js";
import {
  describeProbeValue,
  isRecord,
} from "@cj/engine/verify/probes/types.js";
import type { Probe, ProbeConfig } from "@cj/engine/verify/probes/types.js";
import { describe, expect, it } from "vitest";

import { recordOf, withSandbox } from "./engine/sandbox-fixture.js";

const LIMITS = { timeoutMs: 1000 };
const RUNTIMES = ["quickjs", "vm"] as const;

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

function stubSandbox(outcomes: readonly EngineEvaluation[]) {
  let index = 0;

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
    evaluate: () =>
      outcomes[Math.min(index++, outcomes.length - 1)] ?? baseOutcome(),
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

function wrapAdvance(sandbox: EngineSandbox, advance: () => number) {
  return {
    runtime: sandbox.runtime,
    isolation: sandbox.isolation,
    capabilities: sandbox.capabilities,
    config: sandbox.config,
    limits: sandbox.limits,
    shims: sandbox.shims,
    profile: sandbox.profile,
    seed: sandbox.seed,
    configHash: sandbox.configHash,
    environmentHash: sandbox.environmentHash,
    environmentSource: () => sandbox.environmentSource(),
    evaluate: (code: string, options?: { filename?: string }) =>
      sandbox.evaluate(code, options),
    captureGlobal: (name: string) => sandbox.captureGlobal(name),
    invokeCaptured: (handle: ReturnType<EngineSandbox["captureGlobal"]>) =>
      sandbox.invokeCaptured(handle),
    advance,
    drain: (horizonMs: number, maxCallbacks: number) =>
      sandbox.drain(horizonMs, maxCallbacks),
    now: () => sandbox.now(),
    takeAsyncError: () => sandbox.takeAsyncError(),
    dispose: () => sandbox.dispose(),
  } satisfies EngineSandbox;
}

const poisonProbe: Probe = {
  id: "state.poison",
  category: "state",
  description: "mutates all probe-visible state and leaves a timer armed",
  code: `(function () {
    globalThis.__leakInterval = setInterval(function () {
      globalThis.__leakFired = (globalThis.__leakFired || 0) + 1;
    }, 5);
    globalThis.__leakGlobal = { poisoned: true };
    document.cookie = "leak=1; path=/";
    document.title = "leak";
    window.name = "leak";
    location.hash = "#leak";
    history.pushState({ leaked: true });
    localStorage.setItem("leak", "yes");
    sessionStorage.setItem("sleak", "yes");
    var poison = function () { throw new Error("poisoned intrinsic"); };
    Object.getOwnPropertyNames = poison;
    Object.getOwnPropertyDescriptor = poison;
    Object.defineProperty = poison;
    Object.keys = poison;
    Reflect.apply = poison;
    String.prototype.split = poison;
    return 1;
  })()`,
  check: () => false,
};

function stateProbe(id: string) {
  const probe: Probe = {
    id,
    category: "state",
    description: "reads restored state and advances the clock",
    steps: [
      {
        code: `({
          cookie: document.cookie,
          title: document.title,
          name: window.name,
          href: location.href,
          local: localStorage.getItem("leak"),
          session: sessionStorage.getItem("sleak"),
          leaked: "__leakGlobal" in globalThis,
          interval: "__leakInterval" in globalThis,
          history: history.state,
          keys: Object.getOwnPropertyNames(globalThis).indexOf("__leakGlobal") < 0
        })`,
      },
      {
        advanceMs: 50,
        code: `({
          fired: "__leakFired" in globalThis,
          leaked: "__leakGlobal" in globalThis
        })`,
      },
    ],
    check(value, context) {
      const first = context.values[0];

      return (
        isRecord(first) &&
        first.cookie === "" &&
        first.title === "" &&
        first.name === "" &&
        first.href === "https://example.com/" &&
        first.local === null &&
        first.session === null &&
        first.leaked === false &&
        first.interval === false &&
        first.history === null &&
        first.keys === true &&
        isRecord(value) &&
        value.fired === false &&
        value.leaked === false
      );
    },
  };

  return probe;
}

describe("wave 8: probe state restoration", () => {
  for (const runtime of RUNTIMES) {
    it(`${runtime}: restores timers, cookies, storage and window state after failure`, async () => {
      await withSandbox({ runtime, limits: LIMITS }, async (sandbox) => {
        const report = runProbes(sandbox, {
          probes: [poisonProbe, stateProbe("state.verify")],
        });

        expect(report.results[0]).toMatchObject({ status: "fail" });
        expect(
          report.results[1],
          JSON.stringify(report.results[1])
        ).toMatchObject({ status: "pass" });
        expect({
          cookie: sandbox.evaluate("document.cookie").value,
          title: sandbox.evaluate("document.title").value,
          name: sandbox.evaluate("window.name").value,
          href: sandbox.evaluate("location.href").value,
          local: sandbox.evaluate('localStorage.getItem("leak")').value,
          session: sandbox.evaluate('sessionStorage.getItem("sleak")').value,
          leaked: sandbox.evaluate('"__leakGlobal" in globalThis').value,
          interval: sandbox.evaluate('"__leakInterval" in globalThis').value,
          fired: sandbox.evaluate('"__leakFired" in globalThis').value,
        }).toEqual({
          cookie: "",
          title: "",
          name: "",
          href: "https://example.com/",
          local: null,
          session: null,
          leaked: false,
          interval: false,
          fired: false,
        });
      });
    });
  }

  it("clears tracked timers when advance throws during a probe", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const poison: Probe = {
        id: "state.advance-fail",
        category: "state",
        description: "schedules an interval, then advance throws",
        steps: [
          {
            code: "globalThis.__advanceLeak = setInterval(function () { globalThis.__advanceTicks = (globalThis.__advanceTicks || 0) + 1; }, 5); 0",
          },
          { advanceMs: 10, code: "0" },
        ],
        check: () => true,
      };
      const limited = wrapAdvance(sandbox, () => {
        throw new Error("advance exploded");
      });
      const failed = runProbes(limited, { probes: [poison] });

      expect(failed.results[0]).toMatchObject({
        status: "fail",
        reason: "advance failed: advance exploded",
      });

      const cleaned = runProbes(sandbox, {
        probes: [
          {
            id: "state.advance-verify",
            category: "state",
            description: "no timer tick survives a failed advance",
            steps: [
              { code: "0" },
              {
                advanceMs: 50,
                code: "({ ticks: typeof __advanceTicks, leaked: typeof __advanceLeak })",
              },
            ],
            check(value) {
              return (
                isRecord(value) &&
                value.ticks === "undefined" &&
                value.leaked === "undefined"
              );
            },
          },
        ],
      });

      expect(cleaned.results[0]).toMatchObject({ status: "pass" });
    });
  });
});

describe("wave 8: probe definitions and value evidence", () => {
  it("hashes full probe definitions so code and check changes alter the hash", () => {
    const base = PROBES[0];

    if (!base) {
      throw new Error("expected built-in probes");
    }

    expect(PROBE_SET_HASH).toBe(probeSetHashFor(PROBES));
    expect(PROBE_SET_HASH).not.toBe(probeSetHashFor([{ ...base, code: "2" }]));
    expect(PROBE_SET_HASH).not.toBe(
      probeSetHashFor([
        {
          ...base,
          check() {
            return true;
          },
        },
      ])
    );
  });

  it("describes Map, Set and typed array contents without collapsing", () => {
    expect(describeProbeValue(new Map([["a", 1]]))).toBe('Map("a" => 1)');
    expect(describeProbeValue(new Set([1, 2]))).toBe("Set(1, 2)");
    expect(describeProbeValue(new Uint8Array([1, 2]))).toBe(
      "Uint8Array([1, 2])"
    );
    expect(describeProbeValue(new BigInt64Array([1n, 2n]))).toBe(
      "BigInt64Array([1n, 2n])"
    );
    expect(describeProbeValue({ nested: new Map([[1, new Set(["x"])]]) })).toBe(
      '{"nested":Map(1 => Set("x"))}'
    );
  });

  it("changes probe actual and digest when Map contents differ", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const probeFor = (value: string) => {
        const probe: Probe = {
          id: "evidence.map",
          category: "evidence",
          description: "returns a map",
          code: `new Map([["a", ${JSON.stringify(value)}]])`,
          check: () => true,
        };

        return probe;
      };

      const left = runProbes(sandbox, { probes: [probeFor("1")] });
      const right = runProbes(sandbox, { probes: [probeFor("2")] });

      expect(left.results[0]?.actual).toBe('Map("a" => "1")');
      expect(right.results[0]?.actual).toBe('Map("a" => "2")');
      expect(left.results[0]?.valuesHash).not.toBe(
        right.results[0]?.valuesHash
      );
      expect(left.digest).not.toBe(right.digest);
    });
  });

  it("checks crypto.uuid against the seeded entropy stream", async () => {
    await withSandbox(
      { runtime: "quickjs", seed: 123, limits: LIMITS },
      (sandbox) => {
        const uuid = sandbox.evaluate("crypto.randomUUID()").value;
        const probe = getProbe("crypto.uuid");

        if (!probe || typeof uuid !== "string") {
          throw new Error("expected crypto.uuid probe and UUID");
        }

        // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion -- createSandbox() stores the validated probe configuration on the sandbox
        const config = sandbox.config as unknown as ProbeConfig;
        const context = {
          config,
          runtime: sandbox.runtime,
          values: [],
          logs: [{ level: "log", text: `__cj_probe_uuid:${uuid}` }],
          last: { value: 0 as const },
        };
        const tampered = {
          ...context,
          logs: [
            {
              level: "log",
              text: `__cj_probe_uuid:${uuid.slice(0, -1)}${uuid.endsWith("0") ? "1" : "0"}`,
            },
          ],
        };

        expect(probe.check(0, context)).toBe(true);
        expect(probe.check(0, tampered)).toBe(false);
      }
    );
  });

  it("runs config-driven locale and plugin probes", async () => {
    for (const locale of ["de-DE", "fr-FR", "ja-JP"]) {
      await withSandbox(
        { runtime: "quickjs", locale, limits: LIMITS },
        (sandbox) => {
          const report = runProbes(sandbox, {
            filter: (probe) => probe.id === "identity.intl",
          });

          expect(report.status, JSON.stringify(report.results)).toBe("pass");
        }
      );
    }

    await withSandbox(
      {
        runtime: "quickjs",
        overrides: { navigator: { plugins: ["Custom A", "Custom B"] } },
        limits: LIMITS,
      },
      (sandbox) => {
        const report = runProbes(sandbox, {
          filter: (probe) => probe.id === "identity.navigator-plugins",
        });

        expect(report.status).toBe("pass");
      }
    );
  });
});

describe("wave 8: runner outcome validation", () => {
  it("fails closed on malformed outcomes without throwing", () => {
    const probe: Probe = {
      id: "outcome.malformed",
      category: "outcome",
      description: "truncated outcome is validated",
      code: "1",
      check: () => true,
    };
    const malformed = baseOutcome({
      // oxlint-disable-next-line anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion -- deliberately malformed runtime outcome
      truncated: "yes" as unknown as boolean,
    });

    const report = runProbes(stubSandbox([malformed]), { probes: [probe] });

    expect(report.results[0]).toMatchObject({
      status: "fail",
      reason: "evaluation returned invalid truncated flag",
    });
  });

  it("isolates check throws and synchronous evaluation throws between probes", () => {
    const throwingCheck: Probe = {
      id: "outcome.check-throws",
      category: "outcome",
      description: "check throws",
      code: "1",
      check() {
        throw new Error("check exploded");
      },
    };
    const passing: Probe = {
      id: "outcome.passes",
      category: "outcome",
      description: "later probe still passes",
      code: "2",
      check: () => true,
    };
    const report = runProbes(stubSandbox([baseOutcome(), baseOutcome()]), {
      probes: [throwingCheck, passing],
    });

    expect(report.results[0]).toMatchObject({
      status: "fail",
      reason: "check exploded",
    });
    expect(report.results[1]).toMatchObject({ status: "pass" });

    let calls = 0;
    const throwingSandbox = {
      ...stubSandbox([baseOutcome()]),
      evaluate() {
        calls += 1;
        if (calls === 1) {
          throw new Error("evaluate exploded");
        }
        return baseOutcome();
      },
    } satisfies EngineSandbox;
    const evalReport = runProbes(throwingSandbox, {
      probes: [passing, passing],
    });

    expect(evalReport.results[0]).toMatchObject({
      status: "fail",
      reason: "evaluation failed: evaluate exploded",
    });
    expect(evalReport.results[1]).toMatchObject({ status: "pass" });
  });
});

describe("wave 8: shim own-enumerable instance state", () => {
  for (const runtime of RUNTIMES) {
    it(`${runtime}: exposes Web API state through prototype accessors`, async () => {
      await withSandbox({ runtime, limits: LIMITS }, (sandbox) => {
        const result = sandbox.evaluate(`
          (function () {
            var socket = new WebSocket("wss://e.com/s");
            var worker = new Worker("https://e.com/w.js");
            var source = new EventSource("https://e.com/s");
            var channel = new MessageChannel();
            var broadcast = new BroadcastChannel("room");
            var request = new Request("https://e.com/", { method: "post" });
            var response = new Response("hi", { status: 201 });
            var notification = new Notification("title", { body: "body" });
            var peer = new RTCPeerConnection();
            var media = new MediaSource();
            var rect = new DOMRect(1, 2, 3, 4);
            var exception = new DOMException("msg", "NotFoundError");
            var instances = [
              socket, worker, source, channel, channel.port1, channel.port2,
              broadcast, request, response, notification, peer, media, rect,
              exception
            ];
            socket.binaryType = "arraybuffer";
            socket.onmessage = function handler() {};
            broadcast.onmessage = function handler() {};
            peer.onicecandidate = function handler() {};
            var urlDescriptor = Object.getOwnPropertyDescriptor(WebSocket.prototype, "url");
            var binaryDescriptor = Object.getOwnPropertyDescriptor(WebSocket.prototype, "binaryType");
            return {
              ownKeys: instances.map(function (item) { return Object.keys(item).length; }),
              socket: [socket.url, socket.readyState, socket.binaryType, typeof socket.onmessage],
              worker: [worker.url, worker.onmessage],
              source: [source.url, source.readyState],
              channel: [channel.port1 instanceof MessagePort, channel.port2 instanceof MessagePort],
              broadcast: [broadcast.name, typeof broadcast.onmessage],
              request: [request.url, request.method, request.headers instanceof Headers],
              response: [response.status, response.statusText, response instanceof Response],
              notification: [notification.title, notification.body],
              peer: [peer.signalingState, typeof peer.onicecandidate],
              media: [media.readyState, media.sourceBuffers.length],
              rect: [rect.x, rect.y, rect.width, rect.height, rect.right, rect.bottom],
              exception: [exception.name, exception.message, exception.code],
              urlDescriptor: [typeof urlDescriptor.get, typeof urlDescriptor.set, urlDescriptor.enumerable],
              binaryDescriptor: [typeof binaryDescriptor.get, typeof binaryDescriptor.set]
            };
          })()
        `);

        expect(result.ok).toBe(true);

        const value = recordOf(result.value);

        expect(value.ownKeys).toEqual(Array.from({ length: 14 }, () => 0));
        expect(value.socket).toEqual([
          "wss://e.com/s",
          0,
          "arraybuffer",
          "function",
        ]);
        expect(value.worker).toEqual(["https://e.com/w.js", null]);
        expect(value.source).toEqual(["https://e.com/s", 0]);
        expect(value.channel).toEqual([true, true]);
        expect(value.broadcast).toEqual(["room", "function"]);
        expect(value.request).toEqual(["https://e.com/", "POST", true]);
        expect(value.response).toEqual([201, "", true]);
        expect(value.notification).toEqual(["title", "body"]);
        expect(value.peer).toEqual(["stable", "function"]);
        expect(value.media).toEqual(["closed", 0]);
        expect(value.rect).toEqual([1, 2, 3, 4, 4, 6]);
        expect(value.exception).toEqual(["NotFoundError", "msg", 8]);
        expect(value.urlDescriptor).toEqual(["function", "undefined", true]);
        expect(value.binaryDescriptor).toEqual(["function", "function"]);
      });
    });
  }

  it("preserves network event dispatch through prototype handlers", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      sandbox.evaluate(`
        (function () {
          globalThis.__wsEvents = [];
          var socket = new WebSocket("wss://e.com/events");
          socket.onerror = function (event) {
            __wsEvents.push(event.type + ":" + (event.target === socket));
          };
          socket.onclose = function (event) {
            __wsEvents.push(event.type + ":" + (event.target === socket));
          };
        })()
      `);
      sandbox.advance(0);
      const result = sandbox.evaluate(
        "({ events: __wsEvents, state: new WebSocket('wss://e.com/events').readyState })"
      );

      expect(recordOf(result.value).events).toEqual([
        "error:true",
        "close:true",
      ]);
    });
  });

  it("keeps request/response/headers behavior after accessor migration", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const result = sandbox.evaluate(`
        (function () {
          var headers = new Headers([["X-Test", "1"]]);
          headers.append("x-test", "2");
          var request = new Request("https://e.com/x", {
            method: "post",
            headers: headers,
            body: "payload"
          });
          var response = new Response("ok", { status: 202, headers: { a: "b" } });
          return {
            header: headers.get("x-test"),
            requestBody: request.body,
            responseHeader: response.headers.get("a"),
            cloneStatus: response.clone().status
          };
        })()
      `);

      expect(result.value).toEqual({
        header: "1, 2",
        requestBody: "payload",
        responseHeader: "b",
        cloneStatus: 202,
      });
    });
  });
});
