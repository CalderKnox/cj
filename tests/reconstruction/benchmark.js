import { restoreProgram } from "../../src/restore/restore.js";
import { sha256, stableStringify } from "../vv/harness/stable.js";
import { checkCertificate, reconstructExpression } from "./certificate.js";
import {
  CORE_SUBSET,
  normalizeExpression,
  parseCoreExpression,
} from "./expression-core.js";
import { measureReconstruction } from "./fidelity.js";
import {
  generateCorpus,
  generateCffCase,
  generateCffLoopCase,
} from "./generator.js";
import { compareOracles } from "./oracle.js";

/**
 * 重建基准（inverse-problem benchmark）。
 *
 * 每个 expression case 依次验证：
 * 1. 混淆前后语义一致（独立 oracle：V8 / QuickJS / reference）；
 * 2. 原始表达式与混淆表达式各自进入**证明规范形**（proof normal form）；
 * 3. 两个规范形相同 ⇒ canonical exact recovery；
 * 4. 每一步重写证书都能被独立校验器重证明；
 * 5. 规范形与重建结果在三个 oracle 上一致。
 *
 * 主指标是 `canonicalExactRate`（对证明规范形的精确恢复），不是残留代理；
 * `rawExactRate` 只作为“是否连原始冗余也恢复”的次要信息。
 */
export const DEFAULT_THRESHOLDS = Object.freeze({
  canonicalExactRate: 0.95,
  oraclePassRate: 1,
  certificatePassRate: 1,
  programCanonicalExactRate: 1,
});

export async function runBenchmark(options = {}) {
  const context = options.context;

  if (!context) {
    throw new Error("runBenchmark() requires a z3 context");
  }

  const count = options.count ?? 10;
  const seed = options.seed ?? 1;
  const tier = options.tier ?? "proven";
  const includeCff = options.includeCff ?? false;
  const bound = options.bound ?? 1_048_576;
  const maxRounds = options.maxRounds ?? 64;
  const thresholds = { ...DEFAULT_THRESHOLDS, ...options.thresholds };

  const corpus = generateCorpus({ count, seed, tier });
  const cases = [];

  for (const testCase of corpus.cases) {
    cases.push(
      await evaluateExpressionCase(testCase, { context, bound, maxRounds })
    );
  }

  if (includeCff) {
    const cffCount = Math.max(1, Math.floor(count / 5));

    for (let index = 0; index < cffCount; index++) {
      cases.push(await evaluateCffCase(generateCffCase({ seed, index })));
      cases.push(await evaluateCffCase(generateCffLoopCase({ seed, index })));
    }
  }

  const summary = summarize(cases, thresholds);

  return {
    schemaVersion: 1,
    engine: "cj-reconstruction-benchmark-v0",
    subset: CORE_SUBSET.id,
    corpusHash: corpus.corpusHash,
    configHash: sha256(
      stableStringify({
        count,
        seed,
        tier,
        includeCff,
        bound,
        maxRounds,
        thresholds,
      })
    ),
    cases,
    summary,
  };
}

async function evaluateExpressionCase(testCase, options) {
  const { context, bound, maxRounds } = options;

  const obfuscationOracle = await compareOracles(
    testCase.original,
    testCase.obfuscated,
    { kind: "expression", env: testCase.env }
  );

  const canonical = await reconstructExpression(testCase.original, {
    context,
    bound,
    maxRounds,
  });
  const reconstructed = await reconstructExpression(testCase.obfuscated, {
    context,
    bound,
    maxRounds,
  });

  const reconstructionOracle = await compareOracles(
    canonical.code,
    reconstructed.code,
    { kind: "expression", env: testCase.env }
  );

  const certificates = [
    ...canonical.certificates,
    ...reconstructed.certificates,
  ];
  const certificateChecks = await Promise.all(
    certificates.map((certificate) =>
      checkCertificate(certificate, { context, bound })
    )
  );

  const canonicalFidelity = measureReconstruction(
    canonical.code,
    reconstructed.code
  );
  const rawFidelity = measureReconstruction(
    testCase.original,
    reconstructed.code
  );

  return {
    id: testCase.id,
    kind: "expression",
    tier: testCase.tier,
    original: testCase.original,
    obfuscated: testCase.obfuscated,
    canonical: canonical.code,
    reconstructed: reconstructed.code,
    canonicalExact: sameNormalized(canonical.code, reconstructed.code),
    rawExact: rawFidelity.exact,
    obfuscationOracle: obfuscationOracle.ok,
    reconstructionOracle: reconstructionOracle.ok,
    oracle: {
      obfuscation: obfuscationOracle,
      reconstruction: reconstructionOracle,
    },
    certificates: certificates.length,
    certificatesVerified: certificateChecks.filter((check) => check.ok).length,
    fidelity: {
      canonical: canonicalFidelity,
      raw: rawFidelity,
    },
    provenance: testCase.provenance,
  };
}

async function evaluateCffCase(testCase) {
  const oracle = await compareOracles(testCase.original, testCase.obfuscated, {
    kind: "program",
  });
  const fidelity = measureReconstruction(
    testCase.original,
    testCase.obfuscated,
    {
      kind: "program",
    }
  );

  // 程序级规范形由 `restoreProgram` 给出：strict rebuild + 封闭运行时
  // 等价验证（>= 2 replays）。两侧必须都 verified，且达到同一字节输出，
  // 才算 canonical exact。CFF 仍不进入表达式主指标（`canonicalExact`
  // 保持 false），而是作为独立的程序级类别单独计量。
  const canonicalForm = await restoreProgram(testCase.original, {
    replays: 2,
  });
  const reconstructedForm = await restoreProgram(testCase.obfuscated, {
    replays: 2,
  });
  const bothVerified =
    canonicalForm.audit.status === "verified" &&
    reconstructedForm.audit.status === "verified";
  const programCanonicalExact =
    bothVerified && canonicalForm.code === reconstructedForm.code;
  const programOracle = programCanonicalExact
    ? await compareOracles(canonicalForm.code, reconstructedForm.code, {
        kind: "program",
      })
    : null;

  return {
    id: testCase.id,
    kind: "cff",
    variant: testCase.variant ?? "linear",
    tier: "tested",
    original: testCase.original,
    obfuscated: testCase.obfuscated,
    canonical: null,
    reconstructed: null,
    canonicalExact: false,
    rawExact: fidelity.exact,
    obfuscationOracle: oracle.ok,
    reconstructionOracle: Boolean(programCanonicalExact && programOracle.ok),
    oracle: { obfuscation: oracle, reconstruction: programOracle },
    programCanonicalForm: "closed-runtime-verified",
    programCanonical: canonicalForm.code,
    programReconstructed: reconstructedForm.code,
    programCanonicalExact,
    programEvidence: {
      canonicalStatus: canonicalForm.audit.status,
      reconstructedStatus: reconstructedForm.audit.status,
      canonicalHash: canonicalForm.audit.outputHash,
      reconstructedHash: reconstructedForm.audit.outputHash,
      replays: 2,
    },
    certificates: 0,
    certificatesVerified: 0,
    fidelity: { canonical: null, raw: fidelity },
    provenance: testCase.provenance,
  };
}

function summarize(cases, thresholds) {
  const expressionCases = cases.filter((entry) => entry.kind === "expression");
  const programCases = cases.filter((entry) => entry.kind === "cff");
  const canonicalExact = expressionCases.filter(
    (entry) => entry.canonicalExact
  ).length;
  const programCanonicalExact = programCases.filter(
    (entry) => entry.programCanonicalExact
  ).length;
  const rawExact = expressionCases.filter((entry) => entry.rawExact).length;
  const oraclePass = cases.filter(
    (entry) => entry.obfuscationOracle && entry.reconstructionOracle
  ).length;
  const certificateTotal = cases.reduce(
    (total, entry) => total + entry.certificates,
    0
  );
  const certificateVerified = cases.reduce(
    (total, entry) => total + entry.certificatesVerified,
    0
  );

  const canonicalRate = rate(canonicalExact, expressionCases.length);
  const programCanonicalRate = rate(programCanonicalExact, programCases.length);
  const oracleRate = rate(oraclePass, cases.length);
  const certificateRate = rate(certificateVerified, certificateTotal);

  return {
    cases: cases.length,
    expressionCases: expressionCases.length,
    cffCases: cases.length - expressionCases.length,
    canonicalExact,
    canonicalExactRate: canonicalRate,
    programCanonicalExact,
    programCanonicalExactRate: programCanonicalRate,
    rawExact,
    rawExactRate: rate(rawExact, expressionCases.length),
    oraclePass,
    oraclePassRate: oracleRate,
    certificates: certificateTotal,
    certificatesVerified: certificateVerified,
    certificatePassRate: certificateRate,
    confidence: {
      canonicalExact: wilsonInterval(canonicalExact, expressionCases.length),
      programCanonicalExact: wilsonInterval(
        programCanonicalExact,
        programCases.length
      ),
      oraclePass: wilsonInterval(oraclePass, cases.length),
    },
    thresholds,
    status:
      canonicalRate >= thresholds.canonicalExactRate &&
      oracleRate >= thresholds.oraclePassRate &&
      certificateRate >= thresholds.certificatePassRate &&
      (programCases.length === 0 ||
        programCanonicalRate >= thresholds.programCanonicalExactRate)
        ? "pass"
        : "open",
  };
}

function sameNormalized(left, right) {
  return (
    stableStringify(normalizeExpression(parseCoreExpression(left))) ===
    stableStringify(normalizeExpression(parseCoreExpression(right)))
  );
}

function rate(successes, total) {
  return total === 0 ? 0 : successes / total;
}

/** Wilson 95% 置信区间；小样本下比正态近似可靠。 */
export function wilsonInterval(successes, total, z = 1.96) {
  if (total === 0) {
    return { low: 0, high: 1, centre: 0 };
  }

  const p = successes / total;
  const denominator = 1 + (z * z) / total;
  const centre = (p + (z * z) / (2 * total)) / denominator;
  const margin =
    (z * Math.sqrt((p * (1 - p) + (z * z) / (4 * total)) / total)) /
    denominator;

  return {
    low: round(Math.max(0, centre - margin)),
    high: round(Math.min(1, centre + margin)),
    centre: round(centre),
  };
}

function round(value) {
  return Math.round(value * 10_000) / 10_000;
}
