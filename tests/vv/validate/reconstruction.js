import { runBenchmark } from "../../reconstruction/benchmark.js";
import { createProofContext } from "../../reconstruction/certificate.js";
import { truncate } from "../harness/stable.js";

/**
 * 重建逆向问题验证（validate/reconstruction）。
 *
 * 把 `tests/reconstruction/` 的成对语料基准接入六阶段 V&V：
 * - 主指标是**证明规范形的精确恢复率**，不是残留代理；
 * - 每个 expression case 必须同时满足：混淆前后 oracle 一致、原/混淆各自
 *   到达同一证明规范形、所有证书可独立重证明；
 * - CFF case 只要求 oracle 一致（语句级证明规范形尚未实现），并在 summary
 *   中与 expression case 分开计数，避免把“未覆盖”算作“通过”。
 *
 * evidence 绑定 generated corpusHash 与 configHash；改变 seed / 阈值会改变
 * configHash，不能复用旧证据。
 */
export const reconstructionLane = {
  id: "validate/reconstruction",
  label: "重建逆向问题验证",
  category: "validate",
  async run(ctx) {
    const settings = ctx.config.reconstruction ?? {};
    const proof = await createProofContext("cj-vv-reconstruction");

    try {
      const report = await runBenchmark({
        count: settings.count ?? 10,
        seed: settings.seed ?? 7,
        tier: settings.tier ?? "proven",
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
        },
        context: proof.context,
      });

      const checks = [];
      const findings = [];

      for (const entry of report.cases) {
        const certificateOk = entry.certificates === entry.certificatesVerified;
        const expressionOk =
          entry.kind === "expression" ? entry.canonicalExact : true;
        const oracleOk = entry.obfuscationOracle && entry.reconstructionOracle;
        const passed = expressionOk && oracleOk && certificateOk;

        checks.push({
          id: `case:${entry.id}`,
          kind: "reconstruction",
          status: passed ? "pass" : "fail",
          caseKind: entry.kind,
          canonicalExact: entry.canonicalExact,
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
        summary: { error: truncate(error?.message ?? String(error), 1000) },
        checks: [],
        findings: [
          {
            severity: "error",
            code: "reconstruction-lane-error",
            file: "tests/vv/validate/reconstruction.js",
            message: truncate(error?.message ?? String(error), 1000),
          },
        ],
      };
    } finally {
      await proof.dispose();
    }
  },
};
