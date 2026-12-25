import { stableStringify } from "./stable.js";

/** 每个生产者独占登记能力；只向聚合门禁提供快照查询，不把标记写入报告。 */
export function createReportSnapshots<
  Report extends { readonly ok: boolean },
>() {
  const snapshots = new WeakMap<Report, string>();

  function record(report: Report) {
    if (report.ok) {
      try {
        snapshots.set(report, stableStringify(report));
      } catch {
        // 保留原报告用于诊断；无法序列化的结果没有可供门禁采用的快照。
      }
    }

    return report;
  }

  function lookup(
    submitted: Report | null | undefined,
    expected: Report | null | undefined
  ) {
    return submitted && submitted === expected
      ? snapshots.get(submitted)
      : undefined;
  }

  return { record, lookup };
}
