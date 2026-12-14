import { verifyEquivalence } from "@cj/engine/equivalence.js";
import { deobfuscate } from "@cj/restore/deobfuscate.js";
import { expect } from "vitest";

/** 对每个输入检查输出中的预期片段。 */
export function expectOutputFragments(
  cases: readonly (readonly [string, string])[]
) {
  for (const [source, expected] of cases) {
    expect(deobfuscate(source), source).toContain(expected);
  }
}

/** 检查同一标记在各输入的输出中保留。 */
export function expectRetained(marker: string, sources: readonly string[]) {
  for (const source of sources) {
    expect(deobfuscate(source), source).toContain(marker);
  }
}

/** 对变换结果进行两次封闭运行时重放并检查等价性。 */
export async function expectEquivalentOutput(source: string) {
  const result = await verifyEquivalence(source, deobfuscate(source), {
    replays: 2,
  });
  expect(result.status, source).toBe("equivalent");
}
