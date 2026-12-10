import type { OptionSpec } from "cj/cli/options.js";
import {
  CATEGORIES,
  DEFAULT_MODE,
  FLAG_INDEX,
  HELP,
  MODES,
  OPTION_SPECS,
  parseArgs,
} from "cj/cli/options.js";
import { describe, expect, it } from "vitest";

describe("option spec integrity", () => {
  it("registers every flag exactly once", () => {
    const flags = OPTION_SPECS.flatMap((spec: OptionSpec) => spec.flags);

    expect(new Set(flags).size).toBe(flags.length);
    expect(FLAG_INDEX.size).toBe(flags.length);
  });

  it("gives every option a category, type and description", () => {
    const categoryIds = CATEGORIES.map(
      (category: { id: string }) => category.id
    );

    for (const spec of OPTION_SPECS) {
      expect(spec.id).toBeTruthy();
      expect(categoryIds).toContain(spec.category);
      expect(spec.type).toBeTruthy();
      expect(spec.description.length).toBeGreaterThan(0);
      expect(spec.modes === null || Array.isArray(spec.modes)).toBe(true);

      if (spec.type === "mode") {
        expect(MODES).toContain(spec.id);
      }
    }
  });

  it("generates help text from the same spec table", () => {
    for (const spec of OPTION_SPECS) {
      for (const flag of spec.flags) {
        expect(HELP).toContain(flag);
      }
    }

    for (const category of CATEGORIES) {
      expect(HELP).toContain(`${category.title}:`);
    }
  });
});

describe("mode resolution", () => {
  it("defaults to fail-closed clean", () => {
    expect(DEFAULT_MODE).toBe("clean");
    expect(parseArgs(["in.js"]).mode).toBe("clean");
    expect(parseArgs(["in.js", "--insight"]).mode).toBe("clean");
  });

  it("infers the fast path from sandbox and decode options", () => {
    expect(parseArgs(["in.js", "--sandbox"]).mode).toBe("deobfuscate");
    expect(parseArgs(["in.js", "--decode-strings"]).mode).toBe("deobfuscate");
    expect(parseArgs(["in.js", "--clean", "--sandbox"]).mode).toBe("clean");
  });

  it("resolves explicit modes and rejects conflicts", () => {
    expect(parseArgs(["in.js", "--analyze"]).mode).toBe("analyze");
    expect(parseArgs(["in.js", "--rebuild"]).mode).toBe("rebuild");
    expect(parseArgs(["in.js", "--restore"]).mode).toBe("restore");

    expect(() => parseArgs(["in.js", "--deobfuscate", "--clean"])).toThrow(
      /mutually exclusive modes/
    );
    expect(() => parseArgs(["in.js", "--analyze", "--clean"])).toThrow(
      /--analyze cannot be combined with --clean/
    );
  });
});

describe("mode applicability", () => {
  it("rejects options that used to be silently ignored", () => {
    expect(() =>
      parseArgs(["in.js", "--sandbox", "--audit", "a.json"])
    ).toThrow(/--audit/);
    expect(() => parseArgs(["in.js", "--sandbox", "--reduce"])).toThrow(
      /--reduce/
    );
    expect(() =>
      parseArgs(["in.js", "--decode-strings", "--runtime-trace"])
    ).toThrow(/require --restore or --clean/);
    expect(() => parseArgs(["in.js", "--insight", "--sandbox"])).toThrow(
      /requires --analyze/
    );
  });

  it("refuses budgets and evidence on modes that cannot consume them", () => {
    expect(() => parseArgs(["in.js", "--rebuild", "--replays", "2"])).toThrow(
      /--replays only applies to --restore, --clean/
    );
    expect(() =>
      parseArgs(["in.js", "--deobfuscate", "--timer-horizon", "1000"])
    ).toThrow(/--timer-horizon only applies to --restore, --clean/);
    expect(() => parseArgs(["in.js", "--deobfuscate", "--no-strict"])).toThrow(
      /--no-strict only applies to --rebuild, --restore, --clean/
    );
    expect(() => parseArgs(["in.js", "--sandbox", "--fuzz"])).toThrow(
      /require --restore or --clean/
    );
    expect(() => parseArgs(["in.js", "--sandbox", "--decisions"])).toThrow(
      /--decisions only applies to --rebuild, --restore, --clean/
    );
  });

  it("keeps mode-specific error messages", () => {
    expect(() =>
      parseArgs(["in.js", "--analyze", "--timer-horizon", "5000"])
    ).toThrow("--analyze cannot be combined with --timer-horizon");
    expect(() => parseArgs(["in.js", "--rebuild", "--sandbox"])).toThrow(
      /semantics-changing/
    );
    expect(() => parseArgs(["in.js", "--clean", "--decode-strings"])).toThrow(
      /semantics-changing/
    );
    expect(() => parseArgs(["in.js", "--analyze", "--fuzz"])).toThrow(
      /require --restore or --clean/
    );
    expect(() => parseArgs(["in.js", "--analyze", "--decisions"])).toThrow(
      /--analyze cannot be combined with --decisions/
    );
  });
});

describe("normalized value parsing", () => {
  it("supports inline values and typed targets", () => {
    const parsed = parseArgs([
      "in.js",
      "--output=out.js",
      "--max-passes=3",
      "--source-type=module",
    ]);

    expect(parsed.output).toBe("out.js");
    expect(parsed.engine.maxPasses).toBe(3);
    expect(parsed.parser.sourceType).toBe("module");
  });

  it("validates enums and analysis lists", () => {
    expect(() => parseArgs(["in.js", "--source-type", "nope"])).toThrow(
      /must be one of/
    );

    const parsed = parseArgs([
      "in.js",
      "--analyze",
      "--analyses",
      "dataflow, taint,dataflow",
    ]);

    expect(parsed.analysis.layers).toEqual(["dataflow", "taint"]);
    expect(() =>
      parseArgs(["in.js", "--analyze", "--analyses", "cpg"])
    ).toThrow(/unknown analyses/);
    expect(() => parseArgs(["in.js", "--analyze", "--analyses", ","])).toThrow(
      /at least one analysis/
    );
  });

  it("deduplicates parser plugins", () => {
    expect(
      parseArgs(["in.js", "--jsx", "--jsx", "--typescript"]).parser.plugins
    ).toEqual(["jsx", "typescript"]);
  });

  it("rejects missing or non-positive numbers", () => {
    expect(() => parseArgs(["in.js", "--max-passes"])).toThrow(
      "positive integer"
    );
    expect(() => parseArgs(["in.js", "--sandbox-timeout", "0"])).toThrow(
      "positive integer"
    );
    expect(() => parseArgs(["in.js", "--output", "--compact"])).toThrow(
      /--output requires a file path/
    );
    expect(() =>
      parseArgs(["in.js", "--max-passes", "9007199254740992"])
    ).toThrow("positive integer");
    expect(
      parseArgs(["in.js", "--max-passes", "9007199254740991"]).engine.maxPasses
    ).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("normalizes boolean modifiers", () => {
    const parsed = parseArgs(["in.js", "--no-strict", "--compact"]);

    expect(parsed.verification.strict).toBe(false);
    expect(parsed.format.compact).toBe(true);
    for (const flag of ["--compact", "--clean", "--jsx", "--help"]) {
      expect(() => parseArgs([`${flag}=false`, "in.js"])).toThrow(
        `${flag} does not accept a value`
      );
    }
  });

  it("records --decisions in evidence", () => {
    expect(parseArgs(["in.js", "--decisions"]).evidence.decisions).toBe(true);
    expect(parseArgs(["in.js"]).evidence.decisions).toBe(false);
  });

  it("allows --version without an input file", () => {
    expect(parseArgs(["--version"]).meta.version).toBe(true);
    expect(() => parseArgs([])).toThrow("Missing input file");
  });
});

describe("option dependencies", () => {
  it("requires --insight for --trace", () => {
    expect(() =>
      parseArgs(["in.js", "--analyze", "--trace", "trace.json"])
    ).toThrow(/requires --insight/);
    expect(
      parseArgs(["in.js", "--analyze", "--insight", "--trace", "trace.json"])
        .analysis.tracePath
    ).toBe("trace.json");
  });

  it("requires --reduce for reduction budgets", () => {
    expect(() =>
      parseArgs(["in.js", "--clean", "--reduce-candidates", "5"])
    ).toThrow(/require --reduce/);
    expect(
      parseArgs(["in.js", "--clean", "--reduce", "--reduce-candidates", "5"])
        .reduction.maxCandidates
    ).toBe(5);
  });

  it("requires --sandbox for --sandbox-timeout", () => {
    expect(() => parseArgs(["in.js", "--sandbox-timeout", "500"])).toThrow(
      /requires --sandbox/
    );
    expect(
      parseArgs(["in.js", "--sandbox", "--sandbox-timeout", "500"]).sandbox
        .timeoutMs
    ).toBe(500);
  });
});

describe("every option is accepted in an allowed mode", () => {
  const cases = [
    ["in.js"],
    ["in.js", "--output", "out.js"],
    ["in.js", "--compact"],
    ["in.js", "--source-type", "module"],
    ["in.js", "--jsx"],
    ["in.js", "--typescript"],
    ["in.js", "--analyze", "--analyses", "dataflow"],
    ["in.js", "--analyze", "--dynamic", "observations.json"],
    ["in.js", "--analyze", "--cpg"],
    ["in.js", "--insight"],
    ["in.js", "--insight", "--trace", "trace.json"],
    ["in.js", "--max-passes", "3"],
    ["in.js", "--max-rounds", "2"],
    ["in.js", "--sandbox"],
    ["in.js", "--sandbox", "--sandbox-timeout", "500"],
    ["in.js", "--timer-horizon", "1000"],
    ["in.js", "--replays", "2"],
    ["in.js", "--audit", "audit.json"],
    ["in.js", "--no-strict"],
    ["in.js", "--runtime-trace"],
    ["in.js", "--fuzz"],
    ["in.js", "--decisions"],
    ["in.js", "--rebuild", "--decisions"],
    ["in.js", "--restore", "--decisions"],
    ["in.js", "--reduce"],
    ["in.js", "--reduce", "--reduce-candidates", "5"],
    ["in.js", "--reduce", "--reduce-rounds", "2"],
    ["in.js", "--decode-strings"],
  ];

  it.each(cases.map((argv) => [argv]))("%j parses", (argv) => {
    expect(() => parseArgs(argv)).not.toThrow();
  });

  it("parses help without an input file", () => {
    expect(parseArgs(["--help"])).toEqual({ help: true });
  });
});
