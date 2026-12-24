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

  it("keeps help text aligned with mode, override and dependency rules", () => {
    const flat = HELP.replaceAll(/\s+/g, " ");

    expect(flat).toContain("At most one mode may be selected");
    expect(flat).not.toContain("Exactly one mode may be selected");
    expect(flat).toContain("--clean records an override and stays strict");
    expect(flat).toContain(
      "Maximum reduction candidates to try (default 48; requires --reduce)"
    );
    expect(flat).toContain(
      "Maximum reduction rounds (default 8; requires --reduce)"
    );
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

  it("rejects empty path values instead of treating them as unset", () => {
    expect(() => parseArgs(["in.js", "--output="])).toThrow(
      /--output requires a file path/
    );
    expect(() => parseArgs(["in.js", "--output", ""])).toThrow(
      /--output requires a file path/
    );
    expect(() => parseArgs(["in.js", "--audit="])).toThrow(
      /--audit requires a file path/
    );
    expect(() => parseArgs(["in.js", "--analyze", "--dynamic="])).toThrow(
      /--dynamic requires a JSON file path/
    );
    expect(() =>
      parseArgs(["in.js", "--analyze", "--insight", "--trace="])
    ).toThrow(/--trace requires a JSON file path/);

    expect(parseArgs(["in.js", "--output=out.js"]).output).toBe("out.js");
    expect(parseArgs(["in.js", "--output", "out.js"]).output).toBe("out.js");
  });

  it("accepts only decimal positive safe integers", () => {
    expect(parseArgs(["in.js", "--max-passes=12"]).engine.maxPasses).toBe(12);
    expect(parseArgs(["in.js", "--replays", "3"]).verification.replays).toBe(3);
    expect(
      parseArgs(["in.js", "--sandbox", "--sandbox-timeout", "500"]).sandbox
        .timeoutMs
    ).toBe(500);

    for (const raw of [
      "0x10",
      "0b11",
      "1e3",
      "3.0",
      "+3",
      " 3",
      "3 ",
      "0",
      "-1",
      "9007199254740992",
    ]) {
      expect(() => parseArgs(["in.js", "--max-passes", raw])).toThrow(
        /positive integer/
      );
    }

    for (const raw of ["0x10", "1e3", "3.0"]) {
      expect(() => parseArgs(["in.js", `--max-passes=${raw}`])).toThrow(
        /positive integer/
      );
    }
  });

  it("keeps inline values explicit, including leading dashes", () => {
    expect(parseArgs(["in.js", "--output=-out.js"]).output).toBe("-out.js");
    expect(parseArgs(["in.js", "--output=--help"]).output).toBe("--help");
    expect(parseArgs(["in.js", "--output=--"]).output).toBe("--");
    expect(
      parseArgs(["in.js", "--rebuild", "--audit=--audit.json"]).verification
        .auditPath
    ).toBe("--audit.json");

    expect(() => parseArgs(["in.js", "--output", "-out.js"])).toThrow(
      /--output requires a file path/
    );
  });

  it("supports -- to end option parsing for dash-leading paths", () => {
    expect(parseArgs(["--", "-input.js"]).input).toBe("-input.js");
    expect(parseArgs(["--", "-input.js"]).mode).toBe("clean");
    expect(parseArgs(["--deobfuscate", "--", "-input.js"]).mode).toBe(
      "deobfuscate"
    );
    expect(parseArgs(["in.js", "--"]).input).toBe("in.js");
    expect(parseArgs(["--", "--output=out.js"]).input).toBe("--output=out.js");
    expect(parseArgs(["--", "--output=out.js"]).output).toBeNull();
    expect(parseArgs(["--", "--help"]).input).toBe("--help");
    expect(parseArgs(["--", "--"]).input).toBe("--");

    expect(() => parseArgs(["--"])).toThrow("Missing input file");
    expect(() => parseArgs(["in.js", "--", "--compact"])).toThrow(
      /Unexpected argument: --compact/
    );
    expect(() => parseArgs(["--", "-input.js", "--deobfuscate"])).toThrow(
      /Unexpected argument: --deobfuscate/
    );
    expect(() => parseArgs(["--", "--help", "in.js"])).toThrow(
      /Unexpected argument: in.js/
    );
    expect(() => parseArgs(["in.js", "--output", "--", "out.js"])).toThrow(
      /--output requires a file path/
    );
    expect(() => parseArgs(["in.js", "--max-passes", "--", "3"])).toThrow(
      /positive integer/
    );
  });

  it("rejects duplicate single-value options instead of overwriting", () => {
    expect(() =>
      parseArgs(["in.js", "--output", "a.js", "--output", "b.js"])
    ).toThrow(/duplicate option: --output/);
    expect(() =>
      parseArgs(["in.js", "-o", "a.js", "--output", "b.js"])
    ).toThrow(/duplicate option: --output/);
    expect(() =>
      parseArgs(["in.js", "--max-passes", "2", "--max-passes", "3"])
    ).toThrow(/duplicate option: --max-passes/);
    expect(() =>
      parseArgs(["in.js", "--source-type", "module", "--source-type", "script"])
    ).toThrow(/duplicate option: --source-type/);
    expect(() =>
      parseArgs([
        "in.js",
        "--analyze",
        "--analyses",
        "taint",
        "--analyses",
        "dataflow",
      ])
    ).toThrow(/duplicate option: --analyses/);
    expect(() =>
      parseArgs([
        "in.js",
        "--rebuild",
        "--audit",
        "a.json",
        "--audit",
        "b.json",
      ])
    ).toThrow(/duplicate option: --audit/);

    expect(parseArgs(["in.js", "--compact", "--compact"]).format.compact).toBe(
      true
    );
    expect(parseArgs(["in.js", "--jsx", "--jsx"]).parser.plugins).toEqual([
      "jsx",
    ]);
    expect(parseArgs(["in.js", "--clean", "--clean"]).mode).toBe("clean");
  });

  it("rejects empty positional input instead of overwriting it", () => {
    expect(() => parseArgs([""])).toThrow("Missing input file");
    expect(() => parseArgs(["", "in.js"])).toThrow("Missing input file");
    expect(() => parseArgs(["--", "", "in.js"])).toThrow("Missing input file");
    expect(() => parseArgs(["in.js", ""])).toThrow(/Unexpected argument/);
  });

  it("treats a standalone - as a literal path, not an option or stdio", () => {
    expect(parseArgs(["-"]).input).toBe("-");
    expect(parseArgs(["-", "--deobfuscate"])).toMatchObject({
      input: "-",
      mode: "deobfuscate",
    });
    expect(parseArgs(["--", "-"]).input).toBe("-");
    expect(parseArgs(["in.js", "-o", "-"]).output).toBe("-");
    expect(parseArgs(["in.js", "--output=-"]).output).toBe("-");

    expect(() => parseArgs(["-x"])).toThrow(/Unknown option: -x/);
    expect(() => parseArgs(["in.js", "-"])).toThrow(/Unexpected argument: -/);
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
    expect(() =>
      parseArgs(["in.js", "--max-passes", "9007199254740991"])
    ).toThrow(/at most 10000/);
    expect(parseArgs(["in.js", "--max-passes", "10000"]).engine.maxPasses).toBe(
      10_000
    );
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
