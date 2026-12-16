import { runAbstractInterpretation } from "@cj/analysis/abstract-interpretation.js";
import { buildDataFlow } from "@cj/analysis/dataflow.js";
import { normalizeDynamicObservations } from "@cj/analysis/dynamic.js";
import { buildProgramIR } from "@cj/analysis/ir.js";
import { inferTypes } from "@cj/analysis/type-system.js";
import type { TypeSystemResult } from "@cj/analysis/type-system.js";
import { describe, expect, it } from "vitest";

import { buildFixture } from "./helpers.js";

const defined = <T>(value: T | null | undefined) => {
  if (value == null) {
    throw new Error("expected a defined value");
  }

  return value;
};

function analyze(code: string) {
  const fixture = buildFixture(code);
  const ir = buildProgramIR(fixture);
  const abstractResults = new Map<
    number,
    ReturnType<typeof runAbstractInterpretation>
  >();
  const dataflowResults = new Map<number, ReturnType<typeof buildDataFlow>>();

  for (const cfg of fixture.functions) {
    const references = defined(ir.referencesById.get(cfg.id));

    abstractResults.set(
      cfg.id,
      runAbstractInterpretation(cfg, {
        references,
        table: references.table,
      })
    );
    dataflowResults.set(cfg.id, buildDataFlow(cfg, { references }));
  }

  return {
    fixture,
    ir,
    abstractResults,
    dataflowResults,
    types: inferTypes({
      programCFG: fixture,
      ir,
      abstractResults,
      dataflowResults,
    }),
  };
}

function bindingOf(types: TypeSystemResult, name: string) {
  for (const fn of types.functions) {
    for (const binding of fn.bindings) {
      if (binding.name === name) {
        return binding;
      }
    }
  }

  return null;
}

describe(inferTypes, () => {
  it("infers primitive types from abstract values", () => {
    const { types } = analyze(`
      function f() {
        const n = 1;
        const s = "x";
        const b = true;
        return n + s + b;
      }
    `);

    expect(bindingOf(types, "n")?.types).toEqual(["number"]);
    expect(bindingOf(types, "s")?.types).toEqual(["string"]);
    expect(bindingOf(types, "b")?.types).toEqual(["boolean"]);
    expect(bindingOf(types, "n")?.confidence).toBe("high");
    expect(types.complete).toBe(true);
  });

  it("infers object kinds and function declarations", () => {
    const { types } = analyze(`
      function helper() { return 1; }
      function f() {
        const object = {};
        const list = [];
        return [object, list, helper];
      }
    `);

    expect(bindingOf(types, "object")?.types).toEqual(["object"]);
    expect(bindingOf(types, "list")?.types).toEqual(["array"]);
    expect(bindingOf(types, "helper")?.types).toContain("function");
  });

  it("keeps unions instead of over-claiming a single type", () => {
    const { types } = analyze(`
      function f(c) {
        let x = 1;
        if (c) { x = "s"; }
        return x;
      }
    `);
    const binding = defined(bindingOf(types, "x"));

    expect(binding).toBeTruthy();
    expect(binding.types).toEqual(["number", "string"]);
    expect(binding.confidence).toBe("medium");
  });

  it("summarizes function effects", () => {
    const { types } = analyze(`
      function f(a) {
        if (a) {
          eval("1");
        }
      }
    `);
    const fn = defined(types.functions.find((entry) => entry.name === "f"));

    expect(fn.effects.effect).not.toBe("none");
    expect(fn.effects.counts.meta ?? 0).toBeGreaterThanOrEqual(0);
  });

  it("flags a call to a statically non-callable identifier", () => {
    const { types } = analyze(`
      function f() {
        let x = 1;
        x();
      }
    `);

    expect(
      types.diagnostics.some(
        (entry) =>
          entry.code === "type/call-non-function" &&
          entry.type === "number" &&
          entry.name === "x"
      )
    ).toBe(true);
  });

  it("uses injected runtime values as dynamic-assisted type evidence", () => {
    const { fixture, ir, abstractResults, dataflowResults } = analyze(`
      function f(x) { return x; }
      function g() { return flag; }
    `);
    const dynamic = normalizeDynamicObservations(
      {
        sourceHash: "source-v1",
        complete: true,
        inputs: {
          globals: { flag: true },
          functions: { f: [42] },
        },
      },
      {},
      { sourceHash: "source-v1" }
    );
    const types = inferTypes({
      programCFG: fixture,
      ir,
      abstractResults,
      dataflowResults,
      dynamic,
    });

    expect(bindingOf(types, "x")?.types).toContain("number");
    expect(bindingOf(types, "flag")?.types).toEqual(["boolean"]);
    expect(types.stats.runtime).toBeGreaterThanOrEqual(2);
    expect(types.stats.runtimeRejected).toBe(0);
    expect(types.complete).toBe(true);
  });

  it("rejects dynamic evidence with a stale fingerprint", () => {
    const { fixture, ir, abstractResults, dataflowResults } = analyze(`
      function f() { return flag; }
    `);
    const dynamic = normalizeDynamicObservations(
      {
        sourceHash: "source-v1",
        complete: true,
        inputs: { globals: { flag: true } },
      },
      {},
      { sourceHash: "source-v2" }
    );
    const types = inferTypes({
      programCFG: fixture,
      ir,
      abstractResults,
      dataflowResults,
      dynamic,
    });

    expect(types.stats.runtime).toBe(0);
    expect(types.stats.runtimeRejected).toBe(1);
    expect(types.complete).toBe(false);
    expect(types.limitations).toContain("types-dynamic-evidence-incomplete");
    expect(types.limitations).toContain("types-dynamic-stale");
  });

  it("rejects raw dynamic input that bypasses fingerprint validation", () => {
    const { fixture, ir, abstractResults, dataflowResults } = analyze(`
      function f() { return flag; }
    `);
    const types = inferTypes({
      programCFG: fixture,
      ir,
      abstractResults,
      dataflowResults,
      dynamic: { complete: true, inputs: { globals: { flag: true } } },
    });

    expect(types.stats.runtime).toBe(0);
    expect(types.stats.runtimeRejected).toBe(1);
    expect(types.complete).toBe(false);
    expect(types.limitations).toContain("types-dynamic-evidence-incomplete");
  });

  it("does not attach whole-object runtime arguments to destructured bindings", () => {
    const { fixture, ir, abstractResults, dataflowResults } = analyze(`
      function f({ a, b }) { return a + b; }
    `);
    const dynamic = normalizeDynamicObservations(
      {
        sourceHash: "source-v1",
        complete: true,
        inputs: { functions: { f: [{ a: 1, b: "s" }] } },
      },
      {},
      { sourceHash: "source-v1" }
    );
    const types = inferTypes({
      programCFG: fixture,
      ir,
      abstractResults,
      dataflowResults,
      dynamic,
    });

    expect(bindingOf(types, "a")?.types ?? []).not.toContain("object");
    expect(bindingOf(types, "b")?.types ?? []).not.toContain("object");
    expect(types.stats.runtime).toBe(0);
  });

  it("keeps positional argument slots aligned after a destructured parameter", () => {
    const { fixture, ir, abstractResults, dataflowResults } = analyze(`
      function f({ a, b }, c) { return c + a + b; }
    `);
    const dynamic = normalizeDynamicObservations(
      {
        sourceHash: "source-v1",
        complete: true,
        inputs: { functions: { f: [{ a: 1, b: 2 }, 42] } },
      },
      {},
      { sourceHash: "source-v1" }
    );
    const types = inferTypes({
      programCFG: fixture,
      ir,
      abstractResults,
      dataflowResults,
      dynamic,
    });

    expect(bindingOf(types, "c")?.types).toContain("number");
    expect(bindingOf(types, "a")?.types ?? []).not.toContain("object");
    expect(types.stats.runtime).toBe(1);
  });

  it("binds a direct default parameter to its runtime slot", () => {
    const { fixture, ir, abstractResults, dataflowResults } = analyze(`
      function f(x = 1) { return x; }
    `);
    const dynamic = normalizeDynamicObservations(
      {
        sourceHash: "source-v1",
        complete: true,
        inputs: { functions: { f: [42] } },
      },
      {},
      { sourceHash: "source-v1" }
    );
    const types = inferTypes({
      programCFG: fixture,
      ir,
      abstractResults,
      dataflowResults,
      dynamic,
    });

    expect(bindingOf(types, "x")?.types).toContain("number");
    expect(types.stats.runtime).toBe(1);
  });

  it("fails closed when abstract results are missing", () => {
    const fixture = buildFixture("function f() { return 1; }");
    const types = inferTypes({ programCFG: fixture });

    expect(types.complete).toBe(false);
    expect(types.limitations).toContain("types-abstract-missing");
  });

  it("is deterministic", () => {
    const { fixture, ir } = analyze("function f(c) { return c ? 1 : 2; }");

    expect(JSON.stringify(inferTypes({ programCFG: fixture, ir }))).toBe(
      JSON.stringify(inferTypes({ programCFG: fixture, ir }))
    );
  });
});
