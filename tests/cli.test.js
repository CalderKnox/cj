import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { parseArgs } from "../src/cli.js";
import { runCli } from "../src/cli.js";

function makeIo() {
  const stdout = [];
  const stderr = [];
  return {
    stdout: { write: (chunk) => stdout.push(chunk) },
    stderr: { write: (chunk) => stderr.push(chunk) },
    stdoutText: () => stdout.join(""),
    stderrText: () => stderr.join(""),
  };
}

describe("parseArgs", () => {
  it("parses input, output and options", () => {
    expect(
      parseArgs([
        "in.js",
        "-o",
        "out.js",
        "--jsx",
        "--compact",
        "--max-passes",
        "3",
        "--decode-strings",
        "--max-rounds",
        "2",
      ]),
    ).toEqual({
      input: "in.js",
      output: "out.js",
      options: {
        parserPlugins: ["jsx"],
        compact: true,
        maxPasses: 3,
        decodeStrings: true,
        maxRounds: 2,
      },
    });
  });

  it("returns help without performing IO", () => {
    expect(parseArgs(["--help"])).toEqual({ help: true });
  });

  it("throws on invalid arguments", () => {
    expect(() => parseArgs([])).toThrow("Missing input file");
    expect(() => parseArgs(["a.js", "--nope"])).toThrow("Unknown option");
    expect(() => parseArgs(["a.js", "--max-passes", "0"])).toThrow("positive integer");
    expect(() => parseArgs(["a.js", "--sandbox-timeout", "0"])).toThrow("positive integer");
  });
});

describe("runCli", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cj-cli-"));
  const inputPath = path.join(directory, "input.js");
  const outputPath = path.join(directory, "output.js");

  afterAll(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("writes deobfuscated output to stdout", async () => {
    fs.writeFileSync(inputPath, "var a; a = 1;", "utf8");

    const io = makeIo();
    expect(await runCli([inputPath], io)).toBe(0);
    expect(io.stdoutText().replace(/\s+/g, " ").trim()).toBe("var a = 1;");
    expect(io.stderrText()).toBe("");
  });

  it("writes to an output file when requested", async () => {
    fs.writeFileSync(inputPath, "let b; b = 2;", "utf8");

    const io = makeIo();
    expect(await runCli([inputPath, "-o", outputPath], io)).toBe(0);
    expect(io.stdoutText()).toBe("");
    expect(fs.readFileSync(outputPath, "utf8").replace(/\s+/g, " ").trim()).toBe("let b = 2;");
  });

  it("returns exit code 1 when the input cannot be read", async () => {
    const io = makeIo();
    expect(await runCli([path.join(directory, "missing.js")], io)).toBe(1);
    expect(io.stderrText()).toContain("cannot read");
  });

  it("returns exit code 1 on invalid options", async () => {
    const io = makeIo();
    expect(await runCli([inputPath, "--nope"], io)).toBe(1);
    expect(io.stderrText()).toContain("Unknown option");
  });
});
