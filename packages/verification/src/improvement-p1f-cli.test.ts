/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unsafe-dictionary-type -- CLI contract tests parse injected JSON envelopes and event records */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { HELP, parseArgs, runCli } from "cj/cli.js";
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

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cj-p1f-cli-"));

afterAll(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

function writeInput(name: string, contents: string) {
  const target = path.join(directory, name);

  fs.writeFileSync(target, contents, "utf-8");
  return target;
}

function parseEnvelope(text: string) {
  const lines = text.trim().split("\n");

  expect(lines).toHaveLength(1);

  return JSON.parse(lines[0] ?? "") as {
    schemaVersion: number;
    error: {
      code: string;
      message: string;
      exitCode: number;
      details: Record<string, unknown>;
      cause: unknown;
    };
  };
}

describe("CLI error envelope and compatibility", () => {
  it("preserves default text errors, output and exit codes", async () => {
    const input = writeInput("compat.js", "var a; a = 1;");
    const ok = makeIo();

    await expect(runCli([input, "--deobfuscate"], ok)).resolves.toBe(0);
    expect(ok.stderrText()).toBe("");
    expect(ok.stdoutText().replaceAll(/\s+/g, " ").trim()).toBe(
      "var a; a = 1;"
    );

    const bad = makeIo();

    await expect(runCli([input, "--nope"], bad)).resolves.toBe(1);
    expect(bad.stdoutText()).toBe("");
    expect(bad.stderrText()).toMatch(/^cj: Unknown option: --nope/u);
    expect(bad.stderrText()).toContain("Usage: cj");

    const help = makeIo();

    await expect(runCli(["--help"], help)).resolves.toBe(0);
    expect(help.stdoutText()).toBe(HELP);
    expect(
      parseArgs([
        input,
        "--deobfuscate",
        "--error-format",
        "json",
        "--event-log",
        "events.jsonl",
      ])
    ).toMatchObject({
      diagnostics: { errorFormat: "json", eventLogPath: "events.jsonl" },
    });
  });

  it("emits a parseable sorted JSON envelope without changing exit codes", async () => {
    const input = writeInput("json.js", "var b = 2;");
    const io = makeIo();

    await expect(
      runCli([input, "--nope", "--error-format", "json"], io)
    ).resolves.toBe(1);
    expect(io.stdoutText()).toBe("");

    const envelope = parseEnvelope(io.stderrText());

    expect(envelope).toMatchObject({
      schemaVersion: 1,
      error: {
        code: "CJ_CLI_USAGE",
        exitCode: 1,
      },
    });
    expect(envelope.error.message).toContain("Unknown option: --nope");
    expect(envelope.error.details).toEqual({});
    expect(envelope.error.cause).toMatchObject({ name: "Error" });

    const missing = makeIo();

    await expect(runCli(["--error-format=json"], missing)).resolves.toBe(1);
    expect(parseEnvelope(missing.stderrText()).error.code).toBe(
      "CJ_CLI_MISSING_INPUT"
    );

    const inline = makeIo();

    await expect(
      runCli([input, "--deobfuscate", "--error-format=json"], inline)
    ).resolves.toBe(0);
    expect(inline.stderrText()).toBe("");
  });

  it("maps input and evidence schema failures to stable codes", async () => {
    const missing = makeIo();

    await expect(
      runCli(
        [path.join(directory, "missing.js"), "--error-format", "json"],
        missing
      )
    ).resolves.toBe(1);
    expect(parseEnvelope(missing.stderrText()).error.code).toBe(
      "CJ_CLI_INPUT_READ"
    );

    const badUtf8 = path.join(directory, "bad-utf8.js");

    fs.writeFileSync(badUtf8, Uint8Array.from([0xff, 0xfe]));
    const badIo = makeIo();

    await expect(
      runCli([badUtf8, "--error-format", "json"], badIo)
    ).resolves.toBe(1);
    expect(parseEnvelope(badIo.stderrText()).error.code).toBe(
      "CJ_CLI_INPUT_INVALID"
    );

    const input = writeInput("schema.js", "var c = 3;");

    for (const version of [0, 2]) {
      const dynamicPath = path.join(directory, `dynamic-${version}.json`);

      fs.writeFileSync(
        dynamicPath,
        JSON.stringify({ schemaVersion: version, complete: true }),
        "utf-8"
      );
      const io = makeIo();

      await expect(
        runCli(
          [
            input,
            "--analyze",
            "--dynamic",
            dynamicPath,
            "--error-format",
            "json",
          ],
          io
        )
      ).resolves.toBe(1);

      const envelope = parseEnvelope(io.stderrText());

      expect(envelope.error.code).toBe("CJ_SCHEMA_VERSION_UNSUPPORTED");
      expect(envelope.error.exitCode).toBe(1);
      expect(envelope.error.details).toMatchObject({
        kind: "analysis.dynamic",
        field: "schemaVersion",
        expected: 1,
        actual: version,
      });
    }

    const legacyDynamicPath = path.join(directory, "dynamic-legacy.json");

    fs.writeFileSync(
      legacyDynamicPath,
      JSON.stringify({ complete: true }),
      "utf-8"
    );
    const legacyIo = makeIo();

    await expect(
      runCli([input, "--analyze", "--dynamic", legacyDynamicPath], legacyIo)
    ).resolves.toBe(0);
    expect(legacyIo.stderrText()).toBe("");

    const tracePath = path.join(directory, "trace-v2.json");

    fs.writeFileSync(tracePath, JSON.stringify({ schemaVersion: 2 }), "utf-8");
    const traceIo = makeIo();

    await expect(
      runCli(
        [
          input,
          "--rebuild",
          "--insight",
          "--trace",
          tracePath,
          "--error-format",
          "json",
        ],
        traceIo
      )
    ).resolves.toBe(1);
    expect(parseEnvelope(traceIo.stderrText()).error.code).toBe(
      "CJ_SCHEMA_VERSION_UNSUPPORTED"
    );
  });

  it("rejects event-log collisions without overwriting the input", async () => {
    const input = writeInput("collision.js", "var d = 4;");
    const io = makeIo();

    await expect(
      runCli(
        [
          input,
          "--deobfuscate",
          "--event-log",
          input,
          "--error-format",
          "json",
        ],
        io
      )
    ).resolves.toBe(1);
    expect(parseEnvelope(io.stderrText()).error.code).toBe(
      "CJ_CLI_PATH_COLLISION"
    );
    expect(fs.readFileSync(input, "utf-8")).toBe("var d = 4;");
  });
});

describe("CLI event and metrics sink", () => {
  it("is off by default and deterministic when enabled", async () => {
    const input = writeInput("events.js", "var e; e = 5;");
    const quiet = makeIo();

    await expect(runCli([input, "--deobfuscate"], quiet)).resolves.toBe(0);
    expect(quiet.stderrText()).toBe("");
    expect(
      fs
        .readdirSync(directory)
        .filter((name) => name.endsWith(".jsonl") && name.startsWith("events"))
    ).toEqual([]);

    const logOne = path.join(directory, "events-1.jsonl");
    const logTwo = path.join(directory, "events-2.jsonl");
    const ioOne = makeIo();
    const ioTwo = makeIo();

    await expect(
      runCli([input, "--deobfuscate", "--event-log", logOne], ioOne)
    ).resolves.toBe(0);
    await expect(
      runCli([input, "--deobfuscate", "--event-log", logTwo], ioTwo)
    ).resolves.toBe(0);

    const textOne = fs.readFileSync(logOne, "utf-8");
    const textTwo = fs.readFileSync(logTwo, "utf-8");

    expect(textTwo).toBe(textOne);
    expect(textOne).not.toContain(input);
    expect(textOne).not.toContain("var e");

    const lines = textOne.trim().split("\n");

    expect(lines.length).toBeGreaterThan(1);
    expect(lines).toEqual([...lines].sort());

    const records = lines.map(
      (line) =>
        JSON.parse(line) as {
          schemaVersion: number;
          event: string;
          fields: Record<string, unknown>;
        }
    );

    for (const record of records) {
      expect(record.schemaVersion).toBe(1);
      expect(record.event).toBeTypeOf("string");
      expect(Object.keys(record)).toEqual(Object.keys(record).sort());
    }

    expect(records.map((record) => record.event)).toEqual(
      expect.arrayContaining(["cli.start", "cli.complete"])
    );
    expect(
      records.some(
        (record) =>
          record.event === "metric" && record.fields.name === "cli.input_bytes"
      )
    ).toBe(true);
  });

  it("fails closed on event-log write errors and records error runs", async () => {
    const input = writeInput("events-error.js", "var f = 6;");
    const blocked = path.join(directory, "blocked-event-log");

    fs.mkdirSync(blocked);
    const io = makeIo();

    await expect(
      runCli(
        [
          input,
          "--deobfuscate",
          "--event-log",
          blocked,
          "--error-format",
          "json",
        ],
        io
      )
    ).resolves.toBe(1);
    expect(io.stdoutText()).toBe("");
    expect(parseEnvelope(io.stderrText()).error.code).toBe(
      "CJ_CLI_EVENT_LOG_WRITE"
    );

    const errorLog = path.join(directory, "error-events.jsonl");
    const errorIo = makeIo();

    await expect(
      runCli(
        [path.join(directory, "missing.js"), "--event-log", errorLog],
        errorIo
      )
    ).resolves.toBe(1);

    const records = fs
      .readFileSync(errorLog, "utf-8")
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            event: string;
            fields: Record<string, unknown>;
          }
      );

    expect(fs.statSync(errorLog).size).toBeGreaterThan(0);
    expect(
      records.some(
        (record) =>
          record.event === "cli.error" &&
          record.fields.code === "CJ_CLI_INPUT_READ"
      )
    ).toBe(true);
    expect(
      records.some(
        (record) =>
          record.event === "cli.complete" && record.fields.exitCode === 1
      )
    ).toBe(true);
  });

  it("does not write an event log when argument parsing fails", async () => {
    const log = path.join(directory, "parse-error.jsonl");
    const io = makeIo();

    await expect(
      runCli(["--nope", "--event-log", log, "--error-format", "json"], io)
    ).resolves.toBe(1);
    expect(fs.existsSync(log)).toBe(false);
    expect(parseEnvelope(io.stderrText()).error.code).toBe("CJ_CLI_USAGE");
  });

  it("never writes event logs or overwrites targets on --help paths", async () => {
    const input = writeInput("help-input.js", "var g = 7;");
    const existing = writeInput("help-existing.jsonl", "keep-me");
    const collisionIo = makeIo();

    await expect(
      runCli(
        ["--help", input, "--event-log", input, "--error-format", "json"],
        collisionIo
      )
    ).resolves.toBe(1);
    expect(collisionIo.stdoutText()).toBe("");
    expect(parseEnvelope(collisionIo.stderrText()).error.code).toBe(
      "CJ_CLI_PATH_COLLISION"
    );
    expect(fs.readFileSync(input, "utf-8")).toBe("var g = 7;");

    const overwriteIo = makeIo();

    await expect(
      runCli(
        ["--help", "--event-log", existing, "--error-format", "json"],
        overwriteIo
      )
    ).resolves.toBe(1);
    expect(overwriteIo.stdoutText()).toBe("");
    expect(parseEnvelope(overwriteIo.stderrText()).error.code).toBe(
      "CJ_CLI_USAGE"
    );
    expect(fs.readFileSync(existing, "utf-8")).toBe("keep-me");
  });

  it("rejects unknown options even when --help is present", async () => {
    const log = path.join(directory, "help-unknown.jsonl");

    for (const argv of [
      ["--help", "--nope", "--event-log", log],
      ["--nope", "--help"],
    ]) {
      const io = makeIo();

      await expect(runCli(argv, io)).resolves.toBe(1);
      expect(io.stdoutText()).toBe("");
      expect(io.stderrText()).toMatch(/Unknown option: --nope/u);
      expect(fs.existsSync(log)).toBe(false);
    }
  });
});
