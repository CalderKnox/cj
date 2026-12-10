/**
 * 六个 V&V 阶段的唯一顺序与产物文件名。
 *
 * 顺序本身是契约：后一阶段可以读取前一阶段的产物，accept 只能消费
 * detect → test → verify → evaluate → confirm 形成的完整证据链。
 */
export const STAGE_ORDER = [
  "detect",
  "test",
  "verify",
  "evaluate",
  "confirm",
  "accept",
];

export const STAGE_META = {
  detect: {
    label: "检测",
    file: "01-detect.json",
    description: "静态缺陷探测与回归漂移",
  },
  test: {
    label: "测试",
    file: "02-test.json",
    description: "执行测试套件并核对通过率",
  },
  verify: {
    label: "验证",
    file: "03-verify.json",
    description: "差分语义、幂等、确定性与结构不变量",
  },
  evaluate: {
    label: "评估",
    file: "04-evaluate.json",
    description: "变换效果、体积、性能与质量评分",
  },
  confirm: {
    label: "确认",
    file: "05-confirm.json",
    description: "证据完整性、可复现性与需求追溯",
  },
  accept: {
    label: "验收",
    file: "06-accept.json",
    description: "按验收标准汇总最终裁决",
  },
};

/** 验收和确认所需的完整上游证据。 */
export const REQUIRED_UPSTREAM = ["detect", "test", "verify", "evaluate"];

export function stageFile(stage) {
  return STAGE_META[stage]?.file ?? `${stage}.json`;
}
