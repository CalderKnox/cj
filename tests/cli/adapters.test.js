import { describe, expect, it } from "vitest";

import {
  toAnalyzeProgramOptions,
  toCleanOptions,
  toDeobfuscateOptions,
  toRebuildOptions,
  toRestoreOptions,
} from "../../src/cli/adapters.js";
import { parseArgs } from "../../src/cli/options.js";

describe("CLI option adapters", () => {
  it("forwards the parsed options to each entry point", () => {
    const deobfuscate = toDeobfuscateOptions(
      parseArgs(["in.js", "--sandbox", "--max-passes", "2"])
    );

    expect(deobfuscate).toMatchObject({
      filename: "in.js",
      sourceType: "unambiguous",
      compact: false,
      maxPasses: 2,
      sandbox: true,
    });

    const rebuild = toRebuildOptions(
      parseArgs(["in.js", "--rebuild", "--audit", "a.json"])
    );

    expect(rebuild).toMatchObject({
      filename: "in.js",
      sourceType: "unambiguous",
    });
    expect(rebuild).not.toHaveProperty("replays");

    const restore = toRestoreOptions(
      parseArgs(["in.js", "--restore", "--replays", "3", "--runtime-trace"])
    );

    expect(restore).toMatchObject({
      replays: 3,
      runtimeTrace: true,
      reduce: false,
    });

    const analyze = toAnalyzeProgramOptions(
      parseArgs(["in.js", "--analyze", "--analyses", "dataflow"])
    );

    expect(analyze).toMatchObject({
      analyses: ["dataflow"],
      cpg: false,
    });
  });

  it("injects the CLI timer horizon for verified modes only", () => {
    expect(toCleanOptions(parseArgs(["in.js"])).limits).toEqual({
      maxTimerHorizonMs: 600_000,
    });
    expect(
      toCleanOptions(parseArgs(["in.js", "--timer-horizon", "5000"])).limits
    ).toEqual({ maxTimerHorizonMs: 5000 });
    expect(
      toRebuildOptions(parseArgs(["in.js", "--rebuild"]))
    ).not.toHaveProperty("limits");
  });

  it("omits unset reduction budgets so library defaults still apply", () => {
    const candidatesOnly = toRestoreOptions(
      parseArgs(["in.js", "--restore", "--reduce", "--reduce-candidates", "5"])
    );

    expect(candidatesOnly.reduction).toEqual({ maxCandidates: 5 });
    expect(candidatesOnly.reduction).not.toHaveProperty("maxRounds");

    const roundsOnly = toRestoreOptions(
      parseArgs(["in.js", "--restore", "--reduce", "--reduce-rounds", "2"])
    );

    expect(roundsOnly.reduction).toEqual({ maxRounds: 2 });
    expect(roundsOnly.reduction).not.toHaveProperty("maxCandidates");

    expect(
      toRestoreOptions(parseArgs(["in.js", "--restore", "--reduce"]))
    ).not.toHaveProperty("reduction");
  });
});
