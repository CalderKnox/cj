import { hashJson } from "@cj/engine/hash.js";
import type { JsonObject } from "@cj/engine/hash.js";

import type { DecisionInput } from "./decision.js";

/** First behavioral difference reported by a fuzz differential. */
export interface FuzzCounterexample {
  readonly status?: string;
  readonly input?: JsonObject | null;
  readonly firstDifference?: JsonObject | null;
}

/** Minimal runtime-fuzz result consumed by the adjudication layer. */
export interface RuntimeFuzzResult {
  readonly engine?: string;
  readonly differential?: {
    readonly counterexamples?: readonly FuzzCounterexample[];
  };
}

/** Rejection derived from a trusted fuzz counterexample. */
export interface FuzzRejection {
  code: string;
  check: string;
  message: string;
  counterexamples: number;
  input: JsonObject | null;
  firstDifference: JsonObject | null;
}

/** 从 `cj-runtime-fuzz` 结果中筛选可信差分反例。 */
export function trustedCounterexamples(
  fuzz: RuntimeFuzzResult | null | undefined
) {
  if (!fuzz || fuzz.engine !== "cj-runtime-fuzz") {
    return [];
  }

  const counterexamples = fuzz.differential?.counterexamples;

  if (!Array.isArray(counterexamples)) {
    return [];
  }

  return counterexamples.filter(
    (entry) => entry?.status === "different" && entry?.firstDifference != null
  );
}

/** 把可信反例转换为 restore 拒绝记录。 */
export function fuzzRejection(fuzz: RuntimeFuzzResult | null | undefined) {
  const counterexamples = trustedCounterexamples(fuzz);
  const first = counterexamples[0];

  if (!first) {
    return null;
  }

  const rejection: FuzzRejection = {
    code: "behavior-mismatch",
    check: "differential",
    message: `runtime fuzz found ${counterexamples.length} counterexample(s)`,
    counterexamples: counterexamples.length,
    input: first.input ?? null,
    firstDifference: first.firstDifference ?? null,
  };

  return rejection;
}

/** 把可信 fuzz 反例收敛成一条精细化裁决。 */
export function fuzzDecision(fuzz: RuntimeFuzzResult | null | undefined) {
  const counterexamples = trustedCounterexamples(fuzz);
  const first = counterexamples[0];

  if (!first) {
    return null;
  }

  const summary: JsonObject = {
    input: first.input ?? null,
    firstDifference: first.firstDifference ?? null,
  };

  const decision: DecisionInput = {
    pass: "restore",
    kind: "fuzz",
    nodeType: "Program",
    start: null,
    end: null,
    path: "fuzz.differential.counterexamples[0]",
    ordinal: 0,
    verdict: "reject",
    check: "fuzz-differential",
    code: "behavior-mismatch",
    evidenceHash: `sha256:${hashJson(summary)}`,
    evidence: {
      counterexamples: counterexamples.length,
      ...summary,
    },
  };

  return decision;
}
