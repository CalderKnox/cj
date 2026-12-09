import { recordVerdict } from "../../analysis/indirect-shared.js";
import { WEBPACK_KIND, WEBPACK_PASS } from "./constants.js";

/** 守卫族（check）映射；具体原因保留在 code。 */
export const CHECK_BY_REASON = Object.freeze({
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

/** 把拒绝结果转成稳定的 decision（pass/kind/check/code 都有固定词汇表）。 */
export function recordReject(stats, candidate, refusal) {
  recordVerdict(stats, candidate, {
    pass: WEBPACK_PASS,
    kind: WEBPACK_KIND,
    verdict: "reject",
    check: CHECK_BY_REASON[refusal.reason] ?? "supported-shape",
    code: refusal.code ?? refusal.reason ?? null,
    ...(refusal.evidence ? { evidence: refusal.evidence } : {}),
  });
}
