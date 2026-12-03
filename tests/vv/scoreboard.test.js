import { describe, expect, it } from "vitest";

import {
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
