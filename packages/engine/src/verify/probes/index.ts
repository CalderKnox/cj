import { hashJson } from "../../hash.js";
import { codecProbes } from "./codec.js";
import { domProbes } from "./dom.js";
import { identityProbes } from "./identity.js";
import { isolationProbes } from "./isolation.js";
import { nativeProbes } from "./native.js";
import { normalizeProbeCheckSource as normalizeProbeCheck } from "./normalize.js";
import { timingProbes } from "./timing.js";
import type { Probe } from "./types.js";

export { normalizeProbeCheckSource } from "./normalize.js";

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

/**
 * 固定的内置探针 ID 集合（顺序即执行顺序）。
 *
 * 删除、改名或新增内置探针都必须同步更新本清单与
 * `PINNED_PROBE_SET_HASH`；否则证明义务校验失败关闭。
 */
export const PINNED_PROBE_IDS: readonly string[] = Object.freeze([
  "isolation.host-globals",
  "isolation.constructor-escape",
  "isolation.object-escape",
  "isolation.function-codegen",
  "isolation.bootstrap-traces",
  "isolation.stack-no-host",
  "isolation.global-constructor",
  "isolation.no-host-require",
  "isolation.engine-globals",
  "isolation.native-source",
  "isolation.stack-v8-shape",
  "identity.window-alias",
  "identity.window-prototype",
  "identity.window-tag",
  "identity.window-metrics",
  "identity.window-keys",
  "identity.navigator-fields",
  "identity.navigator-chain",
  "identity.navigator-plugins",
  "identity.navigator-ua-data",
  "identity.location-fields",
  "identity.location-mutation",
  "identity.screen-fields",
  "identity.storage-roundtrip",
  "identity.storage-named",
  "identity.storage-tag",
  "identity.intl",
  "identity.timezone-consistency",
  "identity.browser-apis",
  "identity.profile-presence",
  "dom.ready-state",
  "dom.document-shape",
  "dom.create-element",
  "dom.cookie",
  "dom.query-empty",
  "dom.title-mutation",
  "events.dispatch",
  "events.window-target",
  "events.observers",
  "network.surface",
  "network.fetch-rejects",
  "dom.element-classes",
  "dom.canvas-surface",
  "native.tostring",
  "native.user-function",
  "native.arities",
  "native.prototype-absent",
  "native.instance-keys",
  "native.getter-name",
  "codec.base64",
  "codec.url",
  "codec.text",
  "codec.json",
  "codec.sha256",
  "clock.performance",
  "clock.date",
  "clock.date-shape",
  "timers.timeout",
  "timers.interval",
  "timers.order",
  "timers.animation-frame",
  "random.deterministic",
  "crypto.random",
  "crypto.uuid",
]);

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
    check: normalizeProbeCheck(Function.prototype.toString.call(probe.check)),
  };
}

/** 计算给定探针集合的稳定指纹（覆盖定义、代码与检查函数）。 */
export function probeSetHashFor(probes: readonly Probe[]) {
  return hashJson(probes.map(probeHashMaterial));
}

/** 探针集合指纹（用于证据链）。 */
export const PROBE_SET_HASH = probeSetHashFor(PROBES);

/**
 * 固定的内置探针集合指纹。
 *
 * 该值必须是当前 `PROBES` 全部定义（ID / 类别 / 代码 / 步骤 / 检查函数）
 * 的指纹。任何探针代码或检查逻辑变更都会改变 `PROBE_SET_HASH`；这是有意
 * 设计的漂移门禁，变更探针时必须显式审查并同步更新此常量与
 * `PINNED_PROBE_IDS`。
 */
export const PINNED_PROBE_SET_HASH =
  "d34b6ec2b4beb768b3801686de123e599145a80de483decd4a3bc45359703415";

/**
 * 按 id 取探针。
 *
 * @param {string} id
 * @returns {object | undefined}
 */
export function getProbe(id: string) {
  return PROBES.find((probe) => probe.id === id);
}
