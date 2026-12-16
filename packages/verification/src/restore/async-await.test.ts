import { parse } from "@babel/parser";
import type { ParserOptions } from "@babel/parser";
import traverse from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import { transformSync } from "@cj/core/utils/babel.js";
import { verifyEquivalence } from "@cj/engine/equivalence.js";
import { summarizeDecisions } from "@cj/restore/model/decision.js";
import { createStats } from "@cj/restore/model/stats.js";
import type { TransformStats } from "@cj/restore/model/stats.js";
import { rebuildBundle } from "@cj/restore/rebuild.js";
import {
  ASYNC_AWAIT_PASS,
  asyncAwaitPass,
  runAsyncAwait,
} from "@cj/restore/transformer/async/await.js";
import { describe, expect, it } from "vitest";

import {
  ASYNC_AWAIT_BENCHMARK,
  ASYNC_AWAIT_CASE_MODULE,
  ASYNC_AWAIT_VARIANTS,
  generateAsyncAwaitCase,
} from "../reconstruction/cases/async.js";
import { validateCaseModule } from "../reconstruction/cases/contract.js";
import { asPluginItem, decisionLogOf } from "./pass-fixtures.js";

const PARSER_OPTIONS: ParserOptions = { sourceType: "script" };

function prepare(code: string) {
  const ast = parse(code, PARSER_OPTIONS);
  let programPath: NodePath<t.Program> | null = null;

  traverse(ast, {
    Program(path) {
      programPath = path;
      path.stop();
    },
  });

  if (!programPath) {
    throw new Error("expected a Program path");
  }

  return programPath;
}

function runPass(code: string, stats: TransformStats = createStats()) {
  const programPath = prepare(code);

  runAsyncAwait(programPath, stats);

  return stats;
}

function transformWithPass(
  code: string,
  stats: TransformStats = createStats()
) {
  const result = transformSync(code, {
    filename: "async-await-fixture.js",
    sourceType: "script",
    plugins: [asPluginItem(asyncAwaitPass({ stats }))],
  });

  return { code: result?.code ?? "", stats };
}

function decisionsOf(stats: TransformStats, verdict: string) {
  return stats.decisions.entries.filter((entry) => entry.verdict === verdict);
}

function variantIndex(name: string) {
  return ASYNC_AWAIT_VARIANTS.findIndex((variant) => variant.name === name);
}

describe("asyncAwait pass · accept", () => {
  for (const variant of ASYNC_AWAIT_VARIANTS.filter(
    (entry) => entry.verdict === "accept"
  )) {
    it(`rewrites ${variant.name} and stays closed-runtime equivalent`, async () => {
      const testCase = generateAsyncAwaitCase({
        seed: 3,
        index: variantIndex(variant.name),
      });
      const { code, stats } = transformWithPass(testCase.obfuscated);
      const accepts = decisionsOf(stats, "accept");

      expect(accepts).toHaveLength(1);
      expect(accepts[0]).toMatchObject({
        pass: ASYNC_AWAIT_PASS,
        verdict: "accept",
        check: variant.check,
        code: null,
      });
      expect(code).toContain("async function");
      expect(code).toContain("await ");

      const oracle = await verifyEquivalence(testCase.original, code, {
        replays: 2,
      });

      expect(oracle.status).toBe("equivalent");
    });
  }

  it("emits try/catch for .catch and try/finally for .finally", () => {
    const catchCase = generateAsyncAwaitCase({
      seed: 1,
      index: variantIndex("accept-native-catch"),
    });
    const finallyCase = generateAsyncAwaitCase({
      seed: 1,
      index: variantIndex("accept-native-finally"),
    });

    expect(transformWithPass(catchCase.obfuscated).code).toContain("catch (");
    expect(transformWithPass(finallyCase.obfuscated).code).toContain("finally");
  });

  it("accepts arrow callbacks and keeps behavior equivalent", async () => {
    const obfuscated = `function f() {
  return Promise.resolve(2).then((v) => {
    console.log(v * 2);
    return v * 2;
  });
}
f();`;
    const original = `async function f() {
  var v = await Promise.resolve(2);
  console.log(v * 2);
  return v * 2;
}
f();`;
    const { code, stats } = transformWithPass(obfuscated);

    expect(decisionsOf(stats, "accept")).toHaveLength(1);
    expect(code).toContain("await ");

    const oracle = await verifyEquivalence(original, code, { replays: 2 });

    expect(oracle.status).toBe("equivalent");
  });

  it("is deterministic across runs", () => {
    const testCase = generateAsyncAwaitCase({
      seed: 9,
      index: variantIndex("accept-native-chain"),
    });
    const first = transformWithPass(testCase.obfuscated);
    const second = transformWithPass(testCase.obfuscated);

    expect(first.code).toBe(second.code);
    expect(first.stats.decisions.entries).toEqual(
      second.stats.decisions.entries
    );
    expect(
      first.stats.decisions.entries.map((entry) => entry.anchorId)
    ).toEqual(second.stats.decisions.entries.map((entry) => entry.anchorId));
  });

  it("still accepts unrelated optional calls and method names", () => {
    const code = `function f() {
  return Promise.resolve(1).then(function (v) { return v; });
}
var helpers = { inspect: function () { return 1; } };
helpers?.inspect();
var q = 1;
console.log(q);`;
    const { code: output, stats } = transformWithPass(code);

    expect(decisionsOf(stats, "accept")).toHaveLength(1);
    expect(output).toContain("async function f");
  });

  it("does not touch output when no candidate matches", () => {
    const code = "function f(a) { return a + 1; } console.log(f(2));";
    const baseline = transformSync(code, {
      filename: "no-candidate.js",
      sourceType: "script",
      plugins: [],
    })?.code;
    const stats = createStats();
    const result = transformWithPass(code, stats);

    expect(result.code).toBe(baseline);
    expect(stats.decisions.entries).toHaveLength(0);
    expect(summarizeDecisions(stats.decisions).total).toBe(0);
  });
});

describe("asyncAwait pass · refuse", () => {
  for (const variant of ASYNC_AWAIT_VARIANTS.filter(
    (entry) => entry.verdict === "refuse"
  )) {
    it(`rejects ${variant.name} with ${variant.check}/${variant.code}`, () => {
      const testCase = generateAsyncAwaitCase({
        seed: 5,
        index: variantIndex(variant.name),
      });
      const baseline = transformSync(testCase.obfuscated, {
        filename: "async-await-refuse.js",
        sourceType: "script",
        plugins: [],
      })?.code;
      const { code, stats } = transformWithPass(testCase.obfuscated);
      const rejects = decisionsOf(stats, "reject");

      expect(code).toBe(baseline);
      expect(decisionsOf(stats, "accept")).toHaveLength(0);
      expect(rejects.length).toBeGreaterThan(0);
      expect(
        rejects.some(
          (entry) =>
            entry.pass === ASYNC_AWAIT_PASS &&
            entry.check === variant.check &&
            entry.code === variant.code
        )
      ).toBe(true);
    });
  }

  it("records stable anchors across independent runs", () => {
    const code = `function f() {
  return Promise.resolve(1).then(function (v) { return this.x + v; });
}`;
    const first = runPass(code);
    const second = runPass(code);

    expect(first.decisions.entries).toEqual(second.decisions.entries);
    expect(first.decisions.entries[0]?.anchorId).toBe(
      second.decisions.entries[0]?.anchorId
    );
  });

  it("records an unsupported-body rejection for extra statements", () => {
    const stats = runPass(
      "function f() { log(); return Promise.resolve(1).then(function (v) { return v; }); }"
    );
    const reject = decisionsOf(stats, "reject")[0];

    expect(reject).toMatchObject({
      pass: ASYNC_AWAIT_PASS,
      check: "supported-body",
      code: "unsupported-body",
    });
  });

  it("rejects prototype rewrites via optional-chain defineProperty", () => {
    for (const statement of [
      'Object?.defineProperty(Promise.prototype, "then", { value: function () {} });',
      'Object.defineProperty(Promise?.prototype, "then", { value: function () {} });',
    ]) {
      const stats = runPass(`function f() {
  return Promise.resolve(1).then(function (v) { return v; });
}
${statement}`);
      const reject = decisionsOf(stats, "reject")[0];

      expect(reject).toMatchObject({
        pass: ASYNC_AWAIT_PASS,
        check: "native-promise",
        code: "promise-prototype-rewritten",
      });
    }
  });

  it("rejects global-object Promise writes through define APIs", () => {
    for (const statement of [
      'Reflect.set(globalThis, "Promise", function () {});',
      'Reflect.defineProperty(globalThis, "Promise", { value: function () {} });',
      "Object.assign(globalThis, { Promise: function () {} });",
      "Object.defineProperties(globalThis, { Promise: { value: function () {} } });",
      'Object?.defineProperty(globalThis, "Promise", { value: function () {} });',
    ]) {
      const stats = runPass(`function f() {
  return Promise.resolve(1).then(function (v) { return v; });
}
${statement}`);
      const reject = decisionsOf(stats, "reject")[0];

      expect(reject).toMatchObject({
        pass: ASYNC_AWAIT_PASS,
        check: "native-promise",
        code: "promise-reassigned",
      });
    }
  });

  it("rejects dynamic-key Promise writes through define APIs", () => {
    for (const statement of [
      'var key = "Promise"; Object.defineProperty(globalThis, key, { value: function () {} });',
      'var key = "Promise"; Reflect.set(globalThis, key, function () {});',
      'var key = "Promise"; Reflect.defineProperty(globalThis, key, { value: function () {} });',
      "var key = `Promise`; Object.defineProperty(globalThis, `${key}`, { value: function () {} });",
      'var key = "Promise"; Object.assign(globalThis, { [key]: function () {} });',
      'var key = "Promise"; Object.defineProperties(globalThis, { [key]: { value: function () {} } });',
      'var key = "Promise"; Object.defineProperty(window, key, { value: function () {} });',
    ]) {
      const stats = runPass(`function f() {
  return Promise.resolve(1).then(function (v) { return v; });
}
${statement}`);
      const reject = decisionsOf(stats, "reject")[0];

      expect(reject).toMatchObject({
        pass: ASYNC_AWAIT_PASS,
        check: "native-promise",
        code: "promise-reassigned",
      });
    }
  });

  it("still accepts static non-Promise define APIs on global objects", () => {
    for (const statement of [
      'Object.defineProperty(globalThis, "helper", { value: 1 });',
      "Object.assign(globalThis, { helper: 1 });",
      "Object.defineProperties(globalThis, { helper: { value: 1 } });",
    ]) {
      const { stats } = transformWithPass(`function f() {
  return Promise.resolve(1).then(function (v) { return v; });
}
${statement}`);

      expect(decisionsOf(stats, "accept")).toHaveLength(1);
    }
  });

  it("rejects queueMicrotask aliases", () => {
    for (const statement of [
      "var q = globalThis.queueMicrotask; q(function () {});",
      "const { queueMicrotask: q } = globalThis; q(function () {});",
      "var q = queueMicrotask; q(function () {});",
    ]) {
      const stats = runPass(`function f() {
  return Promise.resolve(1).then(function (v) { return v; });
}
${statement}`);
      const reject = decisionsOf(stats, "reject")[0];

      expect(reject).toMatchObject({
        pass: ASYNC_AWAIT_PASS,
        check: "microtask-order",
        code: "tick-sensitive",
      });
    }
  });

  it("rejects queueMicrotask aliases formed via assignment or complex expressions", () => {
    for (const statement of [
      "var q; q = globalThis.queueMicrotask; q(function () {});",
      "q = globalThis.queueMicrotask; q(function () {});",
      "var q = globalThis.queueMicrotask ?? fallback; q(function () {});",
      "var fallback = function () {}; var q = fallback || queueMicrotask; q(function () {});",
      "var q = Math.random() ? globalThis.queueMicrotask : fallback; q(function () {});",
      "var q = (0, globalThis.queueMicrotask); q(function () {});",
      "var a = globalThis.queueMicrotask; var q = a; q(function () {});",
      "globalThis.q = globalThis.queueMicrotask; q(function () {});",
      "var q = queueMicrotask.bind(globalThis); q(function () {});",
    ]) {
      const stats = runPass(`function f() {
  return Promise.resolve(1).then(function (v) { return v; });
}
var fallback = function () {};
${statement}`);
      const reject = decisionsOf(stats, "reject")[0];

      expect(reject).toMatchObject({
        pass: ASYNC_AWAIT_PASS,
        check: "microtask-order",
        code: "tick-sensitive",
      });
    }
  });

  it("still accepts assignments and complex expressions unrelated to queueMicrotask", () => {
    const { stats } = transformWithPass(`function f() {
  return Promise.resolve(1).then(function (v) { return v; });
}
var q;
q = 1;
var k = globalThis.queueMicrotaskName ?? 2;
console.log(q, k);`);

    expect(decisionsOf(stats, "accept")).toHaveLength(1);
  });

  it("rejects prototype rewrites via Object.defineProperty", () => {
    const stats = runPass(
      'Object.defineProperty(Promise.prototype, "then", { value: Promise.prototype.then }); function f() { return Promise.resolve(1).then(function (v) { return v; }); }'
    );
    const reject = decisionsOf(stats, "reject")[0];

    expect(reject).toMatchObject({
      pass: ASYNC_AWAIT_PASS,
      check: "native-promise",
      code: "promise-prototype-rewritten",
    });
  });

  it("rejects optional-chain microtask usage outside the candidate chain", () => {
    const stats = runPass(`function f() {
  return Promise.resolve(1).then(function (v) { return v; });
}
var pending;
pending?.then(function () {});`);
    const reject = decisionsOf(stats, "reject")[0];

    expect(reject).toMatchObject({
      pass: ASYNC_AWAIT_PASS,
      check: "microtask-order",
      code: "tick-sensitive",
    });
  });

  it("rejects global-object-qualified microtask and Promise usage", () => {
    for (const statement of [
      "globalThis.queueMicrotask(function () {});",
      "globalThis.Promise.resolve(2);",
    ]) {
      const stats = runPass(`function f() {
  return Promise.resolve(1).then(function (v) { return v; });
}
${statement}`);
      const reject = decisionsOf(stats, "reject")[0];

      expect(reject).toMatchObject({
        pass: ASYNC_AWAIT_PASS,
        check: "microtask-order",
        code: "tick-sensitive",
      });
    }
  });
});

describe("asyncAwait production wiring", () => {
  it("reconstructs an async IIFE in the rebuild pipeline", () => {
    const input =
      "(function () { return Promise.resolve(1).then(function (v) { return v + 1; }); })();";
    const result = rebuildBundle(input, { adjudication: "full" });
    const entries = decisionLogOf(result).entries.filter(
      (entry) => entry.pass === ASYNC_AWAIT_PASS
    );

    expect(result.audit.status).toBe("verified");
    expect(entries.some((entry) => entry.verdict === "accept")).toBe(true);
    expect(result.code).toContain("async");
    expect(result.code).toContain("await");
  });
});

describe("asyncAwait case module (P3-C contract)", () => {
  it("validates and generates deterministic cases", () => {
    const module = validateCaseModule(ASYNC_AWAIT_CASE_MODULE);

    expect(module.id).toBe("async-await");
    expect(module.kind).toBe("async-await");
    expect(module.resolver).toBe("runAsyncAwait");
    expect(module.variants).toHaveLength(ASYNC_AWAIT_VARIANTS.length);
    expect(ASYNC_AWAIT_BENCHMARK.metric).toBe("asyncAwaitCanonicalExactRate");

    const first = ASYNC_AWAIT_VARIANTS.map((_, index) =>
      generateAsyncAwaitCase({ seed: 7, index })
    );
    const second = ASYNC_AWAIT_VARIANTS.map((_, index) =>
      generateAsyncAwaitCase({ seed: 7, index })
    );

    expect(first).toEqual(second);
    expect(new Set(first.map((entry) => entry.id)).size).toBe(first.length);

    for (const testCase of first) {
      expect(testCase.kind).toBe("async-await");
      expect(testCase.original.length).toBeGreaterThan(0);
      expect(testCase.obfuscated.length).toBeGreaterThan(0);
      expect(testCase.config.expected.check).toBeTruthy();
      expect(testCase.provenance.originalHash).toMatch(/^[a-f0-9]{64}$/);
      expect(testCase.provenance.obfuscatedHash).toMatch(/^[a-f0-9]{64}$/);
      expect(testCase.provenance.configHash).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it("uses the same expected check/code as the pass decisions", () => {
    for (let index = 0; index < ASYNC_AWAIT_VARIANTS.length; index++) {
      const variant = ASYNC_AWAIT_VARIANTS[index];

      if (!variant) {
        throw new Error(`missing async-await variant at index ${index}`);
      }

      const testCase = generateAsyncAwaitCase({ seed: 2, index });
      const { stats } = transformWithPass(testCase.obfuscated);
      const expected = testCase.config.expected;
      const verdict = variant.verdict === "refuse" ? "reject" : "accept";
      const entries = decisionsOf(stats, verdict);

      expect(
        entries.some(
          (entry) =>
            entry.check === expected.check && entry.code === expected.code
        )
      ).toBe(true);
    }
  });
});
