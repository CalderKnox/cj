import { describe, it, expect } from "vitest";

import {
  analyzeLiveness,
  analyzeReachingDefinitions,
  buildDataFlow,
  collectDefinitions,
} from "../../../src/restore/analysis/dataflow.js";
import { buildFixture, findFunction } from "./helpers.js";

/**
 * @param {string} code
 * @param {string | null} [name]
 */
function analyze(code, name = "f") {
  const fixture = buildFixture(code);
  const cfg = findFunction(fixture.functions, name);
  const references = fixture.referencesFor(cfg);
  const definitions = collectDefinitions(references);
  const reaching = analyzeReachingDefinitions(cfg, { references, definitions });
  const liveness = analyzeLiveness(cfg, { references, definitions });

  return { fixture, cfg, references, definitions, reaching, liveness };
}

/**
 * @param {{ definitions: object[] }} result
 * @param {string} id
 */
function defById(result, id) {
  return result.definitions.find((definition) => definition.id === id) ?? null;
}

/**
 * @param {{ inStates: Map<number, Set<string>>, definitions: object[] }} result
 * @param {number} nodeId
 */
function reachingAt(result, nodeId) {
  const state = result.inStates.get(nodeId) ?? new Set();

  return [...state].map((id) => defById(result, id)).filter(Boolean);
}

/**
 * @param {object[]} references
 * @param {string} name
 */
function readNodeId(references, name) {
  const read = references.reads.find((record) => record.name === name);

  if (!read) {
    throw new Error(`no read named ${name}`);
  }

  return read.nodeId;
}

/**
 * @param {object} cfg
 * @param {string} kind
 */
function nodeOfKind(cfg, kind) {
  const node = cfg.nodes.find((entry) => entry.kind === kind);

  if (!node) {
    throw new Error(`no node of kind ${kind}`);
  }

  return node;
}

describe(collectDefinitions, () => {
  it("keeps declaration ids and assigns deterministic write ids", () => {
    const { definitions } = analyze(`
      function f() {
        let x = 0;
        x = 1;
        x++;
        return x;
      }
    `);

    const declarations = definitions.filter(
      (definition) => definition.kind === "declaration"
    );

    const writes = definitions.filter(
      (definition) => definition.kind !== "declaration"
    );

    expect(declarations).toHaveLength(1);
    expect(declarations[0].id).toBe("d0");
    expect(writes.map((definition) => definition.id)).toEqual(["w0", "w1"]);
    expect(writes.map((definition) => definition.kind)).toEqual([
      "assignment",
      "update",
    ]);
    expect(writes.map((definition) => definition.operator)).toEqual([
      "=",
      "++",
    ]);
  });

  it("classifies parameters, hoists, imports and catch bindings", () => {
    const { definitions, cfg } = analyze(`
      function f(a) {
        try { throw new Error("boom"); } catch (e) { return e; }
        var v = a;
        return v;
      }
    `);

    const byKind = new Map();

    for (const definition of definitions) {
      byKind.set(definition.kind, [
        ...(byKind.get(definition.kind) ?? []),
        definition,
      ]);
    }

    expect(byKind.get("param")?.[0].nodeId).toBe(cfg.entry);
    expect(byKind.get("catch")?.[0].name).toBe("e");
    expect(byKind.get("var-hoist")?.[0].nodeId).toBe(cfg.entry);
  });
});

describe(analyzeReachingDefinitions, () => {
  it("keeps only the nearest definition of a straight-line reassignment", () => {
    const result = analyze(`
      function f() {
        let x = 1;
        x = 2;
        const y = x;
        return y;
      }
    `);

    const at = reachingAt(result.reaching, readNodeId(result.references, "x"));
    expect(at).toHaveLength(1);
    expect(at[0].kind).toBe("assignment");
    expect(at[0].operator).toBe("=");
    expect(at[0].nodeId).toBe(result.references.writes[0].nodeId);
  });

  it("joins both branch definitions after an if/else merge", () => {
    const result = analyze(`
      function f(c) {
        let x = 0;
        if (c) { x = 1; } else { x = 2; }
        return x;
      }
    `);

    const at = reachingAt(result.reaching, readNodeId(result.references, "x"));
    const writes = at.filter((definition) => definition.kind === "assignment");
    expect(writes).toHaveLength(2);
    expect(new Set(writes.map((definition) => definition.nodeId)).size).toBe(2);
    expect(at.some((definition) => definition.kind === "declaration")).toBe(
      false
    );
  });

  it("propagates loop body definitions back to the loop test and converges", () => {
    const result = analyze(`
      function f(n) {
        let s = 0;
        let i = 0;
        while (i < n) { s = s + i; i = i + 1; }
        return s;
      }
    `);

    expect(result.reaching.converged).toBe(true);
    expect(result.reaching.iterations).toBeGreaterThan(0);

    const at = reachingAt(result.reaching, nodeOfKind(result.cfg, "test").id);
    const forI = at.filter((definition) => definition.name === "i");
    expect(forI.some((definition) => definition.kind === "declaration")).toBe(
      true
    );
    expect(forI.some((definition) => definition.kind === "assignment")).toBe(
      true
    );

    const forS = at.filter((definition) => definition.name === "s");
    expect(forS.some((definition) => definition.kind === "declaration")).toBe(
      true
    );
    expect(forS.some((definition) => definition.kind === "assignment")).toBe(
      true
    );
  });

  it("seeds entry definitions for var hoisting and parameters", () => {
    const hoisted = analyze(`
      function f() {
        return x;
        var x = 1;
      }
    `);

    const at = reachingAt(
      hoisted.reaching,
      readNodeId(hoisted.references, "x")
    );

    expect(at.some((definition) => definition.kind === "var-hoist")).toBe(true);
    expect(
      at.find((definition) => definition.kind === "var-hoist").nodeId
    ).toBe(hoisted.cfg.entry);

    const parameter = analyze(`
      function f(a) {
        return a;
      }
    `);

    const paramAt = reachingAt(
      parameter.reaching,
      readNodeId(parameter.references, "a")
    );

    expect(paramAt.some((definition) => definition.kind === "param")).toBe(
      true
    );
    expect(
      paramAt.find((definition) => definition.kind === "param").nodeId
    ).toBe(parameter.cfg.entry);
  });

  it("uses distinct binding keys for shadowed let/const bindings", () => {
    const result = analyze(`
      function f() {
        let x = 1;
        { let x = 2; return x; }
      }
    `);

    const bindings = result.definitions.filter(
      (definition) => definition.name === "x"
    );

    expect(bindings).toHaveLength(2);
    expect(bindings[0].bindingKey).not.toBe(bindings[1].bindingKey);

    const read = result.references.reads.find((record) => record.name === "x");
    expect(read.bindingKey).toBe(bindings[1].bindingKey);

    const used = [...result.reaching.defUse.entries()].filter(([, records]) =>
      records.some((record) => record.nodeId === read.nodeId)
    );

    expect(used).toHaveLength(1);
    expect(used[0][0]).toBe(bindings[1].id);
  });

  it("lets a catch binding reach reads in the catch body", () => {
    const result = analyze(`
      function f() {
        try { throw new Error("boom"); } catch (e) { return e; }
      }
    `);

    const at = reachingAt(result.reaching, readNodeId(result.references, "e"));
    expect(at.some((definition) => definition.kind === "catch")).toBe(true);
  });

  it("marks writes that reach no read as advisory possibly-dead definitions", () => {
    const fixture = buildFixture(`
      function f() {
        let x = 0;
        x = 1;
        x = 2;
        return x;
      }
    `);

    const cfg = findFunction(fixture.functions, "f");

    const report = buildDataFlow(cfg, {
      references: fixture.referencesFor(cfg),
    });

    const dead = report.findings.filter(
      (finding) => finding.code === "possibly-dead-definition"
    );

    expect(dead).toHaveLength(1);
    expect(dead[0].definitionId).toBe("w0");
    expect(dead[0].severity).toBe("info");
    expect(dead[0].deletable).toBeUndefined();
  });
});

describe(analyzeLiveness, () => {
  it("keeps parameters live at entry when they are read", () => {
    const result = analyze(`
      function f(a) {
        const x = a + 1;
        return x;
      }
    `);

    const aKey = result.definitions.find(
      (definition) => definition.name === "a"
    ).bindingKey;

    expect(result.liveness.inStates.get(result.cfg.entry).has(aKey)).toBe(true);
    expect(result.liveness.converged).toBe(true);
  });

  it("kills a dead variable after its last use on a straight line", () => {
    const result = analyze(`
      function f() {
        let x = 1;
        let y = x;
        return y;
      }
    `);

    const xKey = result.definitions.find(
      (definition) => definition.name === "x"
    ).bindingKey;

    const yDeclaration = result.definitions.find(
      (definition) => definition.name === "y"
    );

    expect(result.liveness.inStates.get(yDeclaration.nodeId).has(xKey)).toBe(
      true
    );
    expect(result.liveness.outStates.get(yDeclaration.nodeId).has(xKey)).toBe(
      false
    );
    expect(result.liveness.inStates.get(result.cfg.entry).has(xKey)).toBe(
      false
    );
  });

  it("considers variables read by the return value live up to the return", () => {
    const result = analyze(`
      function f() {
        let x = 1;
        return x;
      }
    `);

    const xKey = result.definitions.find(
      (definition) => definition.name === "x"
    ).bindingKey;

    const returnNode = nodeOfKind(result.cfg, "return");
    expect(result.liveness.inStates.get(returnNode.id).has(xKey)).toBe(true);
    expect(result.liveness.outStates.get(returnNode.id).has(xKey)).toBe(false);
  });
});

describe("writes and compound assignments", () => {
  it("records compound assignment as both a read and a write", () => {
    const result = analyze(`
      function f() {
        let x = 0;
        x += 1;
        return x;
      }
    `);

    const write = result.references.writes.find(
      (record) => record.operator === "+="
    );

    expect(write).toBeTruthy();
    expect(
      result.references.reads.some(
        (record) =>
          record.nodeId === write.nodeId &&
          record.bindingKey === write.bindingKey
      )
    ).toBe(true);

    const definition = result.definitions.find(
      (entry) => entry.nodeId === write.nodeId
    );

    expect(definition.kind).toBe("assignment");
    expect(definition.operator).toBe("+=");
  });
});

describe(buildDataFlow, () => {
  it("reports unreachable nodes after an unconditional return", () => {
    const fixture = buildFixture(`
      function f() {
        return 1;
        let x = 2;
      }
    `);

    const cfg = findFunction(fixture.functions, "f");

    const report = buildDataFlow(cfg, {
      references: fixture.referencesFor(cfg),
    });

    expect(cfg.unreachable.length).toBeGreaterThan(0);

    const finding = report.findings.find(
      (entry) => entry.code === "unreachable-node"
    );

    expect(finding).toBeTruthy();
    expect(finding.nodeId).toBe(cfg.unreachable[0]);
    expect(finding.severity).toBe("info");
  });

  it("returns a stable aggregate that reuses a provided reference index", () => {
    const fixture = buildFixture(`
      function f(o) {
        o.x = 1;
        return o;
      }
    `);

    const cfg = findFunction(fixture.functions, "f");
    const references = fixture.referencesFor(cfg);
    const report = buildDataFlow(cfg, { references });

    expect(report.cfg).toBe(cfg);
    expect(report.references).toBe(references);
    expect(report.converged).toBe(true);
    expect(report.liveVariables.inStates).toBeInstanceOf(Map);
    expect(report.reachingDefinitions.inStates).toBeInstanceOf(Map);
    expect(report.defUse).toBe(report.reachingDefinitions.defUse);
    expect(report.limitations.some((entry) => entry.includes("字段"))).toBe(
      true
    );
    expect(report.complete).toBe(true);

    const unrelated = buildDataFlow(cfg);
    expect(JSON.stringify(unrelated.definitions)).toBe(
      JSON.stringify(report.definitions)
    );
  });

  it("does not let a field write kill the root binding definition", () => {
    const { cfg, references, reaching } = analyze(
      "function f(o) { o.x = 1; return o; }"
    );

    const returnNode = cfg.nodes.find((node) => node.kind === "return");

    const read = references.reads.find(
      (record) => record.name === "o" && record.nodeId === returnNode.id
    );

    expect(read).toBeTruthy();

    const definitions = reachingAt(reaching, read.nodeId);
    expect(definitions.some((definition) => definition.kind === "param")).toBe(
      true
    );
    expect(definitions.every((definition) => definition.field !== true)).toBe(
      true
    );
  });

  it("fails closed when closures or dynamic members are invisible", () => {
    const closure = buildFixture(
      "function f() { let x = 0; x = 1; const g = () => x; return g; }"
    );

    const closureCfg = findFunction(closure.functions, "f");

    const closureReport = buildDataFlow(closureCfg, {
      references: closure.referencesFor(closureCfg),
    });

    expect(closureReport.complete).toBe(false);
    expect(
      closureReport.limitations.some((entry) => entry.includes("闭包"))
    ).toBe(true);

    const dynamic = buildFixture("function f(o, k) { return o[k]; }");
    const dynamicCfg = findFunction(dynamic.functions, "f");

    const dynamicReport = buildDataFlow(dynamicCfg, {
      references: dynamic.referencesFor(dynamicCfg),
    });

    expect(dynamicReport.complete).toBe(false);
    expect(
      dynamicReport.limitations.some((entry) => entry.includes("[*]"))
    ).toBe(true);
  });

  it("marks dynamic constructs as incomplete and records limitations", () => {
    const withFixture = buildFixture(`
      function f(s) {
        with (s) { return x; }
      }
    `);

    const withCfg = findFunction(withFixture.functions, "f");

    const withReport = buildDataFlow(withCfg, {
      references: withFixture.referencesFor(withCfg),
    });

    expect(withReport.complete).toBe(false);
    expect(withReport.limitations.some((entry) => entry.includes("with"))).toBe(
      true
    );

    const evalFixture = buildFixture(`
      function f(code) {
        return eval(code);
      }
    `);

    const evalCfg = findFunction(evalFixture.functions, "f");

    const evalReport = buildDataFlow(evalCfg, {
      references: evalFixture.referencesFor(evalCfg),
    });

    expect(evalReport.complete).toBe(false);
    expect(evalReport.limitations.some((entry) => entry.includes("eval"))).toBe(
      true
    );
  });

  it("produces identical JSON-ish output for the same input twice", () => {
    const code = `
      function f(n) {
        let s = 0;
        let i = 0;
        while (i < n) {
          s = s + i;
          i = i + 1;
          if (i > 10) { break; }
        }
        return s;
      }
    `;

    const snapshot = () => {
      const fixture = buildFixture(code);
      const cfg = findFunction(fixture.functions, "f");

      const report = buildDataFlow(cfg, {
        references: fixture.referencesFor(cfg),
      });

      return JSON.stringify({
        definitions: report.definitions,
        reachingIn: [...report.reachingDefinitions.inStates].map(
          ([id, state]) => [id, [...state]]
        ),
        reachingOut: [...report.reachingDefinitions.outStates].map(
          ([id, state]) => [id, [...state]]
        ),
        liveIn: [...report.liveVariables.inStates].map(([id, state]) => [
          id,
          [...state],
        ]),
        liveOut: [...report.liveVariables.outStates].map(([id, state]) => [
          id,
          [...state],
        ]),
        defUse: [...report.defUse].map(([id, records]) => [id, records]),
        findings: report.findings,
        limitations: report.limitations,
        complete: report.complete,
        converged: report.converged,
      });
    };

    expect(snapshot()).toBe(snapshot());
  });

  it("sorts findings by node id and then code", () => {
    const fixture = buildFixture(`
      function f() {
        let x = 0;
        x = 1;
        return 2;
        x = 3;
      }
    `);

    const cfg = findFunction(fixture.functions, "f");

    const report = buildDataFlow(cfg, {
      references: fixture.referencesFor(cfg),
    });

    const ordered = [...report.findings].sort(
      (left, right) =>
        left.nodeId - right.nodeId ||
        (left.code < right.code ? -1 : left.code > right.code ? 1 : 0)
    );

    expect(report.findings).toEqual(ordered);
  });
});
