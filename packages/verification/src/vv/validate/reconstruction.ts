import { runBenchmark } from "../../reconstruction/benchmark.js";
import { createProofContext } from "../../reconstruction/certificate.js";
import { truncate } from "../harness/stable.js";
import { messageOf } from "../lanes.js";
import type { LaneFinding } from "../lanes.js";
import type { StageContext } from "../stages/helpers.js";

/**
 * 重建逆向问题验证（validate/reconstruction）。
 *
 * 把 `packages/verification/src/reconstruction/` 的成对语料基准接入六阶段 V&V：
 * - 主指标是**证明规范形的精确恢复率**，不是残留代理；
 * - 每个 expression case 必须同时满足：混淆前后 oracle 一致、原/混淆各自
 *   到达同一证明规范形、所有证书可独立重证明；
 * - CFF case 只要求 oracle 一致（语句级证明规范形尚未实现），并在 summary
 *   中与 expression case 分开计数，避免把“未覆盖”算作“通过”。
 *
 * evidence 绑定 generated corpusHash 与 configHash；改变 seed / 阈值会改变
 * configHash，不能复用旧证据。
 */

/** reconstruction lane 的逐检查结果。 */
export interface ReconstructionCheck {
  id: string;
  kind: string;
  status: "pass" | "fail";
  caseKind: string;
  canonicalExact: boolean;
  indirectOk: boolean;
  capabilityOk: boolean;
  capabilityOpen: boolean | null;
  rawExact: boolean;
  oracle: boolean;
  certificates: number;
  certificatesVerified: number;
}

export const reconstructionLane = {
  id: "validate/reconstruction",
  label: "重建逆向问题验证",
  category: "validate",
  async run(ctx: StageContext) {
    const settings = ctx.config.reconstruction ?? {};
    const proof = await createProofContext("cj-vv-reconstruction");

    try {
      const report = await runBenchmark({
        count: settings.count ?? 10,
        seed: settings.seed ?? 7,
        // SAFETY: the config schema restricts `tier` to "proven" | "tested".
        tier: (settings.tier ?? "proven") as "proven" | "tested",
        includeCff: settings.includeCff ?? true,
        includeNativeSource: settings.includeNativeSource ?? true,
        includeAliasTable: settings.includeAliasTable ?? true,
        includeFactoryTable: settings.includeFactoryTable ?? true,
        includeNestedTable: settings.includeNestedTable ?? true,
        includeSliceTable: settings.includeSliceTable ?? true,
        includeArrayMethodTable: settings.includeArrayMethodTable ?? true,
        includeJsonLiteral: settings.includeJsonLiteral ?? true,
        includeNumericBuiltin: settings.includeNumericBuiltin ?? true,
        includeObjectGlobal: settings.includeObjectGlobal ?? true,
        includeSplitString: settings.includeSplitString ?? true,
        includeArrayProjection: settings.includeArrayProjection ?? true,
        includeSequenceSplit: settings.includeSequenceSplit ?? true,
        includeIndirectCall: settings.includeIndirectCall ?? true,
        includeIndirectJump: settings.includeIndirectJump ?? true,
        includeWebpack: settings.includeWebpack ?? true,
        includeBrowserify: settings.includeBrowserify ?? true,
        includeEs6Syntax: settings.includeEs6Syntax ?? true,
        includeAsyncAwait: settings.includeAsyncAwait ?? true,
        includeClass: settings.includeClass ?? true,
        includeTypeScriptHelpers: settings.includeTypeScriptHelpers ?? true,
        bound: settings.bound ?? 1_048_576,
        thresholds: {
          canonicalExactRate: settings.canonicalExactRate ?? 0.95,
          oraclePassRate: settings.oraclePassRate ?? 1,
          certificatePassRate: settings.certificatePassRate ?? 1,
          nativeSourceCanonicalExactRate:
            settings.nativeSourceCanonicalExactRate ?? 1,
          aliasTableCanonicalExactRate:
            settings.aliasTableCanonicalExactRate ?? 1,
          factoryTableCanonicalExactRate:
            settings.factoryTableCanonicalExactRate ?? 1,
          nestedTableCanonicalExactRate:
            settings.nestedTableCanonicalExactRate ?? 1,
          sliceTableCanonicalExactRate:
            settings.sliceTableCanonicalExactRate ?? 1,
          arrayMethodTableCanonicalExactRate:
            settings.arrayMethodTableCanonicalExactRate ?? 1,
          jsonLiteralCanonicalExactRate:
            settings.jsonLiteralCanonicalExactRate ?? 1,
          numericBuiltinCanonicalExactRate:
            settings.numericBuiltinCanonicalExactRate ?? 1,
          objectGlobalCanonicalExactRate:
            settings.objectGlobalCanonicalExactRate ?? 1,
          splitStringCanonicalExactRate:
            settings.splitStringCanonicalExactRate ?? 1,
          arrayProjectionCanonicalExactRate:
            settings.arrayProjectionCanonicalExactRate ?? 1,
          sequenceSplitCanonicalExactRate:
            settings.sequenceSplitCanonicalExactRate ?? 1,
          indirectCallCanonicalExactRate:
            settings.indirectCallCanonicalExactRate ?? 1,
          indirectJumpCanonicalExactRate:
            settings.indirectJumpCanonicalExactRate ?? 1,
          indirectCallRefuseDecisionRate:
            settings.indirectCallRefuseDecisionRate ?? 1,
          indirectJumpRefuseDecisionRate:
            settings.indirectJumpRefuseDecisionRate ?? 1,
          webpackUnpackCanonicalExactRate:
            settings.webpackUnpackCanonicalExactRate ?? 1,
          webpackUnpackRefuseDecisionRate:
            settings.webpackUnpackRefuseDecisionRate ?? 1,
          browserifyUnpackCanonicalExactRate:
            settings.browserifyUnpackCanonicalExactRate ?? 1,
          browserifyUnpackRefuseDecisionRate:
            settings.browserifyUnpackRefuseDecisionRate ?? 1,
          es6SyntaxCanonicalExactRate:
            settings.es6SyntaxCanonicalExactRate ?? 1,
          es6SyntaxRefuseDecisionRate:
            settings.es6SyntaxRefuseDecisionRate ?? 1,
          asyncAwaitCanonicalExactRate:
            settings.asyncAwaitCanonicalExactRate ?? 1,
          asyncAwaitRefuseDecisionRate:
            settings.asyncAwaitRefuseDecisionRate ?? 1,
          classCanonicalExactRate: settings.classCanonicalExactRate ?? 1,
          classRefuseDecisionRate: settings.classRefuseDecisionRate ?? 1,
          typescriptHelpersCanonicalExactRate:
            settings.typescriptHelpersCanonicalExactRate ?? 1,
          typescriptHelpersRefuseDecisionRate:
            settings.typescriptHelpersRefuseDecisionRate ?? 1,
        },
        context: proof.context,
      });

      const checks: ReconstructionCheck[] = [];
      const findings: LaneFinding[] = [];
      const capabilityKinds = new Set([
        "webpack",
        "browserify",
        "es6-syntax",
        "async-await",
        "class",
        "typescript-helpers",
      ]);

      for (const entry of report.cases) {
        const certificateOk =
          Number.isInteger(entry.certificates) &&
          Number.isInteger(entry.certificatesVerified) &&
          entry.certificates >= 0 &&
          entry.certificatesVerified === entry.certificates;
        const expressionOk =
          entry.kind === "expression" ? entry.canonicalExact === true : true;
        const isIndirect =
          entry.kind === "indirect-call" || entry.kind === "indirect-jump";
        const indirectAccept = isIndirect && entry.verdict === "accept";
        const indirectRefuse = isIndirect && entry.verdict === "refuse";
        const indirectOk = Boolean(
          indirectAccept
            ? entry.programCanonicalExact === true &&
                entry.indirectPassEvidence === true
            : indirectRefuse
              ? entry.refuseDecisionMatched === true &&
                entry.passOutputUnchanged === true
              : !isIndirect
        );
        // L2：open capability metric 在 benchmark 中不参与总状态门禁；这里
        // 保持同一口径——open case 只报告证据，不算失败。gated metric 必须
        // 满足生产 pipeline accept / (适用时) 生产 reject 证据。
        const capabilityApplicable =
          entry.capability && capabilityKinds.has(entry.kind);
        const capabilityOk = capabilityApplicable
          ? entry.capabilityOpen === true ||
            entry.capabilityMetricPassed === true
          : true;
        const oracleApplicable = {
          obfuscation: entry.oracleApplicable?.obfuscation !== false,
          reconstruction: entry.oracleApplicable?.reconstruction !== false,
        };
        const oracleOk =
          (!oracleApplicable.obfuscation || entry.obfuscationOracle === true) &&
          (!oracleApplicable.reconstruction ||
            entry.reconstructionOracle === true);
        const passed =
          expressionOk &&
          indirectOk &&
          capabilityOk &&
          oracleOk &&
          certificateOk;

        checks.push({
          id: `case:${entry.id}`,
          kind: "reconstruction",
          status: passed ? "pass" : "fail",
          caseKind: entry.kind,
          canonicalExact: entry.canonicalExact,
          indirectOk,
          capabilityOk,
          capabilityOpen: entry.capabilityOpen ?? null,
          rawExact: entry.rawExact,
          oracle: oracleOk,
          certificates: entry.certificates,
          certificatesVerified: entry.certificatesVerified,
        });

        if (!expressionOk) {
          findings.push({
            severity: "error",
            code: "reconstruction-canonical-mismatch",
            file: entry.id,
            message: "原始与混淆输入未到达同一证明规范形",
            evidence: {
              canonical: truncate(entry.canonical ?? "", 500),
              reconstructed: truncate(entry.reconstructed ?? "", 500),
            },
          });
        }

        if (!indirectOk && indirectAccept) {
          const canonicalOk = entry.programCanonicalExact === true;

          findings.push({
            severity: "error",
            code: canonicalOk
              ? "reconstruction-indirect-pass-evidence-missing"
              : "reconstruction-indirect-canonical-mismatch",
            file: entry.id,
            message: canonicalOk
              ? "accept case canonical 相同，但生产 rebuild 未记录 indirect pass accept（证据可能空洞）"
              : "间接调用 / 跳转 accept case 未到达同一程序级规范形",
            evidence: {
              canonical: truncate(entry.programCanonical ?? "", 500),
              reconstructed: truncate(entry.programReconstructed ?? "", 500),
              indirectPassEvidence: entry.indirectPassEvidence ?? null,
              passAcceptDecisions: entry.passAcceptDecisions ?? null,
              passDisabledAcceptDecisions:
                entry.passDisabledAcceptDecisions ?? null,
            },
          });
        }

        if (!indirectOk && indirectRefuse) {
          findings.push({
            severity: "error",
            code: "reconstruction-indirect-refuse-decision-missing",
            file: entry.id,
            message: "间接调用 / 跳转 refuse case 未记录期望的拒绝裁决",
            evidence: {
              expected: entry.expected ?? null,
              passDecisions: entry.passDecisions,
              passOutputUnchanged: entry.passOutputUnchanged,
            },
          });
        }

        if (!indirectOk && isIndirect && !indirectAccept && !indirectRefuse) {
          findings.push({
            severity: "error",
            code: "reconstruction-indirect-verdict-invalid",
            file: entry.id,
            message: `间接调用 / 跳转 case 的 verdict 非法: ${String(
              entry.verdict
            )}`,
          });
        }

        if (!capabilityOk) {
          findings.push({
            severity: "error",
            code: "reconstruction-capability-metric-failed",
            file: entry.id,
            message: `Phase 3 capability ${entry.kind} / ${entry.variant} 未通过其 benchmark evaluator`,
            evidence: {
              verdict: entry.verdict,
              expected: entry.expected ?? null,
              passEvidence: entry.passEvidence ?? null,
              pipelineAcceptDecisions: entry.pipelineAcceptDecisions ?? null,
              passAcceptDecisions: entry.passAcceptDecisions ?? null,
              passDisabledAcceptDecisions:
                entry.passDisabledAcceptDecisions ?? null,
              equivalenceStatus: entry.equivalenceStatus ?? null,
              refuseDecisionMatched: entry.refuseDecisionMatched ?? null,
              pipelineRefuseMatched: entry.pipelineRefuseMatched ?? null,
              pipelineDecisions: entry.pipelineDecisions ?? null,
              productionRefuseOk: entry.productionRefuseOk ?? null,
              passBehaviorPreserved: entry.passBehaviorPreserved ?? null,
            },
          });
        }

        if (!oracleOk) {
          findings.push({
            severity: "error",
            code: "reconstruction-oracle-mismatch",
            file: entry.id,
            message: "V8 / QuickJS / reference 的行为不一致",
            evidence: {
              obfuscation: entry.oracle?.obfuscation?.ok ?? null,
              reconstruction: entry.oracle?.reconstruction?.ok ?? null,
            },
          });
        }

        if (!certificateOk) {
          findings.push({
            severity: "error",
            code: "reconstruction-certificate-unverified",
            file: entry.id,
            message: "存在无法独立重证明的重写证书",
            evidence: {
              total: entry.certificates,
              verified: entry.certificatesVerified,
            },
          });
        }
      }

      const { summary } = report;

      return {
        status:
          findings.length === 0 && summary.status === "pass" ? "pass" : "fail",
        summary: {
          ...summary,
          corpusHash: report.corpusHash,
          configHash: report.configHash,
          subset: report.subset,
        },
        checks,
        findings,
      };
    } catch (error) {
      return {
        status: "fail",
        summary: { error: truncate(messageOf(error), 1000) },
        checks: [],
        findings: [
          {
            severity: "error",
            code: "reconstruction-lane-error",
            file: "packages/verification/src/vv/validate/reconstruction.ts",
            message: truncate(messageOf(error), 1000),
          },
        ],
      };
    } finally {
      await proof.dispose();
    }
  },
};
