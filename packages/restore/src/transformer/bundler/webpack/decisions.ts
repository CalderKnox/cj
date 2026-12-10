import type { TransformStats } from "../../../model/stats.js";
import { recordVerdict } from "../../analysis/indirect-shared.js";
import type { VerdictCandidate } from "../../analysis/indirect-shared.js";
import { WEBPACK_KIND, WEBPACK_PASS } from "./constants.js";
import type { JsonObject } from "./constants.js";

/** A webpack rejection surface recorded in the decision log. */
export interface WebpackRefusal {
  reason: string;
  code?: string | null;
  evidence?: JsonObject;
}

/** 守卫族映射；具体原因保留在 code。 */
export const CHECK_BY_REASON: Readonly<Record<string, string>> = Object.freeze({
  "unsupported-wrapper": "self-contained-wrapper",
  "unsupported-runtime": "supported-runtime",
  "unsupported-table": "static-factory-map",
  "unsupported-factory": "supported-factory",
  "dynamic-require": "static-require",
  "host-module": "no-host-module",
  "async-chunk": "no-async-chunk",
  "module-table-mutation": "immutable-module-table",
  esm: "script-source",
  contract: "no-global-property",
  budget: "within-budget",
  circular: "acyclic-graph",
  directive: "directive-prologue",
  resolver: "resolver",
});

/** 把拒绝结果转成稳定 decision。 */
export function recordReject(
  stats: TransformStats,
  candidate: VerdictCandidate,
  refusal: WebpackRefusal
) {
  recordVerdict(stats, candidate, {
    pass: WEBPACK_PASS,
    kind: WEBPACK_KIND,
    verdict: "reject",
    check: CHECK_BY_REASON[refusal.reason] ?? "supported-shape",
    code: refusal.code ?? refusal.reason,
    ...(refusal.evidence ? { evidence: refusal.evidence } : {}),
  });
}
