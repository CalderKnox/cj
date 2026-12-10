import { hashJson } from "../../hash.js";
import { codecProbes } from "./codec.js";
import { domProbes } from "./dom.js";
import { identityProbes } from "./identity.js";
import { isolationProbes } from "./isolation.js";
import { nativeProbes } from "./native.js";
import { timingProbes } from "./timing.js";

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

/** 探针集合指纹（用于证据链）。 */
export const PROBE_SET_HASH = hashJson(PROBE_IDS);

/**
 * 按 id 取探针。
 *
 * @param {string} id
 * @returns {object | undefined}
 */
export function getProbe(id: string) {
  return PROBES.find((probe) => probe.id === id);
}
