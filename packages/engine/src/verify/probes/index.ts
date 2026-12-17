import { hashJson } from "../../hash.js";
import { codecProbes } from "./codec.js";
import { domProbes } from "./dom.js";
import { identityProbes } from "./identity.js";
import { isolationProbes } from "./isolation.js";
import { nativeProbes } from "./native.js";
import { timingProbes } from "./timing.js";
import type { Probe } from "./types.js";

/**
 * 全部对抗性探针，按执行顺序排列。
 *
 * 顺序有意义：随机源 / 熵流探针假设此前没有任何 guest 代码消费过对应
 * 流；计时探针使用相对差值，因此可以安全地排在会推进时钟的探针之后。
 */
export const PROBES = Object.freeze([
  ...isolationProbes,
  ...identityProbes,
  ...domProbes,
  ...nativeProbes,
  ...codecProbes,
  ...timingProbes,
]);

/** 探针 id 列表。 */
export const PROBE_IDS = Object.freeze(PROBES.map((probe) => probe.id));

/** 构造探针定义的稳定哈希材料（包含代码 / 步骤 / 检查函数源码）。 */
export function probeHashMaterial(probe: Probe) {
  return {
    id: probe.id,
    category: probe.category,
    description: probe.description,
    code: probe.code ?? null,
    steps: probe.steps
      ? probe.steps.map((step) => ({
          code: step.code,
          advanceMs: step.advanceMs ?? null,
        }))
      : null,
    expected: probe.expected ?? null,
    check: Function.prototype.toString.call(probe.check),
  };
}

/** 计算给定探针集合的稳定指纹（覆盖定义、代码与检查函数）。 */
export function probeSetHashFor(probes: readonly Probe[]) {
  return hashJson(probes.map(probeHashMaterial));
}

/** 探针集合指纹（用于证据链）。 */
export const PROBE_SET_HASH = probeSetHashFor(PROBES);

/**
 * 按 id 取探针。
 *
 * @param {string} id
 * @returns {object | undefined}
 */
export function getProbe(id: string) {
  return PROBES.find((probe) => probe.id === id);
}
