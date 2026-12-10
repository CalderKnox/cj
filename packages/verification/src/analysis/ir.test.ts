import { buildCallOps } from "@cj/analysis/call-op.js";
import { buildCallGraph } from "@cj/analysis/callgraph.js";
import { buildProgramIR } from "@cj/analysis/ir.js";
import { describe, expect, it } from "vitest";

import { buildFixture } from "./helpers.js";

function serializableOps(ops: ReturnType<typeof buildProgramIR>["ops"]) {
  return ops.map((op) => ({
    id: op.id,
    opName: op.opName,
    cfgId: op.cfgId,
    nodeId: op.nodeId,
    sourceOrder: op.sourceOrder,
    name: op.name,
    accessPath: op.accessPath,
    resolution: op.resolution,
    targets: op.targets,
    reason: op.reason,
  }));
}

describe(buildProgramIR, () => {
  it("builds one shared table, references index and op stream", () => {
    const fixture = buildFixture(`
      function target() {}
      function caller() { target(); }
      caller();
    `);
    const ir = buildProgramIR(fixture);
    const direct = buildCallOps(fixture, {
      cfgs: ir.cfgs,
      table: ir.table,
      referencesById: ir.referencesById,
      context: ir.context,
    });

    // V2-5: ProgramIR is now a projection over the structured ModuleIR.
    expect(ir.version).toBe(2);

    if (!ir.module) {
      throw new Error("missing module IR");
    }

    expect(ir.module.version).toBe(2);
    expect(ir.referencesById.size).toBe(ir.functions.length);
    expect(ir.ops.length).toBeGreaterThan(0);
    expect(serializableOps(ir.ops)).toEqual(serializableOps(direct.ops));
  });

  it("is deterministic across repeated builds", () => {
    const fixture = buildFixture(`
      function f() {}
      function g() { f(); }
      g();
    `);

    expect(serializableOps(buildProgramIR(fixture).ops)).toEqual(
      serializableOps(buildProgramIR(fixture).ops)
    );
  });

  it("truncates ops with maxOps and reports it", () => {
    const fixture = buildFixture("f(); g(); h();");
    const ir = buildProgramIR(fixture, { maxOps: 1 });

    expect(ir.ops).toHaveLength(1);
    expect(ir.opsTotal).toBe(3);
    expect(ir.opsTruncated).toBe(true);
  });

  it("feeds callgraph without changing its output", () => {
    const fixture = buildFixture(`
      function target() {}
      function caller() { target(); }
      caller();
    `);
    const standalone = buildCallGraph(fixture);
    const viaIR = buildCallGraph(fixture, { ir: buildProgramIR(fixture) });

    expect(viaIR.functions).toEqual(standalone.functions);
    expect(viaIR.calls).toEqual(standalone.calls);
    expect(viaIR.edges).toEqual(standalone.edges);
    expect(viaIR.stats).toEqual(standalone.stats);
  });
});
