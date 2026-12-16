import { beforeEach, describe, expect, it, vi } from "vitest";

interface CallOptions {
  adjudication?: string;
}

interface CallRecord {
  kind: string;
  options?: CallOptions;
}

interface MockAudit {
  status: string;
  rejection?: { code: string; message: string } | null;
}

type RestoreModule = typeof import("@cj/restore");

/**
 * 只替换 IO 与库入口，验证 CLI 的归一化 → 库选项传递；不执行真实流水线。
 */
const state = vi.hoisted(() => ({
  // SAFETY: the mutable test log starts empty; the assertion fixes its element type.
  calls: [] as CallRecord[],
  // SAFETY: tests only replace this with audit shapes the CLI boundary checks.
  audit: { status: "verified", rejection: null } as MockAudit,
  stdout: "",
  stderr: "",
}));

vi.mock(import("@cj/core/utils/fs.js"), () => ({
  assertNoPathCollision: vi.fn<() => void>(),
  readTextFile: vi.fn<() => string>(() => "var a = 1;"),
  writeTextFile: vi.fn<() => void>(),
}));

vi.mock(import("@cj/restore"), () => {
  const verified = (code: string) => ({
    code,
    changed: false,
    audit: state.audit,
  });

  return {
    analyzeProgram: vi.fn<RestoreModule["analyzeProgram"]>(),
    cleanBundle: vi.fn<RestoreModule["cleanBundle"]>(
      async (code: string, options?: CallOptions) => {
        state.calls.push({ kind: "clean", options });

        // SAFETY: the CLI only reads `code`, `changed` and `audit.status` from
        // the mocked pipeline results; any real result shape is a supertype.
        return verified(code) as Awaited<
          ReturnType<RestoreModule["cleanBundle"]>
        >;
      }
    ),
    rebuildBundle: vi.fn<RestoreModule["rebuildBundle"]>(
      (code: string, options?: CallOptions) => {
        state.calls.push({ kind: "rebuild", options });

        // SAFETY: the CLI only reads `code`, `changed` and `audit.status` from
        // the mocked pipeline results; any real result shape is a supertype.
        return verified(code) as ReturnType<RestoreModule["rebuildBundle"]>;
      }
    ),
    restoreProgram: vi.fn<RestoreModule["restoreProgram"]>(
      async (code: string, options?: CallOptions) => {
        state.calls.push({ kind: "restore", options });

        // SAFETY: the CLI only reads `code`, `changed` and `audit.status` from
        // the mocked pipeline results; any real result shape is a supertype.
        return verified(code) as Awaited<
          ReturnType<RestoreModule["restoreProgram"]>
        >;
      }
    ),
  };
});

import { HELP, runCli } from "cj/cli.js";

function capture() {
  return {
    stdout: {
      write: (chunk: string) => {
        state.stdout += chunk;
      },
    },
    stderr: {
      write: (chunk: string) => {
        state.stderr += chunk;
      },
    },
  };
}

beforeEach(() => {
  state.calls = [];
  state.audit = { status: "verified", rejection: null };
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
    expect(state.calls[0]?.options).not.toHaveProperty("adjudication");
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

describe("verified audit status handling", () => {
  it("refuses an unverified clean result even with --no-strict", async () => {
    state.audit = {
      status: "unverified",
      rejection: { code: "behavior-mismatch", message: "mismatch" },
    };

    const code = await runCli(["in.js", "--clean", "--no-strict"], capture());

    expect(code).toBe(1);
    expect(state.stdout).toBe("");
    expect(state.stderr).toContain("refused an unverified result");
    expect(state.stderr).toContain("--clean is always strict");
  });

  it("refuses an unverified result without explicit --no-strict", async () => {
    state.audit = {
      status: "unverified",
      rejection: { code: "behavior-mismatch", message: "mismatch" },
    };

    const code = await runCli(["in.js", "--restore"], capture());

    expect(code).toBe(1);
    expect(state.stdout).toBe("");
    expect(state.stderr).toContain("refused an unverified result");
    expect(state.stderr).toContain("without --no-strict");
  });

  it("keeps an unverified result only for explicit --no-strict", async () => {
    state.audit = {
      status: "unverified",
      rejection: { code: "behavior-mismatch", message: "mismatch" },
    };

    const code = await runCli(["in.js", "--restore", "--no-strict"], capture());

    expect(code).toBe(0);
    expect(state.stdout).toBe("var a = 1;");
    expect(state.stderr).toContain("warning: restore kept an unverified");
  });

  it.each(["pending", "failed"])(
    "fails closed on unexpected audit status %s",
    async (status) => {
      state.audit = { status, rejection: null };

      const code = await runCli(["in.js", "--rebuild"], capture());

      expect(code).toBe(1);
      expect(state.stdout).toBe("");
      expect(state.stderr).toContain("unexpected audit status");
    }
  );
});
