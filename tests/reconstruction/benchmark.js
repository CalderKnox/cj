import { cleanBundle } from "../../src/restore/clean.js";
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
  generateArrayMethodCase,
  generateArrayProjectionCase,
  generateSequenceSplitCase,
  generateCorpus,
  generateCffCase,
  generateCffLoopCase,
  generateAliasTableCase,
  generateFactoryTableCase,
  generateJsonLiteralCase,
  generateNativeSourceCase,
  generateNestedTableCase,
  generateNumericBuiltinCase,
  generateObjectGlobalCase,
  generateSliceTableCase,
  generateSplitStringCase,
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
  nativeSourceCanonicalExactRate: 1,
  aliasTableCanonicalExactRate: 1,
  factoryTableCanonicalExactRate: 1,
  nestedTableCanonicalExactRate: 1,
  sliceTableCanonicalExactRate: 1,
  arrayMethodTableCanonicalExactRate: 1,
  jsonLiteralCanonicalExactRate: 1,
  numericBuiltinCanonicalExactRate: 1,
  objectGlobalCanonicalExactRate: 1,
  splitStringCanonicalExactRate: 1,
  arrayProjectionCanonicalExactRate: 1,
  sequenceSplitCanonicalExactRate: 1,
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
  const includeNativeSource = options.includeNativeSource ?? false;
  const includeAliasTable = options.includeAliasTable ?? false;
  const includeFactoryTable = options.includeFactoryTable ?? false;
  const includeNestedTable = options.includeNestedTable ?? false;
  const includeSliceTable = options.includeSliceTable ?? false;
  const includeArrayMethodTable = options.includeArrayMethodTable ?? false;
  const includeJsonLiteral = options.includeJsonLiteral ?? false;
  const includeNumericBuiltin = options.includeNumericBuiltin ?? false;
  const includeObjectGlobal = options.includeObjectGlobal ?? false;
  const includeSplitString = options.includeSplitString ?? false;
  const includeArrayProjection = options.includeArrayProjection ?? false;
  const includeSequenceSplit = options.includeSequenceSplit ?? false;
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

  if (includeNativeSource) {
    const nativeSourceCount = Math.max(1, Math.floor(count / 5));

    for (let index = 0; index < nativeSourceCount; index++) {
      cases.push(
        await evaluateNativeSourceCase(
          generateNativeSourceCase({ seed, index })
        )
      );
    }
  }

  if (includeAliasTable) {
    const aliasTableCount = Math.max(1, Math.floor(count / 5));

    for (let index = 0; index < aliasTableCount; index++) {
      cases.push(
        await evaluateAliasTableCase(generateAliasTableCase({ seed, index }))
      );
    }
  }

  if (includeFactoryTable) {
    const factoryTableCount = Math.max(1, Math.floor(count / 5));

    for (let index = 0; index < factoryTableCount; index++) {
      cases.push(
        await evaluateFactoryTableCase(
          generateFactoryTableCase({ seed, index })
        )
      );
    }
  }

  if (includeNestedTable) {
    const nestedTableCount = Math.max(1, Math.floor(count / 5));

    for (let index = 0; index < nestedTableCount; index++) {
      cases.push(
        await evaluateNestedTableCase(generateNestedTableCase({ seed, index }))
      );
    }
  }

  if (includeSliceTable) {
    const sliceTableCount = Math.max(1, Math.floor(count / 5));

    for (let index = 0; index < sliceTableCount; index++) {
      cases.push(
        await evaluateSliceTableCase(generateSliceTableCase({ seed, index }))
      );
    }
  }

  if (includeArrayMethodTable) {
    const arrayMethodCount = Math.max(1, Math.floor(count / 5));

    for (let index = 0; index < arrayMethodCount; index++) {
      cases.push(
        await evaluateArrayMethodTableCase(
          generateArrayMethodCase({ seed, index })
        )
      );
    }
  }

  if (includeJsonLiteral) {
    const jsonLiteralCount = Math.max(1, Math.floor(count / 5));

    for (let index = 0; index < jsonLiteralCount; index++) {
      cases.push(
        await evaluateJsonLiteralCase(generateJsonLiteralCase({ seed, index }))
      );
    }
  }

  if (includeNumericBuiltin) {
    const numericBuiltinCount = Math.max(1, Math.floor(count / 5));

    for (let index = 0; index < numericBuiltinCount; index++) {
      cases.push(
        await evaluateNumericBuiltinCase(
          generateNumericBuiltinCase({ seed, index })
        )
      );
    }
  }

  if (includeObjectGlobal) {
    const objectGlobalCount = Math.max(1, Math.floor(count / 5));

    for (let index = 0; index < objectGlobalCount; index++) {
      cases.push(
        await evaluateObjectGlobalCase(
          generateObjectGlobalCase({ seed, index })
        )
      );
    }
  }

  if (includeSplitString) {
    const splitStringCount = Math.max(1, Math.floor(count / 5));

    for (let index = 0; index < splitStringCount; index++) {
      cases.push(
        await evaluateSplitStringCase(generateSplitStringCase({ seed, index }))
      );
    }
  }

  if (includeArrayProjection) {
    const arrayProjectionCount = Math.max(1, Math.floor(count / 5));

    for (let index = 0; index < arrayProjectionCount; index++) {
      cases.push(
        await evaluateArrayProjectionCase(
          generateArrayProjectionCase({ seed, index })
        )
      );
    }
  }

  if (includeSequenceSplit) {
    const sequenceSplitCount = Math.max(1, Math.floor(count / 5));

    for (let index = 0; index < sequenceSplitCount; index++) {
      cases.push(
        await evaluateSequenceSplitCase(
          generateSequenceSplitCase({ seed, index })
        )
      );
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
        includeNativeSource,
        includeAliasTable,
        includeFactoryTable,
        includeNestedTable,
        includeSliceTable,
        includeArrayMethodTable,
        includeJsonLiteral,
        includeNumericBuiltin,
        includeObjectGlobal,
        includeSplitString,
        includeArrayProjection,
        includeSequenceSplit,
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

/**
 * 原生函数源码字符 case 的程序级规范形。
 *
 * 该类别必须执行沙箱才能折叠 `([].fill + [])[i]`，因此规范形由
 * `cleanBundle({ sandbox: true, replays: 2 })` 给出：两侧都必须
 * `verified`，且最终输出逐字节相同。它与 CFF 的 `restoreProgram` 规范形
 * 是**不同证据类别**，单独阈值计量，不并入 `canonicalExactRate`。
 *
 * @param {{ id: string, original: string, obfuscated: string, provenance: object }} testCase
 */
async function evaluateNativeSourceCase(testCase) {
  const oracle = await compareOracles(testCase.original, testCase.obfuscated, {
    kind: "program",
  });
  const fidelity = measureReconstruction(
    testCase.original,
    testCase.obfuscated,
    { kind: "program" }
  );
  const options = { sandbox: true, replays: 2 };
  const canonicalForm = await cleanBundle(testCase.original, options);
  const reconstructedForm = await cleanBundle(testCase.obfuscated, options);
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
    kind: "native-source",
    variant: "native-source-char",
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
    programCanonicalForm: "closed-runtime-sandbox",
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

/**
 * 常量别名查表 case 的程序级规范形。
 *
 * 默认 `restoreProgram`（strict rebuild + 闭环境等价）即可：original 读
 * `T.<key>`，obfuscated 读 `U.<key>`（`const U = T`）。两侧都必须
 * `verified` 且最终输出逐字节相同。它是独立于 CFF / native-source 的
 * 程序级类别，单独阈值计量。
 *
 * @param {{ id: string, original: string, obfuscated: string, provenance: object }} testCase
 */
async function evaluateAliasTableCase(testCase) {
  return evaluateRestoreProgramCase(testCase, "alias-table", "alias-chain");
}

async function evaluateFactoryTableCase(testCase) {
  return evaluateRestoreProgramCase(
    testCase,
    "factory-table",
    "factory-return"
  );
}

async function evaluateNestedTableCase(testCase) {
  return evaluateRestoreProgramCase(testCase, "nested-table", "nested-chain");
}

async function evaluateSliceTableCase(testCase) {
  return evaluateRestoreProgramCase(
    testCase,
    "slice-table",
    "slice-projection"
  );
}

async function evaluateArrayMethodTableCase(testCase) {
  return evaluateRestoreProgramCase(
    testCase,
    "array-method-table",
    "array-method-projection"
  );
}

async function evaluateJsonLiteralCase(testCase) {
  return evaluateRestoreProgramCase(testCase, "json-literal", "json-stringify");
}

async function evaluateNumericBuiltinCase(testCase) {
  return evaluateRestoreProgramCase(
    testCase,
    "numeric-builtin",
    "numeric-builtin-call"
  );
}

async function evaluateObjectGlobalCase(testCase) {
  return evaluateRestoreProgramCase(
    testCase,
    "object-global",
    "object-global-projection"
  );
}

async function evaluateSplitStringCase(testCase) {
  return evaluateRestoreProgramCase(
    testCase,
    "split-string",
    "split-projection"
  );
}

async function evaluateArrayProjectionCase(testCase) {
  return evaluateRestoreProgramCase(
    testCase,
    "array-projection",
    "array-projection"
  );
}

async function evaluateSequenceSplitCase(testCase) {
  return evaluateRestoreProgramCase(
    testCase,
    "sequence-split",
    "sequence-split"
  );
}

async function evaluateRestoreProgramCase(testCase, kind, variant) {
  const oracle = await compareOracles(testCase.original, testCase.obfuscated, {
    kind: "program",
  });
  const fidelity = measureReconstruction(
    testCase.original,
    testCase.obfuscated,
    { kind: "program" }
  );
  const canonicalForm = await restoreProgram(testCase.original, { replays: 2 });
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
    kind,
    variant,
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
  const cffCases = cases.filter((entry) => entry.kind === "cff");
  const nativeSourceCases = cases.filter(
    (entry) => entry.kind === "native-source"
  );
  const aliasTableCases = cases.filter((entry) => entry.kind === "alias-table");
  const factoryTableCases = cases.filter(
    (entry) => entry.kind === "factory-table"
  );
  const nestedTableCases = cases.filter(
    (entry) => entry.kind === "nested-table"
  );
  const sliceTableCases = cases.filter((entry) => entry.kind === "slice-table");
  const arrayMethodTableCases = cases.filter(
    (entry) => entry.kind === "array-method-table"
  );
  const jsonLiteralCases = cases.filter(
    (entry) => entry.kind === "json-literal"
  );
  const numericBuiltinCases = cases.filter(
    (entry) => entry.kind === "numeric-builtin"
  );
  const objectGlobalCases = cases.filter(
    (entry) => entry.kind === "object-global"
  );
  const splitStringCases = cases.filter(
    (entry) => entry.kind === "split-string"
  );
  const arrayProjectionCases = cases.filter(
    (entry) => entry.kind === "array-projection"
  );
  const sequenceSplitCases = cases.filter(
    (entry) => entry.kind === "sequence-split"
  );
  const canonicalExact = expressionCases.filter(
    (entry) => entry.canonicalExact
  ).length;
  const programCanonicalExact = cffCases.filter(
    (entry) => entry.programCanonicalExact
  ).length;
  const nativeSourceCanonicalExact = nativeSourceCases.filter(
    (entry) => entry.programCanonicalExact
  ).length;
  const aliasTableCanonicalExact = aliasTableCases.filter(
    (entry) => entry.programCanonicalExact
  ).length;
  const factoryTableCanonicalExact = factoryTableCases.filter(
    (entry) => entry.programCanonicalExact
  ).length;
  const nestedTableCanonicalExact = nestedTableCases.filter(
    (entry) => entry.programCanonicalExact
  ).length;
  const sliceTableCanonicalExact = sliceTableCases.filter(
    (entry) => entry.programCanonicalExact
  ).length;
  const arrayMethodTableCanonicalExact = arrayMethodTableCases.filter(
    (entry) => entry.programCanonicalExact
  ).length;
  const jsonLiteralCanonicalExact = jsonLiteralCases.filter(
    (entry) => entry.programCanonicalExact
  ).length;
  const numericBuiltinCanonicalExact = numericBuiltinCases.filter(
    (entry) => entry.programCanonicalExact
  ).length;
  const objectGlobalCanonicalExact = objectGlobalCases.filter(
    (entry) => entry.programCanonicalExact
  ).length;
  const splitStringCanonicalExact = splitStringCases.filter(
    (entry) => entry.programCanonicalExact
  ).length;
  const arrayProjectionCanonicalExact = arrayProjectionCases.filter(
    (entry) => entry.programCanonicalExact
  ).length;
  const sequenceSplitCanonicalExact = sequenceSplitCases.filter(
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
  const programCanonicalRate = rate(programCanonicalExact, cffCases.length);
  const nativeSourceRate = rate(
    nativeSourceCanonicalExact,
    nativeSourceCases.length
  );
  const aliasTableRate = rate(aliasTableCanonicalExact, aliasTableCases.length);
  const factoryTableRate = rate(
    factoryTableCanonicalExact,
    factoryTableCases.length
  );
  const nestedTableRate = rate(
    nestedTableCanonicalExact,
    nestedTableCases.length
  );
  const sliceTableRate = rate(sliceTableCanonicalExact, sliceTableCases.length);
  const arrayMethodTableRate = rate(
    arrayMethodTableCanonicalExact,
    arrayMethodTableCases.length
  );
  const jsonLiteralRate = rate(
    jsonLiteralCanonicalExact,
    jsonLiteralCases.length
  );
  const numericBuiltinRate = rate(
    numericBuiltinCanonicalExact,
    numericBuiltinCases.length
  );
  const objectGlobalRate = rate(
    objectGlobalCanonicalExact,
    objectGlobalCases.length
  );
  const splitStringRate = rate(
    splitStringCanonicalExact,
    splitStringCases.length
  );
  const arrayProjectionRate = rate(
    arrayProjectionCanonicalExact,
    arrayProjectionCases.length
  );
  const sequenceSplitRate = rate(
    sequenceSplitCanonicalExact,
    sequenceSplitCases.length
  );
  const oracleRate = rate(oraclePass, cases.length);
  const certificateRate = rate(certificateVerified, certificateTotal);

  return {
    cases: cases.length,
    expressionCases: expressionCases.length,
    cffCases: cffCases.length,
    nativeSourceCases: nativeSourceCases.length,
    aliasTableCases: aliasTableCases.length,
    factoryTableCases: factoryTableCases.length,
    nestedTableCases: nestedTableCases.length,
    sliceTableCases: sliceTableCases.length,
    arrayMethodTableCases: arrayMethodTableCases.length,
    jsonLiteralCases: jsonLiteralCases.length,
    numericBuiltinCases: numericBuiltinCases.length,
    objectGlobalCases: objectGlobalCases.length,
    splitStringCases: splitStringCases.length,
    arrayProjectionCases: arrayProjectionCases.length,
    sequenceSplitCases: sequenceSplitCases.length,
    canonicalExact,
    canonicalExactRate: canonicalRate,
    programCanonicalExact,
    programCanonicalExactRate: programCanonicalRate,
    nativeSourceCanonicalExact,
    nativeSourceCanonicalExactRate: nativeSourceRate,
    aliasTableCanonicalExact,
    aliasTableCanonicalExactRate: aliasTableRate,
    factoryTableCanonicalExact,
    factoryTableCanonicalExactRate: factoryTableRate,
    nestedTableCanonicalExact,
    nestedTableCanonicalExactRate: nestedTableRate,
    sliceTableCanonicalExact,
    sliceTableCanonicalExactRate: sliceTableRate,
    arrayMethodTableCanonicalExact,
    arrayMethodTableCanonicalExactRate: arrayMethodTableRate,
    jsonLiteralCanonicalExact,
    jsonLiteralCanonicalExactRate: jsonLiteralRate,
    numericBuiltinCanonicalExact,
    numericBuiltinCanonicalExactRate: numericBuiltinRate,
    objectGlobalCanonicalExact,
    objectGlobalCanonicalExactRate: objectGlobalRate,
    splitStringCanonicalExact,
    splitStringCanonicalExactRate: splitStringRate,
    arrayProjectionCanonicalExact,
    arrayProjectionCanonicalExactRate: arrayProjectionRate,
    sequenceSplitCanonicalExact,
    sequenceSplitCanonicalExactRate: sequenceSplitRate,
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
        cffCases.length
      ),
      nativeSourceCanonicalExact: wilsonInterval(
        nativeSourceCanonicalExact,
        nativeSourceCases.length
      ),
      aliasTableCanonicalExact: wilsonInterval(
        aliasTableCanonicalExact,
        aliasTableCases.length
      ),
      factoryTableCanonicalExact: wilsonInterval(
        factoryTableCanonicalExact,
        factoryTableCases.length
      ),
      nestedTableCanonicalExact: wilsonInterval(
        nestedTableCanonicalExact,
        nestedTableCases.length
      ),
      sliceTableCanonicalExact: wilsonInterval(
        sliceTableCanonicalExact,
        sliceTableCases.length
      ),
      arrayMethodTableCanonicalExact: wilsonInterval(
        arrayMethodTableCanonicalExact,
        arrayMethodTableCases.length
      ),
      jsonLiteralCanonicalExact: wilsonInterval(
        jsonLiteralCanonicalExact,
        jsonLiteralCases.length
      ),
      numericBuiltinCanonicalExact: wilsonInterval(
        numericBuiltinCanonicalExact,
        numericBuiltinCases.length
      ),
      objectGlobalCanonicalExact: wilsonInterval(
        objectGlobalCanonicalExact,
        objectGlobalCases.length
      ),
      splitStringCanonicalExact: wilsonInterval(
        splitStringCanonicalExact,
        splitStringCases.length
      ),
      arrayProjectionCanonicalExact: wilsonInterval(
        arrayProjectionCanonicalExact,
        arrayProjectionCases.length
      ),
      sequenceSplitCanonicalExact: wilsonInterval(
        sequenceSplitCanonicalExact,
        sequenceSplitCases.length
      ),
      oraclePass: wilsonInterval(oraclePass, cases.length),
    },
    thresholds,
    status:
      canonicalRate >= thresholds.canonicalExactRate &&
      oracleRate >= thresholds.oraclePassRate &&
      certificateRate >= thresholds.certificatePassRate &&
      (cffCases.length === 0 ||
        programCanonicalRate >= thresholds.programCanonicalExactRate) &&
      (nativeSourceCases.length === 0 ||
        nativeSourceRate >= thresholds.nativeSourceCanonicalExactRate) &&
      (aliasTableCases.length === 0 ||
        aliasTableRate >= thresholds.aliasTableCanonicalExactRate) &&
      (factoryTableCases.length === 0 ||
        factoryTableRate >= thresholds.factoryTableCanonicalExactRate) &&
      (nestedTableCases.length === 0 ||
        nestedTableRate >= thresholds.nestedTableCanonicalExactRate) &&
      (sliceTableCases.length === 0 ||
        sliceTableRate >= thresholds.sliceTableCanonicalExactRate) &&
      (arrayMethodTableCases.length === 0 ||
        arrayMethodTableRate >=
          thresholds.arrayMethodTableCanonicalExactRate) &&
      (jsonLiteralCases.length === 0 ||
        jsonLiteralRate >= thresholds.jsonLiteralCanonicalExactRate) &&
      (numericBuiltinCases.length === 0 ||
        numericBuiltinRate >= thresholds.numericBuiltinCanonicalExactRate) &&
      (objectGlobalCases.length === 0 ||
        objectGlobalRate >= thresholds.objectGlobalCanonicalExactRate) &&
      (splitStringCases.length === 0 ||
        splitStringRate >= thresholds.splitStringCanonicalExactRate) &&
      (arrayProjectionCases.length === 0 ||
        arrayProjectionRate >= thresholds.arrayProjectionCanonicalExactRate) &&
      (sequenceSplitCases.length === 0 ||
        sequenceSplitRate >= thresholds.sequenceSplitCanonicalExactRate)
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
