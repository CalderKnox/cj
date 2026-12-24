import {
  DEFAULT_UNTRUSTED_HASH_LIMITS,
  UntrustedHashError,
  hashJson,
  hashUntrustedJson,
  sha256,
  stableStringify,
  stableStringifyUntrusted,
} from "@cj/engine";
import { describe, expect, it } from "vitest";

interface CyclicNode {
  self?: CyclicNode;
}

describe("P0-C untrusted hashing", () => {
  it("matches trusted hashing for plain JSON data and orders keys deterministically", () => {
    const value = {
      b: [1, "two", null, true],
      a: { z: 1, A: 2 },
      empty: undefined,
    };

    const expected = stableStringify({
      b: [1, "two", null, true],
      a: { z: 1, A: 2 },
    });
    const result = hashUntrustedJson(value);

    expect(result.ok).toBe(true);

    if (!result.ok) {
      throw new Error("expected untrusted hash success");
    }

    expect(result.serialized).toBe(expected);
    expect(result.hash).toHaveLength(64);
    expect(result.hash).toBe(
      hashJson({ b: [1, "two", null, true], a: { z: 1, A: 2 } })
    );
    expect(Object.getPrototypeOf(value.a)).toBe(Object.prototype);
    expect(Reflect.get(Object.prototype, "polluted")).toBeUndefined();
  });

  it("preserves own __proto__ keys without polluting host prototypes", () => {
    const value = Object.defineProperty({}, "__proto__", {
      value: { polluted: true },
      enumerable: true,
      writable: true,
      configurable: true,
    });

    const result = hashUntrustedJson(value);

    expect(result).toEqual({
      ok: true,
      serialized: '{"__proto__":{"polluted":true}}',
      hash: sha256('{"__proto__":{"polluted":true}}'),
    });
    expect(Reflect.get(Object.prototype, "polluted")).toBeUndefined();
  });

  it("rejects getters and toJSON callables without invoking them", () => {
    let getterTouched = false;
    let toJSONTouched = false;
    const withGetter = {};
    Object.defineProperty(withGetter, "secret", {
      enumerable: true,
      configurable: true,
      get() {
        getterTouched = true;

        return "leak";
      },
    });
    const withToJSON = {
      toJSON() {
        toJSONTouched = true;

        return { clean: true };
      },
    };

    expect(hashUntrustedJson(withGetter)).toMatchObject({
      ok: false,
      error: { code: "accessor", path: "$.secret" },
    });
    expect(hashUntrustedJson(withToJSON)).toMatchObject({
      ok: false,
      error: { code: "callable", path: "$.toJSON" },
    });
    expect(getterTouched).toBe(false);
    expect(toJSONTouched).toBe(false);

    // Audited trusted path still follows JSON semantics and invokes toJSON.
    // SAFETY: the trusted path accepts JSON-shaped values carrying toJSON; this
    // test intentionally exercises that callable side effect.
    expect(stableStringify(withToJSON as never)).toBe('{"clean":true}');
    expect(toJSONTouched).toBe(true);
    expect(() => stableStringifyUntrusted(withGetter)).toThrow(
      UntrustedHashError
    );
  });

  it("rejects Proxy traps, callable values, symbols, bigints and exotic objects", () => {
    let trapTouched = false;
    const proxy = new Proxy(
      {},
      {
        get() {
          trapTouched = true;
          throw new Error("get trap");
        },
        ownKeys() {
          trapTouched = true;
          throw new Error("ownKeys trap");
        },
        getOwnPropertyDescriptor() {
          trapTouched = true;
          throw new Error("descriptor trap");
        },
      }
    );

    expect(hashUntrustedJson(proxy)).toMatchObject({
      ok: false,
      error: { code: "proxy" },
    });
    expect(trapTouched).toBe(false);

    const cases = [
      [{ run: () => 1 }, "callable"],
      [[() => 1], "callable"],
      [{ value: Symbol("x") }, "unsupported"],
      [{ value: 10n }, "unsupported"],
      [new Date(0), "unsupported"],
      [new Map([["a", 1]]), "unsupported"],
      [/x/, "unsupported"],
      [{ value: Number.NaN }, "unsupported"],
      [{ value: Number.POSITIVE_INFINITY }, "unsupported"],
      [undefined, "unsupported"],
    ];

    for (const [value, code] of cases) {
      expect(hashUntrustedJson(value), String(code)).toMatchObject({
        ok: false,
        error: { code },
      });
    }
  });

  it("enforces depth, node, entry and string budgets with structured failures", () => {
    expect(
      hashUntrustedJson({ a: { b: { c: 1 } } }, { maxDepth: 2 })
    ).toMatchObject({
      ok: false,
      error: { code: "depth", path: "$.a.b.c" },
    });

    expect(
      hashUntrustedJson({ a: 1, b: 2, c: 3 }, { maxNodes: 2 })
    ).toMatchObject({
      ok: false,
      error: { code: "nodes" },
    });

    expect(hashUntrustedJson([1, 2, 3, 4, 5], { maxEntries: 4 })).toMatchObject(
      {
        ok: false,
        error: { code: "entries", path: "$" },
      }
    );

    expect(
      hashUntrustedJson({ a: 1, b: 2, c: 3, d: 4, e: 5 }, { maxEntries: 4 })
    ).toMatchObject({
      ok: false,
      error: { code: "entries", path: "$" },
    });

    expect(
      hashUntrustedJson({ t: "abcdef" }, { maxStringLength: 3 })
    ).toMatchObject({
      ok: false,
      error: { code: "string-length", path: "$.t" },
    });

    expect(
      hashUntrustedJson({ longkey: 1 }, { maxStringLength: 3 })
    ).toMatchObject({
      ok: false,
      error: { code: "key-length" },
    });

    expect(DEFAULT_UNTRUSTED_HASH_LIMITS).toMatchObject({
      maxDepth: 32,
      maxNodes: 100_000,
      maxEntries: 10_000,
      maxStringLength: 1_000_000,
    });
  });

  it("rejects invalid limit options and cycles", () => {
    for (const limits of [
      { maxDepth: 0 },
      { maxNodes: -1 },
      { maxEntries: 1.5 },
      { maxStringLength: Number.NaN },
    ]) {
      expect(() => hashUntrustedJson({}, limits)).toThrow(TypeError);
    }

    const cyclic: CyclicNode = {};
    cyclic.self = cyclic;

    expect(hashUntrustedJson(cyclic)).toMatchObject({
      ok: false,
      error: { code: "cycle", path: "$.self" },
    });

    const shared = { value: 1 };

    expect(hashUntrustedJson([shared, shared]).ok).toBe(true);
  });

  it("bounds own-property enumeration counts before sorting/reading descriptors", () => {
    const value: Record<string, number> = {};

    for (let index = 0; index < 6; index++) {
      Object.defineProperty(value, `hidden${index}`, {
        value: index,
        enumerable: false,
        writable: true,
        configurable: true,
      });
    }

    expect(hashUntrustedJson(value, { maxEntries: 5 })).toMatchObject({
      ok: false,
      error: { code: "entries", path: "$" },
    });
    expect(hashUntrustedJson(value, { maxEntries: 6 })).toMatchObject({
      ok: true,
      serialized: "{}",
    });
  });

  it("handles arrays with holes, undefined members and safe keys", () => {
    const holes: (number | undefined)[] = [];
    holes[0] = 1;
    holes[2] = 3;

    expect(hashUntrustedJson(holes)).toMatchObject({
      ok: true,
      serialized: "[1,null,3]",
    });
    expect(hashUntrustedJson({ a: undefined, b: 1 })).toMatchObject({
      ok: true,
      serialized: '{"b":1}',
    });
    expect(hashUntrustedJson({ "weird key": 1 })).toMatchObject({
      ok: true,
      serialized: '{"weird key":1}',
    });
  });
});
