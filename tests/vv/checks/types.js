import { createRequire } from "node:module";

import { DEFAULT_CONFIG, mergeConfig, validateConfig } from "../config.js";
import { execute } from "../harness/execute.js";

const require = createRequire(import.meta.url);

/**
 * 类型检查。
 *
 * 仓库是纯 JavaScript；在没有 TypeScript 的环境下，这里用**运行时类型
 * 契约**检查公共 API 的签名、返回类型、错误契约与配置类型。若安装了
 * TypeScript，会额外记录其可用性（便于后续接入 tsc）。
 */
export const typesLane = {
  id: "check/types",
  label: "类型检查",
  category: "check",
  async run() {
    const library = await import("../../../src/index.js");
    const cli = await import("../../../src/cli.js");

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
            `src/index.js export ${name} must be a function`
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

    return {
      status: failed > 0 ? "fail" : "pass",
      summary: {
        mode: "runtime-contract",
        typescript: typescriptStatus(),
        checks: results.length,
        passed: results.length - failed,
        failed,
      },
      checks: results,
      findings: results
        .filter((entry) => entry.status === "fail")
        .map((entry) => ({
          severity: "error",
          code: `type-contract:${entry.name}`,
          message: entry.detail,
        })),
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
