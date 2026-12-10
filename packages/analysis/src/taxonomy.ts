/**
 * 程序分析引擎的 MECE 分层清单。
 *
 * 分层的判据是“回答的问题”，不是算法名称：
 * - 每一层只回答一个问题，因此互斥；
 * - 合起来覆盖清理器需要的结构、可观测效果、引用、数据流、抽象值、路径
 *   可行性、信息流与过程间解析，因此穷尽；
 * - `dependsOn` 只允许单向依赖，保证层间无环。
 *
 * `lattice.js` 是共享的格运算原语，不属于任何一层分析；`index.js` 只做
 * 编排与报告，不新增语义。
 *
 */

/** 单个分析层的清单条目。 */
export interface AnalysisLayer {
  readonly id: string;
  readonly module: string;
  readonly question: string;
  readonly dependsOn: readonly string[];
}

export const ANALYSIS_LAYERS: readonly AnalysisLayer[] = Object.freeze(
  [
    {
      id: "structure",
      module: "cfg.js",
      question: "哪些点可达？控制流如何连接？",
      dependsOn: [],
    },
    {
      id: "effects",
      module: "effect-model.js",
      question: "求值会产生哪些可观测效果？是否可安全删除？",
      dependsOn: [],
    },
    {
      id: "references",
      module: "references.js",
      question: "名字在何处被定义 / 读取 / 写入 / 调用？",
      dependsOn: ["structure"],
    },
    {
      id: "dataflow",
      module: "dataflow.js",
      question: "哪些定义到达某点？哪些变量在该点活跃？",
      dependsOn: ["structure", "references"],
    },
    {
      id: "abstract",
      module: "abstract-interpretation.js",
      question: "每点变量的可能抽象值是什么？",
      dependsOn: ["structure", "references"],
    },
    {
      id: "symbolic",
      module: "symbolic.js",
      question: "哪些路径可行？路径约束与符号返回值是什么？",
      dependsOn: ["structure", "references"],
    },
    {
      id: "callgraph",
      module: "callgraph.js",
      question: "调用点解析到哪些函数？函数摘要是什么？",
      dependsOn: ["structure", "references"],
    },
    {
      id: "taint",
      module: "taint.js",
      question: "敏感 source 能否到达 sink？",
      dependsOn: ["structure", "references", "callgraph"],
    },
    {
      id: "dynamic",
      module: "dynamic.js",
      question:
        "运行时实际执行了哪些分支 / 触达了哪些 sink，与静态证明是否一致？",
      dependsOn: ["structure", "abstract", "symbolic", "taint"],
    },
    {
      id: "orchestration",
      module: "index.js",
      question: "如何按需组合以上分析并输出稳定报告？",
      dependsOn: [
        "structure",
        "effects",
        "references",
        "dataflow",
        "abstract",
        "symbolic",
        "taint",
        "callgraph",
        "dynamic",
      ],
    },
  ].map((layer) =>
    Object.freeze({ ...layer, dependsOn: Object.freeze(layer.dependsOn) })
  )
);

/**
 * 校验分层清单本身满足 MECE 的结构约束。
 *
 * 只检查可机械验证的部分：id / module 唯一、依赖存在、依赖无环。
 * 语义上的“互斥且穷尽”由 `docs/program-analysis.md` 与各模块测试约束。
 *
 */
export function validateAnalysisLayers(
  layers: readonly AnalysisLayer[] = ANALYSIS_LAYERS
) {
  const errors: string[] = [];
  const ids = new Set<string>();
  const modules = new Set<string>();

  for (const layer of layers) {
    if (ids.has(layer.id)) {
      errors.push(`duplicate layer id: ${layer.id}`);
    }

    if (modules.has(layer.module)) {
      errors.push(`duplicate module: ${layer.module}`);
    }

    ids.add(layer.id);
    modules.add(layer.module);
  }

  for (const layer of layers) {
    for (const dependency of layer.dependsOn) {
      if (!ids.has(dependency)) {
        errors.push(`unknown dependency: ${layer.id} -> ${dependency}`);
      }
    }
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();

  const visit = (id: string, stack: readonly string[]): void => {
    if (visited.has(id)) {
      return;
    }

    if (visiting.has(id)) {
      errors.push(`dependency cycle: ${[...stack, id].join(" -> ")}`);

      return;
    }

    visiting.add(id);
    const layer = layers.find((entry) => entry.id === id);

    for (const dependency of layer?.dependsOn ?? []) {
      visit(dependency, [...stack, id]);
    }

    visiting.delete(id);
    visited.add(id);
  };

  for (const layer of layers) {
    visit(layer.id, []);
  }

  return { ok: errors.length === 0, errors };
}
