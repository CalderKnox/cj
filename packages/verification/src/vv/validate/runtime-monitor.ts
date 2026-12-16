import type { DeobfuscateOptions } from "@cj/restore/deobfuscate.js";

import { hashJson, stableStringify, truncate } from "../harness/stable.js";
import type { LaneFinding } from "../lanes.js";
import type { DeobfuscateAsync, VvContext } from "../run.js";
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
    let optionsMutation = false;
    let cloneFailures = 0;
    let freezeFailures = 0;
    const reportedMutations = new Set<number>();

    const recordBuiltinMutations = () => {
      const after = snapshotBuiltins();

      for (const [index, entry] of before.entries()) {
        const next = after[index];

        if (!next || sameBuiltinSnapshot(entry, next)) {
          continue;
        }

        if (reportedMutations.has(index)) {
          continue;
        }

        reportedMutations.add(index);
        mutations += 1;
        findings.push({
          severity: "error",
          code: "builtin-mutation",
          file: entry.name,
          message: "去混淆过程改写了内建对象 / 原型",
        });
      }
    };

    for (const testCase of sample) {
      let observed: DeobfuscateOptions;

      try {
        observed = cloneOptions(testCase.options ?? {});
      } catch (error) {
        cloneFailures += 1;
        findings.push({
          severity: "error",
          code: "options-clone-failed",
          file: testCase.id,
          message: truncate(thrownText(error), 1000),
        });
        continue;
      }

      let observedBefore: string;

      try {
        observedBefore = stableStringify(observed);
      } catch (error) {
        cloneFailures += 1;
        findings.push({
          severity: "error",
          code: "options-clone-failed",
          file: testCase.id,
          message: `options 无法规范化序列化: ${truncate(thrownText(error), 1000)}`,
        });
        continue;
      }

      let frozen: DeobfuscateOptions;

      try {
        frozen = deepFreeze(cloneOptions(testCase.options ?? {}));
      } catch (error) {
        freezeFailures += 1;
        findings.push({
          severity: "error",
          code: "options-freeze-failed",
          file: testCase.id,
          message: truncate(thrownText(error), 1000),
        });
        continue;
      }

      const control = await ctx.transforms.fresh({
        ...testCase,
        options: observed,
      });
      recordBuiltinMutations();

      let observedMutated = false;

      try {
        observedMutated = stableStringify(observed) !== observedBefore;
      } catch {
        observedMutated = true;
      }

      const frozenAttempt = await attemptRun(
        ctx.deobfuscateAsync,
        testCase.code,
        frozen
      );
      recordBuiltinMutations();

      const controlThrew = !control.ok;
      const controlError = control.ok ? null : control.error;
      const controlOutput = control.ok ? control.output : null;
      const frozenThrew = frozenAttempt.threw;
      const freezeChangedBehavior =
        controlThrew !== frozenThrew ||
        (controlThrew &&
          frozenThrew &&
          errorSignature(controlError) !==
            errorSignature(frozenAttempt.error)) ||
        (!controlThrew &&
          !frozenThrew &&
          controlOutput !== frozenAttempt.output);

      if (observedMutated || freezeChangedBehavior) {
        optionsMutation = true;

        const reasons: string[] = [];

        if (observedMutated) {
          reasons.push("deobfuscateAsync 原地修改了传入的 options");
        }

        if (freezeChangedBehavior) {
          reasons.push(
            frozenThrew
              ? thrownText(frozenAttempt.error)
              : "深冻结 options 后输出发生变化"
          );
        }

        findings.push({
          severity: "error",
          code: "options-mutated",
          file: testCase.id,
          message: truncate(reasons.join("; "), 1000),
        });
      }
    }

    return {
      status:
        mutations > 0 ||
        optionsMutation ||
        cloneFailures > 0 ||
        freezeFailures > 0
          ? "fail"
          : "pass",
      summary: {
        targets: TARGETS.map(([name]) => name),
        runs: sample.length,
        mutations,
        optionsMutation,
        cloneFailures,
        freezeFailures,
      },
      findings,
    };
  },
};

function snapshotBuiltins() {
  return TARGETS.map(([name, object]) => ({
    name,
    hash: hashJson(describeObject(object)),
    prototype: Object.getPrototypeOf(object),
    descriptors: Reflect.ownKeys(object).map((key) => ({
      key,
      descriptor: Object.getOwnPropertyDescriptor(object, key),
    })),
  }));
}

function sameBuiltinSnapshot(
  previous: ReturnType<typeof snapshotBuiltins>[number],
  next: ReturnType<typeof snapshotBuiltins>[number]
) {
  if (previous.hash !== next.hash) {
    return false;
  }

  if (!Object.is(previous.prototype, next.prototype)) {
    return false;
  }

  if (previous.descriptors.length !== next.descriptors.length) {
    return false;
  }

  for (const [index, entry] of previous.descriptors.entries()) {
    const other = next.descriptors[index];

    if (!other || !Object.is(entry.key, other.key)) {
      return false;
    }

    const left = entry.descriptor;
    const right = other.descriptor;

    if (!left || !right) {
      if (left !== right) {
        return false;
      }
      continue;
    }

    if (
      left.configurable !== right.configurable ||
      left.enumerable !== right.enumerable ||
      left.writable !== right.writable ||
      !Object.is(left.get, right.get) ||
      !Object.is(left.set, right.set) ||
      !Object.is(left.value, right.value)
    ) {
      return false;
    }
  }

  return true;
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

// oxlint-disable-next-line landmines/no-explicit-return-types -- recursive generic clone requires an explicit contract
function cloneOptions<T>(value: T, seen = new Map<object, unknown>()): T {
  if (typeof value !== "object" || value === null) {
    return value;
  }

  const cached = seen.get(value);

  if (cached !== undefined) {
    // SAFETY: seen maps each visited source object to the clone built from it.
    return cached as T;
  }

  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);

    for (const entry of value) {
      copy.push(cloneOptions(entry, seen));
    }

    // SAFETY: an array of cloned entries preserves the input array's element shape.
    return copy as T;
  }

  const copy = {};
  seen.set(value, copy);

  for (const key of Object.keys(value)) {
    Object.defineProperty(copy, key, {
      configurable: true,
      enumerable: true,
      value: cloneOptions(Reflect.get(value, key), seen),
      writable: true,
    });
  }

  // SAFETY: own enumerable properties are copied verbatim, so the record clone
  // retains the input object's structural shape.
  return copy as T;
}

async function attemptRun(
  deobfuscate: DeobfuscateAsync,
  code: string,
  options: DeobfuscateOptions
) {
  try {
    return {
      threw: false as const,
      error: null,
      output: await deobfuscate(code, options),
    };
  } catch (error) {
    return { threw: true as const, error, output: null };
  }
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function errorSignature(error: unknown) {
  if (typeof error === "object" && error !== null) {
    const fields = ["name", "message", "code"].map((key) => {
      try {
        const value: unknown = Reflect.get(error, key);

        return typeof value === "string" ? value : String(value ?? "");
      } catch {
        return "";
      }
    });

    return fields.join("\u0000");
  }

  try {
    return `value\u0000${String(error)}`;
  } catch {
    return "value\u0000";
  }
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function thrownText(error: unknown) {
  if (typeof error === "object" && error !== null) {
    try {
      const message: unknown = Reflect.get(error, "message");

      if (message !== undefined && message !== null) {
        return String(message);
      }
    } catch {
      return "Error";
    }
  }

  try {
    return String(error);
  } catch {
    return "Error";
  }
}

const deepFreeze: <T>(value: T, seen?: Set<object>) => T = (
  value,
  seen = new Set()
) => {
  if (!value || typeof value !== "object" || seen.has(value)) {
    return value;
  }

  seen.add(value);

  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);

    if (descriptor && "value" in descriptor) {
      deepFreeze(descriptor.value, seen);
    }
  }

  return Object.freeze(value);
};
