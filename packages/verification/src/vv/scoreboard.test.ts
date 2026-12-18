import { describe, expect, it } from "vitest";

import {
  OBFUSCATION_KEYS,
  collectObfuscationMarkers,
  compareReconstruction,
} from "./scoreboard.js";

describe("reconstruction scoreboard", () => {
  it("counts bound string tables and decoder calls", () => {
    const code =
      'const table = ["a", "b"]; function decode(i) { return String.fromCharCode(table[i].charCodeAt(0)); } decode(0);';
    const markers = collectObfuscationMarkers(code);

    expect(markers.counts.stringTables).toBe(1);
    expect(markers.counts.tableEntries).toBe(2);
    expect(markers.counts.decoderFunctions).toBe(1);
    expect(markers.counts.decoderCalls).toBe(1);
    expect(markers.counts.stringTableLookups).toBe(1);
  });

  it("resolves only static keys present in the bound object table", () => {
    const { counts } = collectObfuscationMarkers(`
      const table = { key: "a", 2: "b" };
      table.key; table["key"]; table[2];
      table[key]; table.missing; table.toString;
    `);

    expect(counts.stringTableLookups).toBe(6);
    expect(counts.resolvedTableLookups).toBe(3);
  });

  it("uses actual element positions in sparse tables", () => {
    const { counts } = collectObfuscationMarkers(`
      const table = ["a", , "b"];
      table[0]; table["2"];
      table[1]; table[3]; table[1.5]; table["02"];
    `);

    expect(counts.tableEntries).toBe(2);
    expect(counts.stringTableLookups).toBe(6);
    expect(counts.resolvedTableLookups).toBe(2);
  });

  it("does not resolve lookups after table mutation or escape", () => {
    const { counts } = collectObfuscationMarkers(`
      const mutated = ["a", "b"];
      mutated[0];
      mutated[1] = "changed";
      mutated[0];
      const escaped = ["a", "b"];
      consume(escaped);
      escaped[0];
    `);

    expect(counts.stringTables).toBe(2);
    expect(counts.stringTableLookups).toBe(4);
    expect(counts.resolvedTableLookups).toBe(0);
  });

  it("refuses updates, deletes, and calls through table members", () => {
    const { counts } = collectObfuscationMarkers(`
      const table = ["a", "b"];
      table[0] = "changed";
      table[1]++;
      delete table[0];
      table[1]();
    `);

    expect(counts.stringTables).toBe(1);
    expect(counts.stringTableLookups).toBe(4);
    expect(counts.resolvedTableLookups).toBe(0);
  });

  it("refuses reassigned, aliased, returned, and property-escaped tables", () => {
    const { counts } = collectObfuscationMarkers(`
      let reassigned = ["a", "b"];
      reassigned = ["c", "d"];
      reassigned[0];

      const aliased = ["a", "b"];
      const alias = aliased;
      alias[0];
      aliased[1];

      const returned = ["a", "b"];
      function read() { return returned; }
      returned[0];

      const propertyEscaped = ["a", "b"];
      holder.value = propertyEscaped;
      propertyEscaped[0];
    `);

    expect(counts.stringTables).toBe(4);
    expect(counts.stringTableLookups).toBe(4);
    expect(counts.resolvedTableLookups).toBe(0);
  });

  it("rejects destructuring and for-in/of member writes", () => {
    const { counts } = collectObfuscationMarkers(`
      const arrayPattern = ["a", "b"];
      [arrayPattern[0]] = source;
      arrayPattern[1];

      const objectPattern = { key: "a", other: "b" };
      ({ key: objectPattern.key } = source);
      objectPattern.other;

      const forInTable = ["a", "b"];
      for (forInTable[0] in source) {}
      forInTable[1];

      const forOfTable = ["a", "b"];
      for (forOfTable[0] of source) {}
      forOfTable[1];
    `);

    expect(counts.stringTables).toBe(4);
    expect(counts.stringTableLookups).toBe(8);
    expect(counts.resolvedTableLookups).toBe(0);
  });

  it("preserves lexical shadowing and counts optional static access", () => {
    const { counts } = collectObfuscationMarkers(`
      const table = ["a", "b"];
      function read(table) { return table[0]; }
      table?.[0];
      table?.["1"];
    `);

    expect(counts.stringTables).toBe(1);
    expect(counts.tableEntries).toBe(2);
    expect(counts.stringTableLookups).toBe(2);
    expect(counts.resolvedTableLookups).toBe(2);
  });

  it("refuses getters and spreads instead of treating them as literal tables", () => {
    const { counts } = collectObfuscationMarkers(`
      const getter = { get key() { return "a"; }, other: "b" };
      getter.key;
      const spread = { ...source, key: "a", other: "b" };
      spread.key;
    `);

    expect(counts.stringTables).toBe(0);
    expect(counts.stringTableLookups).toBe(0);
    expect(counts.resolvedTableLookups).toBe(0);
  });

  it("refuses duplicate normalized and prototype-sensitive object keys", () => {
    const { counts } = collectObfuscationMarkers(`
      const duplicateComputed = { ["key"]: "a", key: "b" };
      duplicateComputed.key;
      const duplicateNormalized = { 1: "a", "1": "b" };
      duplicateNormalized[1];
      const computedProto = { ["__proto__"]: "a", key: "b" };
      computedProto.key;
      const stringProto = { "__proto__": "a", key: "b" };
      stringProto.key;
    `);

    expect(counts.stringTables).toBe(0);
    expect(counts.stringTableLookups).toBe(0);
    expect(counts.resolvedTableLookups).toBe(0);
  });

  it("rejects dynamic and out-of-range keys while accepting present sparse positions", () => {
    const { counts } = collectObfuscationMarkers(`
      const table = ["a", , "b"];
      table[0];
      table["2"];
      table[missing];
      table[1];
      table[3];
    `);

    expect(counts.tableEntries).toBe(2);
    expect(counts.stringTableLookups).toBe(5);
    expect(counts.resolvedTableLookups).toBe(2);
  });

  it("rejects duplicate literal object keys as an ambiguous table", () => {
    const { counts } = collectObfuscationMarkers(`
      const table = { key: "a", key: "b" };
      table.key;
    `);

    expect(counts.stringTables).toBe(0);
    expect(counts.stringTableLookups).toBe(0);
    expect(counts.resolvedTableLookups).toBe(0);
  });

  it("preserves the public marker and comparison result shapes", () => {
    const markers = collectObfuscationMarkers('const table = ["a", "b"];');
    const metrics = compareReconstruction("var a = 0x10;", "var a = 16;");

    expect(Object.keys(markers.counts)).toEqual([...OBFUSCATION_KEYS]);
    expect(Object.keys(metrics)).toEqual(["residue", "depth", "markers"]);
    expect(Object.keys(metrics.residue)).toEqual([
      "before",
      "after",
      "eliminated",
      "reductionRate",
      "residueRatio",
      "residueZero",
    ]);
    expect(Object.keys(metrics.depth)).toEqual([
      "bytes",
      "compactBytes",
      "nodes",
    ]);
    expect(Object.keys(metrics.markers)).toEqual(["before", "after"]);
  });

  it("does not resolve table reads before initialization", () => {
    expect(
      collectObfuscationMarkers('table[0]; const table = ["a", "b"];').counts
        .resolvedTableLookups
    ).toBe(0);
    expect(
      collectObfuscationMarkers('var table; table[0]; table = ["a", "b"];')
        .counts.resolvedTableLookups
    ).toBe(0);
  });

  it("refuses table resolution under dynamic scope", () => {
    const withScope = collectObfuscationMarkers(
      'const table = ["a", "b"]; with (source) { table[0]; }'
    );
    const directEval = collectObfuscationMarkers(
      'const table = ["a", "b"]; eval("table = other"); table[0];'
    );

    expect(withScope.counts.resolvedTableLookups).toBe(0);
    expect(directEval.counts.resolvedTableLookups).toBe(0);
  });

  it("does not flag a plain program as obfuscated", () => {
    const markers = collectObfuscationMarkers(
      "const add = (a, b) => a + b; add(1, 2);"
    );

    expect(markers.residue).toBe(0);
  });

  it("reports the residue ratio for a folded literal", () => {
    const metrics = compareReconstruction("var a = 0x10;", "var a = 16;");

    expect(metrics.residue.before).toBe(1);
    expect(metrics.residue.after).toBe(0);
    expect(metrics.residue.residueZero).toBe(true);
  });
});
