import { hashJson, truncate } from "../harness/stable.js";

const TARGETS = [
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
  async run(ctx) {
    const findings = [];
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

      for (let index = 0; index < before.length; index++) {
        if (before[index].hash === after[index].hash) {
          continue;
        }

        mutations++;
        findings.push({
          severity: "error",
          code: "builtin-mutation",
          file: before[index].name,
          message: "去混淆过程改写了内建对象 / 原型",
        });
      }
    }

    let optionsMutation = false;
    const frozenCase = sample[0];

    try {
      const options = deepFreeze({ ...frozenCase.options });
      await ctx.deobfuscateAsync(frozenCase.code, options);
    } catch (error) {
      optionsMutation = true;
      findings.push({
        severity: "error",
        code: "options-mutated",
        file: frozenCase.id,
        message: truncate(error?.message ?? String(error), 1000),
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

function describeObject(object) {
  return Object.getOwnPropertyNames(object)
    .sort()
    .map((name) => {
      const descriptor = Object.getOwnPropertyDescriptor(object, name);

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

function deepFreeze(value, seen = new Set()) {
  if (!value || typeof value !== "object" || seen.has(value)) {
    return value;
  }

  seen.add(value);

  for (const entry of Object.values(value)) {
    deepFreeze(entry, seen);
  }

  return Object.freeze(value);
}
