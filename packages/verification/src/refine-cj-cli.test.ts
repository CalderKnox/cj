/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unsafe-dictionary-type -- CLI contract tests parse injected JSON envelopes */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parseArgs, runCli } from "cj/cli.js";
import { afterAll, describe, expect, it } from "vitest";

function makeIo() {
  const stdout: string[] = [];
  const stderr: string[] = [];

  return {
    stdout: {
      write: (chunk: string) => {
        stdout.push(chunk);
      },
    },
    stderr: {
      write: (chunk: string) => {
        stderr.push(chunk);
      },
    },
    stdoutText: () => stdout.join(""),
    stderrText: () => stderr.join(""),
  };
}

function parseEnvelope(text: string) {
  const lines = text.trim().split("\n");

  expect(lines).toHaveLength(1);

  return JSON.parse(lines[0] ?? "") as {
    schemaVersion: number;
    error: { code: string; message: string; exitCode: number };
  };
}

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cj-refine-cli-"));

afterAll(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

function writeFixture(name: string, contents: string | Uint8Array) {
  const target = path.join(directory, name);

  fs.writeFileSync(target, contents);
  return target;
}

describe("refine: --version usage-only contract", () => {
  it("accepts --version and --help on their own", () => {
    const version = parseArgs(["--version"]);

    expect("help" in version).toBe(false);

    if (!("help" in version)) {
      expect(version.meta.version).toBe(true);
    }

    expect(parseArgs(["--help"])).toEqual({ help: true });
  });

  it("rejects --version combined with --help in either order", () => {
    expect(() => parseArgs(["--version", "--help"])).toThrow(
      /--version cannot be combined with other arguments/
    );
    expect(() => parseArgs(["--help", "--version"])).toThrow(
      /--version cannot be combined with other arguments/
    );
  });

  it("fails closed on the CLI when --version is combined with --help", async () => {
    const io = makeIo();

    await expect(runCli(["--version", "--help"], io)).resolves.toBe(1);

    expect(io.stdoutText()).toBe("");
    expect(io.stderrText()).toContain(
      "--version cannot be combined with other arguments"
    );
  });
});

describe("refine: input UTF-8 error classification", () => {
  it("classifies a missing input whose path mentions UTF-8 as a read error", async () => {
    const missing = path.join(directory, "not valid UTF-8 input.js");
    const io = makeIo();

    await expect(
      runCli([missing, "--deobfuscate", "--error-format", "json"], io)
    ).resolves.toBe(1);

    expect(io.stdoutText()).toBe("");
    expect(parseEnvelope(io.stderrText()).error.code).toBe("CJ_CLI_INPUT_READ");
  });

  it("still classifies undecodable input bytes as an invalid input", async () => {
    const invalid = writeFixture(
      "invalid-utf8.js",
      Uint8Array.from([0xff, 0xfe])
    );
    const io = makeIo();

    await expect(
      runCli([invalid, "--deobfuscate", "--error-format", "json"], io)
    ).resolves.toBe(1);

    expect(parseEnvelope(io.stderrText()).error.code).toBe(
      "CJ_CLI_INPUT_INVALID"
    );
  });
});

describe("refine: diagnostics prescan flag/value boundaries", () => {
  it("honors --error-format json when --event-log is missing its value", async () => {
    for (const argv of [
      ["--event-log", "--error-format", "json"],
      ["--event-log", "--error-format=json"],
    ]) {
      const io = makeIo();

      await expect(runCli(argv, io)).resolves.toBe(1);

      const envelope = parseEnvelope(io.stderrText());

      expect(envelope.error.code).toBe("CJ_CLI_USAGE");
      expect(envelope.error.message).toContain(
        "--event-log requires a file path"
      );
    }
  });

  it("still accepts a real event-log path followed by inline error format", async () => {
    const missing = path.join(directory, "missing-for-events.js");
    const log = path.join(directory, "refine-events.jsonl");
    const io = makeIo();

    await expect(
      runCli([missing, "--event-log", log, "--error-format=json"], io)
    ).resolves.toBe(1);

    expect(parseEnvelope(io.stderrText()).error.code).toBe("CJ_CLI_INPUT_READ");
    expect(fs.existsSync(log)).toBe(true);
  });

  it("honors the default text format for ordinary parse failures", async () => {
    const io = makeIo();

    await expect(runCli(["--nope"], io)).resolves.toBe(1);

    expect(io.stderrText()).toMatch(/^cj: Unknown option: --nope/u);
  });
});

describe("refine: evidence JSON error classification", () => {
  const input = writeFixture("evidence-input.js", "var a = 1;");

  async function evidenceCode(argv: string[]) {
    const io = makeIo();

    await expect(runCli(argv, io)).resolves.toBe(1);

    return parseEnvelope(io.stderrText()).error;
  }

  it("reports unreadable evidence as CJ_CLI_EVIDENCE_READ", async () => {
    const missing = path.join(directory, "missing-evidence.json");
    const error = await evidenceCode([
      input,
      "--analyze",
      "--dynamic",
      missing,
      "--error-format",
      "json",
    ]);

    expect(error.code).toBe("CJ_CLI_EVIDENCE_READ");
  });

  it.each([
    ["non-object root", "[]", /must be a JSON object/],
    ["malformed JSON", "{", /JSON/],
    ["forbidden key", '{"constructor":{"x":1}}', /forbidden JSON key/],
    [
      "maximum depth",
      `{"root":${"[".repeat(70)}0${"]".repeat(70)}}`,
      /maximum depth/,
    ],
  ])(
    "reports %s evidence as CJ_CLI_EVIDENCE_INVALID",
    async (_label, contents, pattern) => {
      const evidence = writeFixture(`dynamic-${_label}.json`, contents);
      const io = makeIo();

      await expect(
        runCli(
          [input, "--analyze", "--dynamic", evidence, "--error-format", "json"],
          io
        )
      ).resolves.toBe(1);

      const envelope = parseEnvelope(io.stderrText());

      expect(envelope.error.code).toBe("CJ_CLI_EVIDENCE_INVALID");
      expect(envelope.error.message).toMatch(pattern);
    }
  );

  it("reports non-UTF-8 evidence as CJ_CLI_EVIDENCE_INVALID", async () => {
    const evidence = writeFixture(
      "dynamic-invalid-utf8.json",
      Uint8Array.from([0xff, 0xfe])
    );
    const io = makeIo();

    await expect(
      runCli(
        [input, "--analyze", "--dynamic", evidence, "--error-format", "json"],
        io
      )
    ).resolves.toBe(1);

    const envelope = parseEnvelope(io.stderrText());

    expect(envelope.error.code).toBe("CJ_CLI_EVIDENCE_INVALID");
    expect(envelope.error.message).toContain("not valid UTF-8");
  });

  it("reports trace shape failures as CJ_CLI_EVIDENCE_INVALID", async () => {
    const trace = writeFixture("trace-array.json", "[]");
    const io = makeIo();

    await expect(
      runCli(
        [
          input,
          "--rebuild",
          "--insight",
          "--trace",
          trace,
          "--error-format",
          "json",
        ],
        io
      )
    ).resolves.toBe(1);

    const envelope = parseEnvelope(io.stderrText());

    expect(envelope.error.code).toBe("CJ_CLI_EVIDENCE_INVALID");
    expect(envelope.error.message).toContain("trace must be a JSON object");
  });

  it("accepts valid evidence within the byte bound and rejects oversized evidence as invalid", async () => {
    const valid = writeFixture(
      "dynamic-valid.json",
      JSON.stringify({ schemaVersion: 1, complete: true })
    );
    const ok = makeIo();

    await expect(
      runCli([input, "--analyze", "--dynamic", valid], ok)
    ).resolves.toBe(0);
    expect(ok.stderrText()).toBe("");

    const oversized = writeFixture(
      "dynamic-oversized.json",
      "x".repeat(1_048_577)
    );
    const io = makeIo();

    await expect(
      runCli(
        [input, "--analyze", "--dynamic", oversized, "--error-format", "json"],
        io
      )
    ).resolves.toBe(1);

    const envelope = parseEnvelope(io.stderrText());

    expect(envelope.error.code).toBe("CJ_CLI_EVIDENCE_INVALID");
    expect(envelope.error.message).toContain("exceeds 1048576 bytes");
  });

  it("preserves schema version error codes for explicit unsupported versions", async () => {
    const evidence = writeFixture(
      "dynamic-v2.json",
      JSON.stringify({ schemaVersion: 2, complete: true })
    );
    const io = makeIo();

    await expect(
      runCli(
        [input, "--analyze", "--dynamic", evidence, "--error-format", "json"],
        io
      )
    ).resolves.toBe(1);

    expect(parseEnvelope(io.stderrText()).error.code).toBe(
      "CJ_SCHEMA_VERSION_UNSUPPORTED"
    );
  });
});
