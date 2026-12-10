import { reconstructControlFlow } from "../reconstruct.js";
import type { ParsedCases } from "./evidence.js";

/**
 * 控制流重建阶段的薄包装。
 *
 * 真正的状态图 / 支配树 / 自然循环逻辑全部复用 `reconstructControlFlow`；
 * 这里只把“空结果”归一化为 null，让调用方返回稳定的 `unsupported-graph`。
 */
export function reconstructStatements(cases: ParsedCases, entryKey: string) {
  const statements = reconstructControlFlow(cases, entryKey);

  if (!statements || statements.length === 0) {
    return null;
  }

  return statements;
}
