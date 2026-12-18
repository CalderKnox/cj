import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  assertNoPathCollision,
  readTextFile,
  writeTextFile,
} from "@cj/core/utils/fs.js";
import { afterEach, describe, expect, it } from "vitest";

const roots: string[] = [];

function tempDirectory() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cj-core-fs-"));

  roots.push(directory);

  return directory;
}

afterEach(() => {
  for (const directory of roots.splice(0)) {
    fs.rmSync(directory, { force: true, recursive: true });
  }
});

describe("text file primitives", () => {
  it("decodes valid UTF-8, preserves a BOM and rejects malformed byte sequences", () => {
    const directory = tempDirectory();
    const validPath = path.join(directory, "valid.js");
    const bomPath = path.join(directory, "bom.js");
    const invalidPath = path.join(directory, "invalid.js");

    fs.writeFileSync(validPath, "var 值 = 1;", "utf8");
    fs.writeFileSync(
      bomPath,
      Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from("var 值 = 1;", "utf8"),
      ])
    );
    fs.writeFileSync(invalidPath, Buffer.from([0x76, 0x61, 0x72, 0xff, 0xfe]));

    expect(readTextFile(validPath)).toBe("var 值 = 1;");
    expect(readTextFile(bomPath)).toBe("\uFEFFvar 值 = 1;");
    expect(() => readTextFile(invalidPath)).toThrow(/not valid UTF-8/);
  });

  it("writes atomically without leaving temporary files behind", () => {
    const directory = tempDirectory();
    const target = path.join(directory, "out.js");

    writeTextFile(target, "var a = 1;");

    expect(fs.readFileSync(target, "utf8")).toBe("var a = 1;");
    expect(fs.readdirSync(directory)).toEqual(["out.js"]);

    writeTextFile(target, "var a = 2;");

    expect(fs.readFileSync(target, "utf8")).toBe("var a = 2;");
    expect(fs.readdirSync(directory)).toEqual(["out.js"]);
  });

  it("cleans up the temporary file when the atomic rename fails", () => {
    const directory = tempDirectory();
    const targetDirectory = path.join(directory, "target");

    fs.mkdirSync(targetDirectory);

    expect(() => writeTextFile(targetDirectory, "contents")).toThrow(
      /EISDIR|ENOTDIR|ENOTEMPTY|EEXIST|EPERM/
    );
    expect(fs.readdirSync(directory)).toEqual(["target"]);
    expect(fs.statSync(targetDirectory).isDirectory()).toBe(true);
  });

  it("preserves the permissions of an existing destination file", () => {
    const directory = tempDirectory();
    const target = path.join(directory, "restricted.js");

    fs.writeFileSync(target, "old", "utf8");

    if (process.platform !== "win32") {
      fs.chmodSync(target, 0o600);
    }

    writeTextFile(target, "new");

    expect(fs.readFileSync(target, "utf8")).toBe("new");

    if (process.platform !== "win32") {
      expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    }
  });
});

describe("path collision refusal", () => {
  it("rejects writes that alias the input, protected reads or each other", () => {
    const directory = tempDirectory();
    const realDirectory = path.join(directory, "real");
    const input = path.join(realDirectory, "input.js");
    const trace = path.join(directory, "trace.json");
    const output = path.join(directory, "out.js");

    fs.mkdirSync(realDirectory);
    fs.writeFileSync(input, "var a = 1;", "utf8");
    fs.writeFileSync(trace, "{}", "utf8");

    expect(() => assertNoPathCollision(input, [input])).toThrow(/input file/);
    expect(() =>
      assertNoPathCollision(input, [path.join(realDirectory, ".", "input.js")])
    ).toThrow(/input file/);
    expect(() => assertNoPathCollision(input, [trace], [trace])).toThrow(
      /overwrite/
    );
    expect(() =>
      assertNoPathCollision(input, [
        output,
        path.join(directory, ".", "out.js"),
      ])
    ).toThrow(/same file/);
    expect(() =>
      assertNoPathCollision(
        input,
        [output],
        [path.join(directory, "trace.json")]
      )
    ).not.toThrow();
  });

  it("resolves symlinked ancestors for paths whose intermediate directories do not exist yet", () => {
    const directory = tempDirectory();
    const realDirectory = path.join(directory, "real");
    const linkDirectory = path.join(directory, "link");
    const input = path.join(realDirectory, "input.js");

    fs.mkdirSync(realDirectory);
    fs.symlinkSync(realDirectory, linkDirectory, "dir");

    const viaLink = path.join(linkDirectory, "missing", "out.js");
    const viaReal = path.join(realDirectory, "missing", "out.js");

    expect(() => assertNoPathCollision(input, [viaLink, viaReal])).toThrow(
      /same file/
    );
  });

  it("rejects symlink and hardlink aliases of the input file", () => {
    const directory = tempDirectory();
    const input = path.join(directory, "input.js");
    const symlink = path.join(directory, "symlink.js");
    const hardlink = path.join(directory, "hardlink.js");

    fs.writeFileSync(input, "x", "utf8");
    fs.symlinkSync(input, symlink);

    expect(() => assertNoPathCollision(input, [symlink])).toThrow(/input file/);

    try {
      fs.linkSync(input, hardlink);
    } catch {
      return;
    }

    expect(() => assertNoPathCollision(input, [hardlink])).toThrow(
      /input file/
    );
  });

  it("refuses case-only collisions when the filesystem is case-insensitive", () => {
    const directory = tempDirectory();
    const input = path.join(directory, "input.js");
    const inputVariant = path.join(directory, "INPUT.JS");
    const output = path.join(directory, "out.js");
    const outputVariant = path.join(directory, "OUT.JS");

    fs.writeFileSync(input, "x", "utf8");

    const inputStat = fs.statSync(input);
    let caseInsensitive = false;

    try {
      const variantStat = fs.statSync(inputVariant);

      caseInsensitive =
        variantStat.dev === inputStat.dev && variantStat.ino === inputStat.ino;
    } catch {
      caseInsensitive = false;
    }

    if (caseInsensitive) {
      expect(() => assertNoPathCollision(input, [inputVariant])).toThrow(
        /input file/
      );
      expect(() =>
        assertNoPathCollision(input, [output, outputVariant])
      ).toThrow(/same file/);
    } else {
      expect(() => assertNoPathCollision(input, [inputVariant])).not.toThrow();
      expect(() =>
        assertNoPathCollision(input, [output, outputVariant])
      ).not.toThrow();
    }
  });
});
