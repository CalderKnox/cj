import { describe, expect, it } from "vitest";

import { buildCallOps, callGraphFieldsOf } from "../../src/analysis/call-op.js";
import {
  createBindingTable,
  extractReferences,
} from "../../src/analysis/references.js";
import { buildFixture } from "./helpers.js";

/**
 * 构造与 `analyzeProgram` / `buildCallGraph` 相同的共享上下文。
 *
 * @param {string} code
 * @param {{ maxOps?: number }} [options]
 */
function buildOps(code, options = {}) {
  const fixture = buildFixture(code);
  const table = createBindingTable();
  const referencesById = new Map();

  for (const cfg of fixture.functions) {
    referencesById.set(cfg.id, extractReferences(cfg, table));
  }

  const functionIdByCfgId = new Map(
    fixture.functions.map((cfg, index) => [cfg.id, `fn${index}`])
  );

  return buildCallOps(fixture, {
    cfgs: fixture.functions,
    table,
    referencesById,
    context: {
      functionByNode: fixture.functionByNode,
      functionIdByCfgId,
    },
    ...options,
  });
}

function serializableOps(ops) {
  return ops.map((op) => ({
    id: op.id,
    opName: op.opName,
    cfgId: op.cfgId,
    nodeId: op.nodeId,
    sourceOrder: op.sourceOrder,
    form: op.form,
    calleeKind: op.calleeKind,
    name: op.name,
    accessPath: op.accessPath,
    argumentPaths: op.argumentPaths,
    effects: op.effects,
    resolution: op.resolution,
    targets: op.targets,
    reason: op.reason,
  }));
}

describe(buildCallOps, () => {
  it("builds deterministic js.call ops with contiguous ids and sourceOrder", () => {
    const { ops } = buildOps(`
      function f() {}
      f();
      a.b();
      f(g());
    `);

    expect(ops.length).toBeGreaterThan(2);
    expect(ops.every((op) => op.opName === "js.call")).toBe(true);
    expect(ops.map((op) => op.id)).toEqual(ops.map((_value, index) => index));

    const byCfg = new Map();

    for (const op of ops) {
      const list = byCfg.get(op.cfgId) ?? [];
      list.push(op.sourceOrder);
      byCfg.set(op.cfgId, list);
    }

    for (const list of byCfg.values()) {
      expect(list).toEqual(list.map((_value, index) => index));
    }
  });

  it("indexes ops by id, CFG node id and live node", () => {
    const { ops, byId, byNodeId, byNode } = buildOps("f(g());");

    expect(byId.size).toBe(ops.length);

    for (const op of ops) {
      expect(byId.get(op.id)).toBe(op);
      expect(byNode.get(op.node)).toBe(op);
      expect(byNodeId.get(op.nodeId)).toContain(op);
    }

    expect(byNodeId.get(ops[0].nodeId)).toHaveLength(2);
  });

  it("projects call-site fields back to the references record", () => {
    const { ops } = buildOps("function f() {} f(a.b, ...c);");

    for (const op of ops) {
      const fields = callGraphFieldsOf(op);

      expect(fields.nodeId).toBe(op.site.nodeId);
      expect(fields.name).toBe(op.site.name);
      expect(fields.accessPath).toBe(op.site.accessPath);
      expect(fields.argumentAccessPaths).toEqual(op.site.argumentAccessPaths);
      expect(fields.loc).toEqual(op.site.loc);
    }
  });

  it("keeps direct, method, dynamic and unresolved resolutions on the op", () => {
    const direct = buildOps(`
      function target() {}
      function caller() { target(); }
      caller();
    `).ops.find((op) => op.name === "target");

    expect(direct.resolution).toBe("direct");
    expect(direct.targets).toHaveLength(1);

    const method = buildOps(`
      const o = { m() {} };
      o.m();
    `).ops.find((op) => op.name === "m");

    expect(method.resolution).toBe("method");
    expect(method.targets).toHaveLength(1);

    const dynamic = buildOps(`
      function f() {}
      f?.(1);
    `).ops.find((op) => op.optional === true);

    expect(dynamic.resolution).toBe("dynamic");
    expect(dynamic.reason).toBe("optional-chaining");
    expect(dynamic.targets).toEqual([]);

    const unresolved = buildOps(`
      let f = 1;
      f();
    `).ops.find((op) => op.name === "f");

    expect(unresolved.resolution).toBe("unresolved");
    expect(unresolved.reason).toEqual(expect.any(String));
    expect(unresolved.targets).toEqual([]);
  });

  it("freezes ops and their arrays", () => {
    const [op] = buildOps("f(g());").ops;

    expect(Object.isFrozen(op)).toBe(true);
    expect(Object.isFrozen(op.effects)).toBe(true);
    expect(Object.isFrozen(op.argumentPaths)).toBe(true);
    expect(Object.isFrozen(op.argumentKinds)).toBe(true);
    expect(Object.isFrozen(op.targets)).toBe(true);
  });

  it("is deterministic across repeated builds", () => {
    const code = `
      function f() {}
      function g() {}
      f();
      g(f());
      o.m();
    `;

    expect(serializableOps(buildOps(code).ops)).toEqual(
      serializableOps(buildOps(code).ops)
    );
  });

  it("truncates by maxOps before resolving and reports it", () => {
    const result = buildOps("f(); g(); h();", { maxOps: 1 });

    expect(result.ops).toHaveLength(1);
    expect(result.truncated).toBe(true);
    expect(result.total).toBe(3);
  });
});
