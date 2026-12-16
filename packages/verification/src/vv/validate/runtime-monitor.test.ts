import { describe, expect, it } from "vitest";

import { createTransformCache } from "../harness/transform.js";
import type { DeobfuscateAsync, VvContext } from "../run.js";
import type { StageContext, TestCase } from "../stages/helpers.js";
import { runtimeMonitorLane } from "./runtime-monitor.js";

type MonitorContext = StageContext & Pick<VvContext, "deobfuscateAsync">;

function makeCase(options: TestCase["options"]) {
  return {
    id: "monitor/case",
    code: "var a = 1;",
    options,
    capabilities: {},
  };
}

function makeContext(
  cases: readonly TestCase[],
  deobfuscateAsync: DeobfuscateAsync
) {
  // SAFETY: runtimeMonitorLane only reads cases, transforms and
  // deobfuscateAsync from the shared stage context.
  return {
    cases,
    deobfuscateAsync,
    transforms: createTransformCache({ deobfuscateAsync }),
  } as MonitorContext;
}

describe("runtime monitor lane", () => {
  it("does not freeze shared nested corpus option objects", async () => {
    const nested = { timeoutMs: 250 };
    const options = { sandbox: false, sandboxOptions: nested };
    const testCase = makeCase(options);
    const ctx = makeContext([testCase], async (code) => code);

    const result = await runtimeMonitorLane.run(ctx);

    expect(result.status).toBe("pass");
    expect(result.summary?.optionsMutation).toBe(false);
    expect(Object.isFrozen(nested)).toBe(false);
    expect(Object.isFrozen(options)).toBe(false);
    expect(testCase.options).toBe(options);
  });

  it("does not classify unrelated frozen-options errors as options mutation", async () => {
    const deobfuscateAsync: DeobfuscateAsync = async () => {
      throw new TypeError("unsupported input");
    };
    const ctx = makeContext([makeCase({})], deobfuscateAsync);

    const result = await runtimeMonitorLane.run(ctx);

    expect(result.status).toBe("pass");
    expect(result.summary?.optionsMutation).toBe(false);
    expect(
      result.findings.some((finding) => finding.code === "options-mutated")
    ).toBe(false);
  });

  it("flags in-place option mutation without contaminating corpus options", async () => {
    const testCase = makeCase({ maxPasses: 2 });
    const deobfuscateAsync: DeobfuscateAsync = async (code, options) => {
      Reflect.set(options ?? {}, "maxPasses", 99);

      return code;
    };
    const ctx = makeContext([testCase], deobfuscateAsync);

    const result = await runtimeMonitorLane.run(ctx);

    expect(result.status).toBe("fail");
    expect(result.summary?.optionsMutation).toBe(true);
    expect(result.findings).toContainEqual(
      expect.objectContaining({ code: "options-mutated", file: "monitor/case" })
    );
    expect(testCase.options?.maxPasses).toBe(2);
  });
});
