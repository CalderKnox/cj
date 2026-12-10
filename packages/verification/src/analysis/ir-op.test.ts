import { buildCallOps, callGraphFieldsOf } from "@cj/analysis/call-op.js";
import type { CallOp } from "@cj/analysis/call-op.js";
import {
  createBindingTable,
  extractReferences,
} from "@cj/analysis/references.js";
import { describe, expect, it } from "vitest";

import { buildFixture } from "./helpers.js";

/** 断言夹具值存在并返回它。 */
function requireValue<T>(value: T | null | undefined, label: string) {
  if (value === null || value === undefined) {
    throw new Error(`missing ${label}`);
  }

  return value;
}

/**
 * 构造与 `analyzeProgram` / `buildCallGraph` 相同的共享上下文。
 *
 * @param {string} code
 * @param {{ maxOps?: number }} [options]
 */
function buildOps(code: string, options: { maxOps?: number } = {}) {
  const fixture = buildFixture(code);
  const table = createBindingTable();
  const referencesById = new Map<
    number,
    ReturnType<typeof extractReferences>
  >();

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

function serializableOps(ops: CallOp[]) {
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

    const byCfg = new Map<number, number[]>();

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
      expect(op.node === null ? undefined : byNode.get(op.node)).toBe(op);
      expect(byNodeId.get(op.nodeId)).toContain(op);
    }

    const first = requireValue(ops[0], "first op");
    expect(byNodeId.get(first.nodeId)).toHaveLength(2);
  });

  it("projects call-site fields back to the references record", () => {
    const { ops } = buildOps("function f() {} f(a.b, ...c);");

    for (const op of ops) {
      const fields = callGraphFieldsOf(op);
      const { site } = op;

      if (!("name" in site)) {
        throw new Error("expected a call site");
      }

      expect(fields.nodeId).toBe(site.nodeId);
      expect(fields.name).toBe(site.name);
      expect(fields.accessPath).toBe(site.accessPath);
      expect(fields.argumentAccessPaths).toEqual(site.argumentAccessPaths);
      expect(fields.loc).toEqual(site.loc);
    }
  });

  it("keeps direct, method, dynamic and unresolved resolutions on the op", () => {
    const direct = requireValue(
      buildOps(`
      function target() {}
      function caller() { target(); }
      caller();
    `).ops.find((op) => op.name === "target"),
      "direct call op"
    );

    expect(direct.resolution).toBe("direct");
    expect(direct.targets).toHaveLength(1);

    const method = requireValue(
      buildOps(`
      const o = { m() {} };
      o.m();
    `).ops.find((op) => op.name === "m"),
      "method call op"
    );

    expect(method.resolution).toBe("method");
    expect(method.targets).toHaveLength(1);

    const dynamic = requireValue(
      buildOps(`
      function f() {}
      f?.(1);
    `).ops.find((op) => op.optional === true),
      "dynamic call op"
    );

    expect(dynamic.resolution).toBe("dynamic");
    expect(dynamic.reason).toBe("optional-chaining");
    expect(dynamic.targets).toEqual([]);

    const unresolved = requireValue(
      buildOps(`
      let f = 1;
      f();
    `).ops.find((op) => op.name === "f"),
      "unresolved call op"
    );

    expect(unresolved.resolution).toBe("unresolved");
    expect(unresolved.reason).toEqual(expect.any(String));
    expect(unresolved.targets).toEqual([]);
  });

  it("freezes ops and their arrays", () => {
    const [op] = buildOps("f(g());").ops;

    if (!op) {
      throw new Error("missing call op");
    }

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
