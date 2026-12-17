import { verifyEquivalence } from "@cj/engine/equivalence.js";
import { deobfuscate } from "@cj/restore/deobfuscate.js";
import { expect } from "vitest";

/** 拒绝空片段 / 空标记，避免 `toContain("")` 恒真。 */
function assertNonEmpty(value: string, label: string) {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

/** 对每个输入检查输出中的预期片段。 */
export function expectOutputFragments(
  cases: readonly (readonly [string, string])[]
) {
  if (cases.length === 0) {
    throw new TypeError("expectOutputFragments requires at least one case");
  }

  for (const [source, expected] of cases) {
    assertNonEmpty(expected, "expected output fragment");
    expect(deobfuscate(source), source).toContain(expected);
  }
}

/** 检查同一标记在各输入的输出中保留。 */
export function expectRetained(marker: string, sources: readonly string[]) {
  assertNonEmpty(marker, "retained marker");

  if (sources.length === 0) {
    throw new TypeError("expectRetained requires at least one source");
  }

  for (const source of sources) {
    expect(deobfuscate(source), source).toContain(marker);
  }
}

/** 对变换结果进行两次封闭运行时重放并检查等价性。 */
export async function expectEquivalentOutput(source: string) {
  assertNonEmpty(source, "equivalence source");

  const result = await verifyEquivalence(source, deobfuscate(source), {
    replays: 2,
  });

  expect(result.status, source).toBe("equivalent");
  expect(result.replays, source).toBeGreaterThanOrEqual(2);
  expect(result.stabilityChecked, source).toBe(true);
  expect(result.configMatch, source).toBe(true);
  expect(result.runtimeAccepted, source).toBe(true);
  expect(result.evidenceHash, source).toMatch(/^[0-9a-f]{64}$/);
  expect(result.original.fingerprints.length, source).toBeGreaterThanOrEqual(2);
  expect(result.restored.fingerprints.length, source).toBeGreaterThanOrEqual(2);
  expect(result.original.stable, source).toBe(true);
  expect(result.restored.stable, source).toBe(true);
  expect(result.original.truncated, source).toBe(false);
  expect(result.restored.truncated, source).toBe(false);
}
