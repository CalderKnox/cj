import { sourceHash } from "@cj/analysis/dynamic.js";
import { sha256 } from "@cj/engine/hash.js";
import { cleanBundle } from "@cj/restore/clean.js";
import {
  OUTPUT_LINT_ARGS,
  classifyDiagnostics,
  lintCleanOutput,
  outputLintConfigHash,
} from "@cj/restore/output-lint.js";
import { runFuzzing } from "@cj/restore/runtime-fuzz.js";
import {
  collectRuntimeTrace,
  instrumentProgram,
} from "@cj/restore/runtime-instrument.js";
import { describe, expect, it } from "vitest";

type CleanResult = Awaited<ReturnType<typeof cleanBundle>>;

function prepareOf(result: CleanResult) {
  const audit = result.audit;

  if (!("prepare" in audit) || audit.prepare === undefined) {
    throw new Error("expected prepare evidence");
  }

  return audit.prepare;
}

function runtimeTraceOf(result: CleanResult) {
  const audit = result.audit;

  if (
    !("runtimeTrace" in audit) ||
    audit.runtimeTrace === undefined ||
    !("sourceHash" in audit.runtimeTrace)
  ) {
    throw new Error("expected runtime trace evidence");
  }

  return audit.runtimeTrace;
}

function fuzzOf(result: CleanResult) {
  const audit = result.audit;

  if (
    !("fuzz" in audit) ||
    audit.fuzz === undefined ||
    !("sourceHash" in audit.fuzz)
  ) {
    throw new Error("expected fuzz evidence");
  }

  return audit.fuzz;
}

describe("wave 8 runtime instrumentation hardening", () => {
  it("handles programs binding globalThis without crashing or bypassing probes", async () => {
    const code = `
      let globalThis = { hidden: 1 };
      function f(globalThis) {
        if (globalThis) { return 1; }
        return 0;
      }
      f(true);
    `;
    const trace = await collectRuntimeTrace(code);

    expect(trace.complete).toBe(true);
    expect(trace.calls.some((entry) => entry.name === "f")).toBe(true);
    expect(trace.branches.some((entry) => entry.taken === true)).toBe(true);
  });

  it("keeps probe descriptors read-only and closure-backed", async () => {
    const trace = await collectRuntimeTrace(`
      var d = Object.getOwnPropertyDescriptor(globalThis, "__cj_probe");
      var e = Object.getOwnPropertyDescriptor(globalThis, "__cj_events");
      if (!d || d.writable !== false || d.configurable !== false || d.enumerable !== false) {
        throw new Error("probe-descriptor");
      }
      if (!e || e.configurable !== false || e.enumerable !== false) {
        throw new Error("events-descriptor");
      }
    `);

    expect(trace.complete).toBe(true);
    expect(trace.limitations).not.toContain("runtime-trace-execution-failed");
  });

  it("prevents guest tampering from forging or suppressing events silently", async () => {
    const forged = await collectRuntimeTrace(`
      globalThis.__cj_probe = function () {};
      globalThis.__cj_test = function () { return false; };
      globalThis.__cj_events = [];
      Array.prototype.push = function () { return 0; };
      function f(x) { if (x) { return 1; } return 0; }
      f(true);
    `);

    expect(forged.complete).toBe(false);
    expect(
      forged.limitations.some((limitation) =>
        limitation.startsWith("runtime-trace-tamper")
      )
    ).toBe(true);

    const forgedCall = await collectRuntimeTrace(`
      globalThis.__cj_probe("branch", "forged", null, true, null);
      function f() { return 1; }
      f();
    `);

    expect(forgedCall.complete).toBe(false);
    expect(forgedCall.branches.some((entry) => entry.line === null)).toBe(
      false
    );
  });

  it("discloses eval, Function and string-timer uninstrumented code", async () => {
    const cases = [
      'eval("1");',
      '(0, eval)("1");',
      'Function("return 1")();',
      'new Function("return 1")();',
      'setTimeout("1", 0);',
    ];

    for (const code of cases) {
      const trace = await collectRuntimeTrace(code);

      expect(trace.complete).toBe(false);
      expect(trace.limitations).toContain(
        "runtime-trace-dynamic-code-uninstrumented"
      );
    }
  });

  it("fails closed on with-scope dynamic lookup", async () => {
    const trace = await collectRuntimeTrace(`
      with ({ x: true }) { if (x) { var y = 1; } }
    `);

    expect(trace.complete).toBe(false);
    expect(trace.limitations).toContain("runtime-trace-dynamic-scope");
  });

  it("keeps injected source valid with disabled directives and module syntax", () => {
    const code = '"use strict";\nconst x = 1; if (x) { x; }';
    const result = instrumentProgram(code);

    expect(result.code).toContain('"use strict";');
    expect(result.code.indexOf('"use strict";')).toBeLessThan(
      result.code.indexOf("__cj_probe")
    );
    expect(result.code).not.toContain("globalThis.__cj_probe");
  });

  it("marks fuzz incomplete when a trace is tampered with", async () => {
    const result = await runFuzzing(
      `
        globalThis.__cj_events = { length: "oops" };
        if (flag) { throw new Error("boom"); }
      `,
      { cases: [{ id: "case", globals: { flag: false } }] },
      { seed: 1, maxCases: 1, feedback: false }
    );

    expect(result.complete).toBe(false);
    expect(result.limitations).toContain("runtime-fuzz-trace-incomplete");
    expect(result.status).toBe("inconclusive");
  });
});

describe("wave 8 clean dynamic eval and evidence binding", () => {
  const DYNAMIC_EVAL_CODE = 'var out = "olleh".split("").reverse().join("");';

  it("does not apply dynamic-eval replacement when the override says disabled", async () => {
    const result = await cleanBundle(DYNAMIC_EVAL_CODE, {
      sandbox: true,
      dynamicEval: true,
      replays: 2,
    });

    expect(result.audit.clean.overrides).toContainEqual({
      option: "dynamicEval",
      requested: true,
      applied: false,
    });
    expect(result.code).toContain("split(");
    expect(result.code).not.toContain('"hello"');
    expect(prepareOf(result).dynamicEval?.replaced).toBe(0);
  });

  it("honours a caller-provided dynamicEval:false", async () => {
    const result = await cleanBundle(DYNAMIC_EVAL_CODE, {
      sandbox: true,
      dynamicEval: false,
      replays: 2,
    });

    expect(result.code).toContain("split(");
    expect(result.code).not.toContain('"hello"');
    expect(result.audit.clean.overrides).not.toContainEqual({
      option: "dynamicEval",
      requested: false,
      applied: true,
    });
  });

  it("binds clean sandbox dynamic evidence to the original and final sources", async () => {
    const code = `(function () {
      function dec(s, k) {
        var r = "";
        for (var i = 0; i < s.length; i++) {
          r += String.fromCharCode(s.charCodeAt(i) ^ k);
        }
        return r;
      }
      return dec("\\x10\\x1d\\x14\\x14\\x17", 0x78);
    })();`;
    const result = await cleanBundle(code, {
      sandbox: true,
      sandboxOptions: { timeoutMs: 500 },
      runtimeTrace: true,
      fuzz: { cases: [{ id: "empty" }], maxCases: 1 },
      replays: 2,
    });

    expect(result.audit.status).toBe("verified");

    const prepare = prepareOf(result);
    const trace = runtimeTraceOf(result);
    const fuzz = fuzzOf(result);

    expect(prepare.inputHash).toBe(sha256(code));
    expect(prepare.outputHash).not.toBe(sha256(code));
    expect(Reflect.get(result.audit, "rebuild")).toMatchObject({
      inputHash: prepare.outputHash,
    });
    expect(result.audit.inputHash).toBe(sha256(code));
    expect(result.audit.outputHash).toBe(sha256(result.code));
    expect(trace.sourceHash).toBe(sourceHash(code));
    expect(fuzz.sourceHash).toBe(sourceHash(code));
    expect(Reflect.get(result.audit, "evidenceBinding")).toMatchObject({
      originalHash: sha256(code),
      prepareHash: prepare.outputHash,
      outputHash: sha256(result.code),
      dynamicSource: "original",
    });
  });

  it("keeps dynamic evidence bound for unsandboxed clean", async () => {
    const code = "function f(x) { if (x) { return 1; } return 0; } f(1);";
    const result = await cleanBundle(code, {
      runtimeTrace: true,
      replays: 2,
    });

    expect(result.audit.status).toBe("verified");
    expect(runtimeTraceOf(result).sourceHash).toBe(sourceHash(code));
  });
});

describe("wave 8 output lint environment and classification", () => {
  it("pins a minimal spawn environment and explicit config in the hash", () => {
    const base = outputLintConfigHash({ version: "1.97.0" });
    const changedEnv = outputLintConfigHash({
      version: "1.97.0",
      environment: { PATH: "/bin", NODE_OPTIONS: "--require=evil" },
    });
    const changedConfig = outputLintConfigHash({
      version: "1.97.0",
      config: { explicit: false },
    });

    expect(changedEnv).not.toBe(base);
    expect(changedConfig).not.toBe(base);
  });

  it("makes the config hash differ from the legacy env-free shape", () => {
    const result = lintCleanOutput("var value = 1;\n", "let value = 1;\n");

    expect(result.status).toBe("pass");
    expect(result.configHash).not.toBe(
      outputLintConfigHash({
        version: result.version,
        profileArgs: OUTPUT_LINT_ARGS,
        environment: {},
      })
    );
  });

  it("classifies same-rule diagnostic substitution as introduced", () => {
    const input = [{ code: "eslint(no-unreachable)", message: "a" }];
    const output = [{ code: "eslint(no-unreachable)", message: "b" }];
    const result = classifyDiagnostics(output, input);

    expect(result.inherited).toEqual([]);
    expect(result.introduced).toHaveLength(1);
  });
});
