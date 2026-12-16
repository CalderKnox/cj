import { beforeEach, describe, expect, it, vi } from "vitest";

interface ManifestState {
  error: Error | null;
  contents: string | null;
}

const manifestState: ManifestState = vi.hoisted(() => ({
  error: null,
  contents: null,
}));

vi.mock(import("node:fs"), async (importOriginal) => {
  const actual = await importOriginal();
  const actualReadFileSync = actual.readFileSync;
  // SAFETY: the wrapper preserves the real readFileSync signature; only the
  // package manifest path is redirected for --version failure tests.
  const readFileSync = ((
    path: Parameters<typeof actualReadFileSync>[0],
    options?: Parameters<typeof actualReadFileSync>[1]
  ) => {
    if (String(path).endsWith("/cj/package.json")) {
      if (manifestState.error) {
        throw manifestState.error;
      }

      if (manifestState.contents !== null) {
        return manifestState.contents;
      }
    }

    return options === undefined
      ? actualReadFileSync(path)
      : actualReadFileSync(path, options);
  }) as typeof actualReadFileSync;

  return {
    ...actual,
    default: actual.default,
    readFileSync,
  };
});

import { runCli } from "cj/cli.js";

import { makeIo } from "./fixture-io.js";

beforeEach(() => {
  manifestState.error = null;
  manifestState.contents = null;
});

describe("runCli --version", () => {
  it("prints the package manifest version", async () => {
    manifestState.contents = '{"version":"1.2.3"}';
    const io = makeIo();

    await expect(runCli(["--version"], io)).resolves.toBe(0);

    expect(io.stdoutText()).toBe("1.2.3\n");
    expect(io.stderrText()).toBe("");
  });

  it("returns exit code 1 when the package manifest cannot be read", async () => {
    manifestState.error = new Error("EACCES: permission denied");
    const io = makeIo();

    await expect(runCli(["--version"], io)).resolves.toBe(1);

    expect(io.stdoutText()).toBe("");
    expect(io.stderrText()).toContain("cannot read version");
    expect(io.stderrText()).toContain("EACCES: permission denied");
  });

  it("returns exit code 1 when the package version is not a string", async () => {
    manifestState.contents = '{"version":42}';
    const io = makeIo();

    await expect(runCli(["--version"], io)).resolves.toBe(1);

    expect(io.stdoutText()).toBe("");
    expect(io.stderrText()).toContain("package.json version must be a string");
  });
});
