import { resolveConfig } from "@cj/engine";
import type { JsonObject } from "@cj/engine/hash.js";
import { normalizeResultPayload } from "@cj/engine/runtime/normalize.js";
import { browserScriptUrl } from "@cj/engine/shim/environment.js";
import { describe, expect, it } from "vitest";

const FALLBACK_URL = "https://example.com/";

function malformedPayloads() {
  return [
    ["null", null],
    ["array", []],
    ["missing node", { truncated: false }],
    ["malformed node", { node: null, truncated: false }],
    ["node without a string type", { node: { type: 7 }, truncated: false }],
    [
      "non-boolean truncated marker",
      { node: { type: "undefined" }, truncated: "false" },
    ],
  ] as const;
}

function malformedLocations() {
  return [
    ["null config", null],
    ["array location", { location: [] }],
    ["non-string href", { location: { href: 7 } }],
    ["unparseable URL", { location: { href: "not a url" } }],
    [
      "non-http URL",
      { location: { href: ["java", "script:alert(1)"].join("") } },
    ],
  ] as const;
}

describe("shared runtime boundary: normalized result payload", () => {
  it("accepts a well-formed serialized result", () => {
    expect(
      normalizeResultPayload({
        node: { type: "number", value: 7 },
        truncated: false,
      })
    ).toEqual({ value: 7, truncated: false });
    expect(
      normalizeResultPayload({
        node: { type: "undefined" },
        truncated: true,
      })
    ).toEqual({ value: undefined, truncated: true });
  });

  it.each(malformedPayloads())("fails closed for a %s", (_label, payload) => {
    expect(normalizeResultPayload(payload)).toEqual({
      value: undefined,
      truncated: true,
    });
  });

  it("fails closed when reading guest bridge properties throws", () => {
    const payload = new Proxy(
      {},
      {
        get() {
          throw new Error("hostile bridge getter");
        },
      }
    );

    expect(normalizeResultPayload(payload)).toEqual({
      value: undefined,
      truncated: true,
    });
  });
});

describe("shared runtime boundary: browser script URL", () => {
  it("accepts a resolved profile URL", () => {
    const config = resolveConfig({
      location: { href: "https://collector.example/path?q=1" },
    });

    expect(browserScriptUrl(config)).toBe("https://collector.example/path?q=1");
  });

  it.each(malformedLocations())("fails closed for a %s", (_label, config) => {
    // SAFETY: these fixtures intentionally bypass resolveConfig to exercise
    // the raw shared boundary.
    expect(browserScriptUrl(config as JsonObject)).toBe(FALLBACK_URL);
  });

  it("fails closed when reading a profile property throws", () => {
    const config = {
      location: new Proxy(
        {},
        {
          get() {
            throw new Error("hostile profile getter");
          },
        }
      ),
    };

    expect(browserScriptUrl(config)).toBe(FALLBACK_URL);
  });
});
