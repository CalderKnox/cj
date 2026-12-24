import {
  createClosedRuntime,
  describeObservable,
  fingerprintResult,
  verifyEquivalence,
} from "@cj/engine";
import type {
  DecodedRecord,
  DecodedValue,
} from "@cj/engine/runtime/serialize.js";
import { describe, expect, it } from "vitest";

import { recordOf, withSandbox } from "./sandbox-fixture.js";

const LIMITS = { timeoutMs: 1000, maxResultDepth: 8, maxResultEntries: 50 };
const RUNTIMES = ["quickjs", "vm"] as const;

const addedOf: (value: DecodedValue) => DecodedRecord = (value) =>
  recordOf(recordOf(value).added);

// P3-B 观测扩展：自有属性描述符 / 函数 name-length / symbol 键。
//
// 设计：默认描述符（enumerable/writable/configurable 全为 true 的数据
// 属性、enumerable/configurable 全为 true 的 accessor）保持既有序列化
// 形状；只有非默认描述符才附加字段。因此普通对象与普通函数的指纹不变，
// 下面“regression”用例把改动前的指纹固定下来。
describe("own property descriptor observation", () => {
  it("distinguishes an array with extra keys from an ordinary array", async () => {
    const report = await verifyEquivalence("[]", "Object.assign([], { x: 1 })");

    expect(report.original.truncated).toBe(false);
    expect(report.restored.truncated).toBe(false);
    expect(report.status).toBe("different");
  });

  for (const runtime of RUNTIMES) {
    describe(runtime, () => {
      it("compares array descriptors without conflating arrays and records", async () => {
        await withSandbox({ runtime, limits: LIMITS }, (sandbox) => {
          const observe = (code: string) => {
            const result = sandbox.evaluate(code);

            expect(result, code).toMatchObject({ ok: true, truncated: false });

            return describeObservable(result.value);
          };

          expect(observe("[1, 2]")).toBe("[1,2]");
          expect(observe("[, 2]")).toBe("[[hole],2]");

          const extra = observe("Object.assign([], { x: 1 })");

          expect(extra).toBe(observe("Object.assign([], { x: 1 })"));
          expect(extra).not.toBe(observe("Object.assign([], { x: 2 })"));
          expect(extra).not.toBe(
            observe("Object.defineProperty([], 'x', {value:1})")
          );
          expect(extra).not.toBe(
            observe(
              "Object.assign(Object.defineProperty({}, 'length', {value:0,writable:true}), {x:1})"
            )
          );
          expect(observe("Object.assign(Array(2), { '01': 1 })")).toContain(
            '"01":1'
          );
          expect(
            observe("Object.assign(Array(2), { [Symbol('x')]: 1 })")
          ).toContain("@symbol:");
          expect(
            observe(
              "Object.defineProperty([], 'x', { get() { throw Error() } })"
            )
          ).toContain("accessor");
        });
      });

      it("fails closed on unreadable or over-budget array properties", async () => {
        await withSandbox({ runtime, limits: LIMITS }, (sandbox) => {
          for (const code of [
            "new Proxy([], { ownKeys() { throw Error() } })",
            "Object.assign(Array(49).fill(0), {x:1})",
            "Object.assign(Array(51), {x:1})",
          ]) {
            expect(sandbox.evaluate(code).truncated, code).toBe(true);
          }
        });
      });

      it("distinguishes a non-enumerable defineProperty from a plain assignment", async () => {
        await withSandbox({ runtime, limits: LIMITS }, (sandbox) => {
          const plain = sandbox.evaluate(
            "(function () { var o = {}; o.x = 1; return o; })()"
          );
          const hidden = sandbox.evaluate(
            "(function () { var o = {}; Object.defineProperty(o, 'x', { value: 1 }); return o; })()"
          );

          expect(describeObservable(plain.value)).toBe('{"x":1}');
          expect(recordOf(hidden.value).x).toEqual({
            $type: "property",
            value: 1,
            enumerable: false,
            writable: false,
            configurable: false,
          });
          expect(fingerprintResult(plain)).not.toBe(fingerprintResult(hidden));
        });
      });

      it("records enumerable / writable / configurable for non-default data properties", async () => {
        await withSandbox({ runtime, limits: LIMITS }, (sandbox) => {
          const writableOnly = sandbox.evaluate(
            "(function () { var o = {}; Object.defineProperty(o, 'x', { value: 1, enumerable: true, writable: true }); return o; })()"
          );
          const fullyDefault = sandbox.evaluate(
            "(function () { var o = {}; o.x = 1; return o; })()"
          );

          expect(recordOf(writableOnly.value).x).toEqual({
            $type: "property",
            value: 1,
            enumerable: true,
            writable: true,
            configurable: false,
          });
          expect(fingerprintResult(writableOnly)).not.toBe(
            fingerprintResult(fullyDefault)
          );
        });
      });

      it("distinguishes an accessor from a data property", async () => {
        await withSandbox({ runtime, limits: LIMITS }, (sandbox) => {
          const data = sandbox.evaluate(
            "(function () { var o = {}; Object.defineProperty(o, 'x', { value: 1 }); return o; })()"
          );
          const accessor = sandbox.evaluate(
            "(function () { var o = {}; Object.defineProperty(o, 'x', { get: function () { return 1; } }); return o; })()"
          );

          expect(recordOf(recordOf(data.value).x).$type).toBe("property");
          expect(recordOf(recordOf(accessor.value).x).$type).toBe("accessor");
          expect(recordOf(recordOf(accessor.value).x).get).toBe(true);
          expect(recordOf(recordOf(accessor.value).x).set).toBe(false);
          expect(recordOf(recordOf(accessor.value).x).enumerable).toBe(false);
          expect(recordOf(recordOf(accessor.value).x).configurable).toBe(false);
          expect(fingerprintResult(data)).not.toBe(fingerprintResult(accessor));
        });
      });

      it("distinguishes getter-only from setter-only accessors", async () => {
        await withSandbox({ runtime, limits: LIMITS }, (sandbox) => {
          const getter = sandbox.evaluate(
            "(function () { var o = {}; Object.defineProperty(o, 'x', { get: function () { return 1; } }); return o; })()"
          );
          const setter = sandbox.evaluate(
            "(function () { var o = {}; Object.defineProperty(o, 'x', { set: function (v) {} }); return o; })()"
          );

          expect(recordOf(recordOf(getter.value).x).get).toBe(true);
          expect(recordOf(recordOf(getter.value).x).set).toBe(false);
          expect(recordOf(recordOf(setter.value).x).get).toBe(false);
          expect(recordOf(recordOf(setter.value).x).set).toBe(true);
          expect(fingerprintResult(getter)).not.toBe(fingerprintResult(setter));
        });
      });

      it("observes symbol-keyed own properties and separates same-description symbols", async () => {
        await withSandbox({ runtime, limits: LIMITS }, (sandbox) => {
          const one = sandbox.evaluate(
            "(function () { var s = Symbol('x'); var o = {}; o[s] = 1; return o; })()"
          );
          const two = sandbox.evaluate(
            "(function () { var a = Symbol('x'); var b = Symbol('x'); var o = {}; o[a] = 1; o[b] = 2; return o; })()"
          );
          const wellKnown = sandbox.evaluate(
            "(function () { var o = {}; o[Symbol.iterator] = function it() {}; return o; })()"
          );

          expect(describeObservable(one.value)).toBe('{"@symbol:Symbol(x)":1}');
          expect(describeObservable(two.value)).toBe(
            '{"@symbol:Symbol(x)":1,"@symbol:Symbol(x)#2":2}'
          );
          expect(describeObservable(wellKnown.value)).toContain(
            "@symbol:Symbol.iterator"
          );
          expect(fingerprintResult(one)).not.toBe(fingerprintResult(two));
        });
      });
    });
  }

  it("distinguishes functions by name and length", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const alpha = sandbox.evaluate("(function alpha(a) { return a; })");
      const beta = sandbox.evaluate("(function beta(a) { return a; })");
      const alphaTwoArgs = sandbox.evaluate(
        "(function alpha(a, b) { return a; })"
      );

      expect(alpha.value).toEqual({
        $type: "function",
        name: "alpha",
        length: 1,
      });
      expect(fingerprintResult(alpha)).not.toBe(fingerprintResult(beta));
      expect(fingerprintResult(alpha)).not.toBe(
        fingerprintResult(alphaTwoArgs)
      );
    });
  });

  it("includes function length in log previews without changing zero-arity text", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      const zero = sandbox.evaluate("console.log(function () {}); 0");
      const one = sandbox.evaluate("console.log(function (a) {}); 0");

      expect(zero.logs).toEqual([{ level: "log", text: "[Function ]" }]);
      expect(one.logs).toEqual([{ level: "log", text: "[Function /1]" }]);
      expect(fingerprintResult(zero)).not.toBe(fingerprintResult(one));
    });
  });

  it("regression: ordinary object / function / accessor fingerprints are unchanged", async () => {
    await withSandbox({ runtime: "quickjs", limits: LIMITS }, (sandbox) => {
      // 这些常量是 P3-B 改动前的 fingerprintResult 值；默认描述符必须
      // 继续走原有形状，否则普通程序的指纹会整体漂移。
      expect(
        fingerprintResult(sandbox.evaluate("({a:1,b:[2,3],c:undefined})"))
      ).toBe(
        "8d2e55569ff0a9b9c6977c428524bdb6a23fb507748f878ee997713197c8e03c"
      );
      expect(
        fingerprintResult(
          sandbox.evaluate("(function f(a, b) { return a + b; })")
        )
      ).toBe(
        "a9f082205768629b7110fc1f21e1e0d99c372b6d97f14543ace8a87229714b93"
      );
      expect(
        fingerprintResult(sandbox.evaluate("({ get trap() { return 1; } })"))
      ).toBe(
        "b081aa1a5d12e9e60223467b064206b6c45ca9130c93a70131d88619160b4edf"
      );
    });
  });
});

describe("post-execution global descriptors", () => {
  it("observes non-enumerable and accessor global additions with their flags", async () => {
    const runtime = await createClosedRuntime();

    try {
      const hidden = runtime.measure(
        "Object.defineProperty(globalThis, '__hidden', { value: 1 }); 0"
      );

      expect(addedOf(hidden.state).__hidden).toEqual({
        "@@descriptor": "data",
        value: 1,
        enumerable: false,
        writable: false,
        configurable: false,
      });
    } finally {
      await runtime.dispose();
    }

    const accessorRuntime = await createClosedRuntime();

    try {
      const accessor = accessorRuntime.measure(
        "Object.defineProperty(globalThis, '__acc', { get: function () { return 1; } }); 0"
      );

      expect(addedOf(accessor.state).__acc).toMatchObject({
        "@@descriptor": "accessor",
        get: true,
        set: false,
        enumerable: false,
        configurable: false,
      });
    } finally {
      await accessorRuntime.dispose();
    }
  });

  it("no longer collapses a non-enumerable global with no global addition", async () => {
    const hidden = await createClosedRuntime();
    const none = await createClosedRuntime();

    try {
      expect(
        hidden.fingerprint(
          "Object.defineProperty(globalThis, '__hidden', { value: 1 }); 0"
        )
      ).not.toBe(none.fingerprint("0"));
    } finally {
      await hidden.dispose();
      await none.dispose();
    }
  });

  it("keeps a plain global assignment in its original shape", async () => {
    const runtime = await createClosedRuntime();

    try {
      const plain = runtime.measure("globalThis.__p = 1; 0");

      expect(addedOf(plain.state).__p).toBe(1);
    } finally {
      await runtime.dispose();
    }
  });

  it("distinguishes a registered symbol global from a same-description unique symbol", async () => {
    const registered = await createClosedRuntime();
    const unique = await createClosedRuntime();

    try {
      const registeredState = registered.measure(
        "globalThis[Symbol.for('x')] = 1; 0"
      ).state;
      const uniqueState = unique.measure(
        "globalThis[Symbol('x')] = 1; 0"
      ).state;

      expect(recordOf(registeredState).addedSymbols).toHaveProperty(
        "Symbol.for(x)"
      );
      expect(recordOf(uniqueState).addedSymbols).toHaveProperty("Symbol(x)");
      expect(
        registered.fingerprint("globalThis[Symbol.for('x')] = 1; 0")
      ).not.toBe(unique.fingerprint("globalThis[Symbol('x')] = 1; 0"));
    } finally {
      await registered.dispose();
      await unique.dispose();
    }
  });
});

describe("equivalence observable disclosure", () => {
  it("describes partial function/accessor/descriptor observation accurately", async () => {
    const report = await verifyEquivalence("1", "1", { replays: 1 });

    expect(report.observable.functions).toMatch(
      /name\+length at serialization boundaries/
    );
    expect(report.observable.functions).toMatch(/identity opaque/);
    expect(report.observable.accessors).toMatch(
      /descriptor presence and flags observed/
    );
    expect(report.observable.accessors).toMatch(
      /return values and call order\/count opaque/
    );
    expect(report.observable.descriptors).toMatch(/non-enumerable/);
    expect(report.observable.descriptors).toMatch(/symbol-keyed/);
  });
});

describe("vm bridge determinism", () => {
  it("keeps temporary bridge handles out of snapshots and fingerprints", async () => {
    const first = await createClosedRuntime({ runtime: "vm" });
    const second = await createClosedRuntime({ runtime: "vm" });

    try {
      const measured = first.measure("0");
      const state = measured.state;

      if (!state) {
        throw new Error("expected a state snapshot");
      }

      const added = recordOf(recordOf(state).added);
      const leaked = Object.keys(added).filter((name) =>
        name.startsWith("__cj")
      );

      expect(leaked).toEqual([]);
      expect(measured.fingerprint).toBe(second.fingerprint("0"));
      expect(measured.fingerprint).toBe(first.fingerprint("0"));
    } finally {
      await first.dispose();
      await second.dispose();
    }
  });
});
