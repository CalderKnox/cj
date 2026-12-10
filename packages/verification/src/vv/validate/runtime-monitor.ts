import { hashJson, truncate } from "../harness/stable.js";
import type { LaneFinding } from "../lanes.js";
import type { VvContext } from "../run.js";
import type { StageContext } from "../stages/helpers.js";

type Target = readonly [name: string, object: object];

const TARGETS: readonly Target[] = [
  ["Object.prototype", Object.prototype],
  ["Array.prototype", Array.prototype],
  ["String.prototype", String.prototype],
  ["Function.prototype", Function.prototype],
  ["RegExp.prototype", RegExp.prototype],
  ["JSON", JSON],
  ["Math", Math],
];

/**
 * 行为监控驱动的运行时验证：
 * - 去混淆过程不得改写关键内建对象 / 原型；
 * - 传给 deobfuscateAsync 的 options 不得被原地修改（深度冻结后仍可运行）。
 */
export const runtimeMonitorLane = {
  id: "validate/runtime-monitor",
  label: "运行时监控验证",
  category: "validate",
  async run(ctx: StageContext & Pick<VvContext, "deobfuscateAsync">) {
    const findings: LaneFinding[] = [];
    const before = snapshotBuiltins();

    const sample = ctx.cases
      .filter((testCase) => !testCase.options?.sandbox)
      .slice(0, 5);

    if (sample.length === 0) {
      return {
        status: "fail",
        summary: { reason: "no-monitor-cases" },
        findings: [
          {
            severity: "error",
            code: "runtime-monitor-no-cases",
            message: "没有可用于运行时监控的 case",
          },
        ],
      };
    }

    let mutations = 0;

    for (const testCase of sample) {
      await ctx.transforms.fresh(testCase);
      const after = snapshotBuiltins();

      for (const [index, entry] of before.entries()) {
        const next = after[index];

        if (!next || entry.hash === next.hash) {
          continue;
        }

        mutations++;
        findings.push({
          severity: "error",
          code: "builtin-mutation",
          file: entry.name,
          message: "去混淆过程改写了内建对象 / 原型",
        });
      }
    }

    let optionsMutation = false;
    const frozenCase = sample[0];

    if (!frozenCase) {
      throw new Error("runtime-monitor requires a sample case");
    }

    try {
      const options = deepFreeze({ ...frozenCase.options });
      await ctx.deobfuscateAsync(frozenCase.code, options);
    } catch (error) {
      optionsMutation = true;
      findings.push({
        severity: "error",
        code: "options-mutated",
        file: frozenCase.id,
        message: truncate(messageOf(error), 1000),
      });
    }

    return {
      status: mutations > 0 || optionsMutation ? "fail" : "pass",
      summary: {
        targets: TARGETS.map(([name]) => name),
        runs: sample.length,
        mutations,
        optionsMutation,
      },
      findings,
    };
  },
};

function snapshotBuiltins() {
  return TARGETS.map(([name, object]) => ({
    name,
    hash: hashJson(describeObject(object)),
  }));
}

function messageOf<T>(error: T) {
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = error.message;

    if (message !== undefined && message !== null) {
      return String(message);
    }
  }

  return String(error);
}

function describeObject<T extends object>(object: T) {
  return Object.getOwnPropertyNames(object)
    .sort()
    .map((name) => {
      const descriptor = Object.getOwnPropertyDescriptor(object, name);

      if (!descriptor) {
        return null;
      }

      return {
        name,
        configurable: descriptor.configurable,
        enumerable: descriptor.enumerable,
        writable: Boolean(descriptor.writable),
        get: typeof descriptor.get,
        set: typeof descriptor.set,
        valueType: typeof descriptor.value,
      };
    });
}

const deepFreeze: <T>(value: T, seen?: Set<object>) => T = (
  value,
  seen = new Set()
) => {
  if (!value || typeof value !== "object" || seen.has(value)) {
    return value;
  }

  seen.add(value);

  for (const entry of Object.values(value)) {
    deepFreeze(entry, seen);
  }

  return Object.freeze(value);
};
