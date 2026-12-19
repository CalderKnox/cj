import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const repo = path.resolve(process.argv[2]);
const MINIMAL_ENV_KEYS = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TZ",
];
const minimalEnv = () =>
  Object.fromEntries(
    MINIMAL_ENV_KEYS.filter((key) => process.env[key] !== undefined).map(
      (key) => [key, process.env[key]]
    )
  );
const { parseArgs } = await import(
  pathToFileURL(path.join(repo, "packages", "cj", "dist", "cli.js")).href
);
const probes = {
  "literal leading dash": () =>
    assert.equal(parseArgs(["--", "-input.js"]).input, "-input.js"),
  "literal option-shaped filename": () => {
    const result = parseArgs(["--", "--help"]);
    assert.equal(result.input, "--help");
    assert.equal(result.help, undefined);
  },
  "literal equals signs": () =>
    assert.equal(parseArgs(["--", "--path=a=b.js"]).input, "--path=a=b.js"),
  "mixed options before delimiter": () => {
    const result = parseArgs([
      "--max-passes=2",
      "-o",
      "out=x.js",
      "--rebuild",
      "--",
      "-in.js",
    ]);
    assert.equal(result.input, "-in.js");
    assert.equal(result.output, "out=x.js");
    assert.equal(result.engine.maxPasses, 2);
    assert.equal(result.mode, "rebuild");
  },
  "missing and extra operands": () => {
    assert.throws(() => parseArgs(["--"]), /missing/i);
    assert.throws(() => parseArgs(["input.js", "--", "other.js"]));
    assert.throws(() => parseArgs(["--", "input.js", "--compact"]));
  },
  "pre-delimiter errors": () => {
    assert.throws(() => parseArgs(["--bad", "--", "-in.js"]), /unknown/i);
    assert.throws(() => parseArgs(["--clean", "--rebuild", "--", "-in.js"]));
    assert.throws(() => parseArgs(["--max-passes", "--", "-in.js"]));
  },
  "legacy forms": () => {
    assert.equal(parseArgs(["--help"]).help, true);
    assert.equal(parseArgs(["--version"]).meta.version, true);
    assert.equal(parseArgs(["--output=out=x.js", "in.js"]).output, "out=x.js");
  },
  "CLI subprocess": () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "cj-cli-probe-"));
    try {
      writeFileSync(path.join(cwd, "--fixture=x.js"), "console.log(41 + 1);");
      const run = spawnSync(
        process.execPath,
        [
          path.join(repo, "packages", "cj", "dist", "cli.js"),
          "--deobfuscate",
          "--",
          "--fixture=x.js",
        ],
        {
          cwd,
          encoding: "utf8",
          timeout: 10000,
          maxBuffer: 4 * 1024 * 1024,
          env: minimalEnv(),
        }
      );
      assert.equal(run.status, 0, run.stderr);
      assert.match(run.stdout, /console\.log/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
};
if (process.argv.includes("--follow-up-refusal")) {
  probes["CLI rejects a second operand without creating output"] = () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "cj-cli-refusal-"));
    try {
      writeFileSync(path.join(cwd, "-input.js"), "let value = 42;");
      const run = spawnSync(
        process.execPath,
        [
          path.join(repo, "packages", "cj", "dist", "cli.js"),
          "--deobfuscate",
          "-o",
          "out.js",
          "--",
          "-input.js",
          "unexpected.js",
        ],
        {
          cwd,
          encoding: "utf8",
          timeout: 10000,
          maxBuffer: 4 * 1024 * 1024,
          env: minimalEnv(),
        }
      );
      assert.equal(run.status, 1, run.stderr);
      assert.match(run.stderr, /Unexpected argument: unexpected[.]js/);
      assert.equal(run.stdout, "");
      assert.equal(existsSync(path.join(cwd, "out.js")), false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };
}

const outcomes = Object.entries(probes).map(([name, check]) => {
  try {
    check();
    return { name, pass: true };
  } catch (error) {
    return { detail: String(error).slice(0, 300), name, pass: false };
  }
});
console.log(JSON.stringify(outcomes, null, 2));
