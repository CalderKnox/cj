import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 只替换 IO 与库入口，验证 CLI 的归一化 → 库选项传递；不执行真实流水线。
 */
const state = vi.hoisted(() => ({
  calls: [],
  stdout: "",
  stderr: "",
}));

vi.mock(import("../../src/utils/fs.js"), () => ({
  assertNoPathCollision: vi.fn(),
  readTextFile: vi.fn(() => "var a = 1;"),
  writeTextFile: vi.fn(),
}));

vi.mock(import("../../src/restore/index.js"), () => {
  const verified = (code) => ({
    code,
    changed: false,
    audit: { status: "verified" },
  });

  const record = (kind) => async (code, options) => {
    state.calls.push({ kind, options });

    return verified(code);
  };

  return {
    analyzeProgram: vi.fn(),
    cleanBundle: record("clean"),
    rebuildBundle: record("rebuild"),
    restoreProgram: record("restore"),
  };
});

import { HELP, runCli } from "../../src/cli.js";

function capture() {
  return {
    stdout: {
      write: (chunk) => {
        state.stdout += chunk;
      },
    },
    stderr: {
      write: (chunk) => {
        state.stderr += chunk;
      },
    },
  };
}

beforeEach(() => {
  state.calls = [];
  state.stdout = "";
  state.stderr = "";
});

describe("--decisions CLI wiring", () => {
  it("advertises the option in help", async () => {
    expect(HELP).toContain("--decisions");

    const code = await runCli(["--help"], capture());

    expect(code).toBe(0);
    expect(state.stdout).toContain("--decisions");
  });

  it.each([
    ["--rebuild", "rebuild"],
    ["--restore", "restore"],
    ["--clean", "clean"],
  ])("maps %s to adjudication: full", async (modeFlag, kind) => {
    const code = await runCli(["in.js", modeFlag, "--decisions"], capture());

    expect(code).toBe(0);
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0]).toMatchObject({
      kind,
      options: { adjudication: "full" },
    });
  });

  it("leaves adjudication unset without --decisions", async () => {
    const code = await runCli(["in.js", "--restore"], capture());

    expect(code).toBe(0);
    expect(state.calls[0].options).not.toHaveProperty("adjudication");
  });

  it("rejects --decisions outside the audit modes", async () => {
    const code = await runCli(
      ["in.js", "--deobfuscate", "--decisions"],
      capture()
    );

    expect(code).toBe(1);
    expect(state.calls).toHaveLength(0);
    expect(state.stderr).toContain("--decisions only applies to");
  });
});
