/** 候选的删除 / 改写范围。 */
export interface CandidateRange {
  start: number | null;
  end: number | null;
}

/** 候选的删除 / 改写范围是否覆盖不可观测写入。 */
export function rangeContainsUnobservableWrite(
  unobservableWrites: readonly (number | null | undefined)[],
  candidate: CandidateRange
) {
  if (unobservableWrites.length === 0) {
    return false;
  }
  const { start, end } = candidate;
  // 范围或写入位置未知时不能证明“不相交”，必须按覆盖处理（fail-closed）。
  if (
    typeof start !== "number" ||
    !Number.isInteger(start) ||
    start < 0 ||
    typeof end !== "number" ||
    !Number.isInteger(end) ||
    end < start
  ) {
    return true;
  }
  return unobservableWrites.some((position) => {
    if (
      typeof position !== "number" ||
      !Number.isInteger(position) ||
      position < 0
    ) {
      return true;
    }
    return position >= start && position < end;
  });
}
