import { createRequire } from "node:module";

import { DEFAULT_CONFIG, mergeConfig, validateConfig } from "../config.js";
import { runNodeBin } from "../harness/commands.js";
import { execute } from "../harness/execute.js";

const require = createRequire(import.meta.url);

/**
 * 类型检查。
 *
 * 仓库以 TypeScript 构建；这里保留**运行时类型
 * 契约**检查公共 API 的签名、返回类型、错误契约与配置类型。`tsc -b` 提供静态类型证据，本 lane
 * 继续验证序列化边界与公共运行时契约。
 */
export const typesLane = {
  id: "check/types",
  label: "类型检查",
  category: "check",
  async run(ctx) {
    const typecheck = runNodeBin(
      ctx,
      "typescript",
      ["-b", "--pretty", "false"],
      { timeoutMs: 120_000 }
    );
    const library = await import("cj");
    const cli = await import("cj/cli.js");

    const checks = [
      check("library.exports", () => {
        for (const name of [
          "buildPlugins",
          "deobfuscate",
          "deobfuscateAsync",
          "mergeDeclarationAndAssignment",
        ]) {
          assert(
            typeof library[name] === "function",
            `cj export ${name} must be a function`
          );
        }
      }),
      check("library.deobfuscate.returns-string", () => {
        const output = library.deobfuscate("var a = 0x10 * 2;");
        assert(typeof output === "string", "deobfuscate must return a string");
        assert(output.includes("32"), "deobfuscate must fold 0x10 * 2");
      }),
      check("library.deobfuscate.sync-sandbox-contract", () => {
        let message = "";

        try {
          library.deobfuscate("var a = 1;", { sandbox: true });
        } catch (error) {
          message = error?.message ?? "";
        }

        assert(
          message.includes("deobfuscateAsync"),
          "sync sandbox must point at deobfuscateAsync"
        );
      }),
      check("library.deobfuscateAsync.returns-string", async () => {
        const output = await library.deobfuscateAsync("var a = 1;");
        assert(
          typeof output === "string",
          "deobfuscateAsync must resolve to a string"
        );
      }),
      check("cli.parseArgs.shape", () => {
        const parsed = cli.parseArgs(["input.js"]);
        assert(parsed.input === "input.js", "parseArgs must return input");
        assert(parsed.mode === "clean", "parseArgs must resolve the mode");
        assert(
          typeof parsed.parser === "object" && parsed.parser !== null,
          "parseArgs must return the normalized model"
        );
        assert(
          cli.parseArgs(["--help"]).help === true,
          "parseArgs help contract"
        );
      }),
      check("cli.runCli.contract", () => {
        assert(typeof cli.runCli === "function", "runCli must be a function");
        assert(typeof cli.HELP === "string", "HELP must be a string");
      }),
      check("vv.execute.contract", () => {
        const result = execute("(function () { return 1; })();");
        assert(result.ok === true, "execute.ok must be boolean true");
        assert(
          typeof result.value === "string",
          "execute.value must be a string"
        );
        assert(Array.isArray(result.logs), "execute.logs must be an array");
        assert(
          typeof result.fingerprint === "string",
          "execute.fingerprint must be a string"
        );
        assert(
          typeof result.truncated === "boolean",
          "execute.truncated must be a boolean"
        );
      }),
      check("config.validateConfig.rejects-wrong-type", () => {
        const invalid = mergeConfig(DEFAULT_CONFIG, {});
        invalid.execute.timeoutMs = 0;
        assertThrows(() => validateConfig(invalid));
      }),
    ];

    const results = [];

    for (const entry of checks) {
      results.push(await entry);
    }

    const failed = results.filter((entry) => entry.status === "fail").length;
    const findings = results
      .filter((entry) => entry.status === "fail")
      .map((entry) => ({
        severity: "error",
        code: `type-contract:${entry.name}`,
        message: entry.detail,
      }));

    if (!typecheck.ok) {
      findings.unshift({
        severity: "error",
        code: "typescript-build",
        message: `${typecheck.stdout}\n${typecheck.stderr}`.trim(),
      });
    }

    return {
      status: failed === 0 && typecheck.ok ? "pass" : "fail",
      summary: {
        mode: "tsc-build+runtime-contract",
        typescript: typescriptStatus(),
        typecheckExitCode: typecheck.status,
        typecheckDurationMs: typecheck.durationMs,
        checks: results.length,
        passed: results.length - failed,
        failed,
      },
      checks: [
        { name: "typescript.build", status: typecheck.ok ? "pass" : "fail" },
        ...results,
      ],
      findings,
    };
  },
};

function check(name, fn) {
  return (async () => {
    try {
      await fn();

      return { name, status: "pass" };
    } catch (error) {
      return { name, status: "fail", detail: error?.message ?? String(error) };
    }
  })();
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function assertThrows(fn) {
  try {
    fn();
  } catch {
    return;
  }

  throw new Error("expected function to throw");
}

function typescriptStatus() {
  try {
    require.resolve("typescript/package.json");

    return "installed";
  } catch {
    return "not-installed";
  }
}
