import stageOrder from "./stage-order.json" with { type: "json" };

/**
 * 六个 V&V 阶段的唯一顺序与产物文件名。
 *
 * 数据保存在 `stage-order.json`，以便 TypeScript 证据写入方与纯 Node 的
 * `.github/scripts/assert-stage.mjs` 消费同一份事实，而不依赖运行时类型剥离。
 * 顺序本身是契约：后一阶段可以读取前一阶段的产物，accept 只能消费
 * detect → test → verify → evaluate → confirm 形成的完整证据链。
 */
export type StageName = keyof typeof stageOrder.meta;

interface StageMeta {
  label: string;
  file: string;
  description: string;
}

const META_BY_NAME: Record<string, StageMeta> = stageOrder.meta;

/** 阶段执行顺序；`stage-order.json` 与 `STAGE_META` 的键集合由 V&V 测试约束。 */
// SAFETY: stage-order.json is checked in with the stage meta it is compared
// against; the order entries are keys of that same object.
export const STAGE_ORDER = stageOrder.order as readonly StageName[];

/** 阶段标签、产物文件名与说明。 */
export const STAGE_META = stageOrder.meta satisfies Record<
  StageName,
  StageMeta
>;

/** 验收和确认所需的完整上游证据。 */
// SAFETY: requiredUpstream is checked in next to the stage meta and validated
// by the stage-order contract tests.
export const REQUIRED_UPSTREAM =
  stageOrder.requiredUpstream as readonly StageName[];

/** 返回阶段的证据文件名；未知阶段回退为 `<stage>.json`。 */
export function stageFile(stage: string) {
  return META_BY_NAME[stage]?.file ?? `${stage}.json`;
}
