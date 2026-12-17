import fs from "node:fs";
import path from "node:path";

import { CHECK_LANES } from "../checks/index.js";
import { compareText, stableStringify } from "../harness/stable.js";
import { RESIDUE_KEYS, RISK_KEYS } from "../harness/static-analysis.js";
import { emptyLaneRun, laneHasFailures, runLaneSet } from "../lanes.js";
import {
  analyzeSource,
  finding as makeFinding,
  roundNumber,
} from "./helpers.js";
import type {
  AnalyzerResult,
  FindingRecord,
  JsonValue,
  Severity,
  StageContext,
  TestCase,
  TransformOutcome,
} from "./helpers.js";

/** 追加一条阶段 finding 的闭包签名。 */
type AddFinding = (
  code: string,
  severity: Severity,
  message: string,
  evidence?: JsonValue
) => void;

/** detect 产物中的逐 case 记录。 */
interface DetectCase {
  id: string;
  status: string;
  inputHash: string;
  outputHash: string | null;
  bytes: {
    input: number;
    output: number | null;
    inputCompact: number | null;
    outputCompact: number | null;
  };
  durationMs: number;
  findings: string[];
}

/** 基线中的逐 case 记录。 */
interface BaselineEntry {
  inputHash?: string;
  outputHash: string | null;
  inputCompactBytes?: number | null;
  outputCompactBytes?: number | null;
}

/** 检测基线的文档形状。 */
interface BaselineDocument {
  schemaVersion?: number;
  generatedAt?: string;
  configHash?: string;
  corpusHash?: string;
  cases?: { [id: string]: BaselineEntry | undefined };
}

/** checkBaseline 的输入。 */
interface BaselineCheckInput {
  baseline: BaselineDocument;
  testCase: TestCase;
  input: AnalyzerResult;
  outcome: TransformOutcome;
  failOnDrift: boolean;
}

/**
 * 检测（Detection）
 *
 * 只做静态、结构性的缺陷探测，不重复 verify 的运行时差分：
 * - 输出无法解析；
 * - directive prologue 漂移；
 * - 新引入 eval / with / Function 或新的全局污染；
 * - 压缩后体积异常增长；
 * - 去混淆残留特征未减少；
 * - 相对基线的输出漂移。
 *
 * error 必然失败；warn 在 strict 模式下失败。
 */
export async function runDetect(ctx: StageContext) {
  const config = ctx.config.detect;
  const failOnWarnings = Boolean(ctx.config.strict && config.failOnWarnings);
  const pathError = config.baseline.enabled
    ? resolveBaselinePathError(ctx.cwd, config.baseline.path)
    : null;
  let baselinePath: string | null = null;

  if (config.baseline.enabled && !pathError) {
    baselinePath = path.resolve(ctx.cwd, config.baseline.path);
  }

  const baselineState = config.baseline.enabled
    ? baselinePath
      ? readBaseline(baselinePath)
      : { status: "invalid", value: null }
    : { status: "disabled", value: null };

  const baseline = baselineState.value;
  const baselineConfigCompatible = baseline?.configHash === ctx.configHash;
  const baselineCorpusCompatible = baseline?.corpusHash === ctx.corpusHash;
  const baselineCompatible =
    baselineConfigCompatible && baselineCorpusCompatible;
  const baselineFound = baseline != null;

  const findings: FindingRecord[] = [];
  const cases: DetectCase[] = [];

  if (config.baseline.enabled) {
    if (pathError) {
      findings.push(
        makeFinding({
          caseId: "*",
          code: "baseline-path-invalid",
          severity: "error",
          message: pathError,
        })
      );
    } else if (baselineState.status === "missing") {
      findings.push(
        makeFinding({
          caseId: "*",
          code: "baseline-missing",
          // --update-baseline 的目的就是创建缺失的基线；此时不能把自己
          // 要写的文件当成错误，否则首次生成永远不会落盘。
          severity: ctx.updateBaseline ? "info" : "error",
          message: `No baseline file at ${config.baseline.path}; drift detection is inactive`,
        })
      );
    } else if (baselineState.status === "invalid") {
      findings.push(
        makeFinding({
          caseId: "*",
          code: "baseline-invalid",
          severity: "error",
          message: `Baseline at ${config.baseline.path} is not a valid baseline document`,
        })
      );
    } else if (!baselineConfigCompatible) {
      findings.push(
        makeFinding({
          caseId: "*",
          code: "baseline-stale-config",
          severity: config.baseline.failOnDrift ? "warn" : "info",
          message: "Baseline was generated with a different config",
        })
      );
    }

    if (baseline && !baselineCorpusCompatible) {
      findings.push(
        makeFinding({
          caseId: "*",
          code: "baseline-corpus-drift",
          severity: config.baseline.failOnDrift ? "warn" : "info",
          message: "Baseline was generated with a different corpus",
          evidence: {
            baselineCorpusHash: baseline.corpusHash ?? null,
            currentCorpusHash: ctx.corpusHash,
          },
        })
      );
    }

    if (baseline) {
      findings.push(
        ...deletedBaselineFindings(ctx, baseline, config.baseline.failOnDrift)
      );
    }
  }

  for (const testCase of ctx.cases) {
    const outcome = await ctx.transforms.get(testCase);
    const input = analyzeSource(ctx, testCase.code, testCase.options);

    const output = outcome.ok
      ? analyzeSource(ctx, outcome.output, testCase.options)
      : null;

    const caseFindings: FindingRecord[] = [];

    const add = (
      code: string,
      severity: Severity,
      message: string,
      evidence?: JsonValue
    ) => {
      caseFindings.push(
        makeFinding({ caseId: testCase.id, code, severity, message, evidence })
      );
    };

    if (!outcome.ok) {
      add(
        "transform-error",
        "error",
        `Transform failed: ${outcome.error.message}`,
        outcome.error
      );
    }

    if (!input.parse.ok) {
      add(
        "input-unparseable",
        "info",
        "Input cannot be parsed for static analysis",
        input.parse.error
      );
    }

    if (outcome.ok && output && !output.parse.ok) {
      add(
        "parse-error",
        "error",
        "Transform output does not parse",
        output.parse.error
      );
    }

    if (outcome.ok && output?.parse.ok) {
      if (input.parse.ok) {
        checkDirectives(add, input, output);
        checkRisks(add, input, output);
        checkTaint(add, input, output);
        checkResidue(add, input, output);
      }

      checkGrowth(add, input, output, config.maxGrowthPercent);
    }

    if (config.baseline.enabled && baseline && baselineConfigCompatible) {
      checkBaseline(add, {
        baseline,
        testCase,
        input,
        outcome,
        failOnDrift: config.baseline.failOnDrift,
      });
    }

    findings.push(...caseFindings);
    cases.push({
      id: testCase.id,
      status: caseStatus(caseFindings),
      inputHash: input.hash,
      outputHash: outcome.ok ? outcome.outputHash : null,
      bytes: {
        input: input.bytes,
        output: output?.bytes ?? null,
        inputCompact: input.compactBytes,
        outputCompact: output?.compactBytes ?? null,
      },
      durationMs: outcome.durationMs,
      findings: caseFindings.map((entry) => entry.code),
    });
  }

  const severity = countSeverity(findings);

  const driftCount = findings.filter((entry) =>
    DRIFT_FINDING_CODES.has(entry.code)
  ).length;

  const checkRun =
    ctx.config.check?.enabled === false
      ? emptyLaneRun()
      : await runLaneSet(CHECK_LANES, ctx, { enabled: ctx.config.check.lanes });

  const failOnDrift =
    config.baseline.enabled &&
    config.baseline.failOnDrift &&
    findings.some((entry) => DRIFT_FINDING_CODES.has(entry.code));

  const status =
    severity.error > 0 ||
    (failOnWarnings && severity.warn > 0) ||
    failOnDrift ||
    laneHasFailures(checkRun.summary)
      ? "fail"
      : "pass";

  let baselineUpdated = false;

  if (
    ctx.updateBaseline &&
    config.baseline.enabled &&
    status === "pass" &&
    baselinePath
  ) {
    const document = buildBaselineDocument({
      baseline,
      cases,
      configHash: ctx.configHash,
      corpusHash: ctx.corpusHash,
      now: ctx.now,
    });

    baselineUpdated = writeBaseline(baselinePath, document);
  }

  return {
    status,
    findings,
    cases,
    checks: checkRun.lanes,
    summary: {
      total: cases.length,
      passed: cases.filter((testCase) => testCase.status === "pass").length,
      warned: cases.filter((testCase) => testCase.status === "warn").length,
      failed: cases.filter((testCase) => testCase.status === "fail").length,
      findings: severity,
      checks: {
        ...checkRun.summary,
        enabled: ctx.config.check?.enabled !== false,
        missingLanes: checkRun.missing,
      },
      strictWarnings: failOnWarnings,
      baseline: {
        enabled: config.baseline.enabled,
        path: config.baseline.path,
        found: baselineFound,
        compatible: baselineCompatible,
        configCompatible: baselineConfigCompatible,
        corpusCompatible: baselineCorpusCompatible,
        drift: driftCount,
        updated: baselineUpdated,
      },
    },
  };
}

function checkDirectives(
  add: AddFinding,
  input: AnalyzerResult,
  output: AnalyzerResult
) {
  const before = stableStringify(input.directives);
  const after = stableStringify(output.directives);

  if (before !== after) {
    add("directive-drift", "error", "Directive prologue structure changed", {
      before: directiveValue(input.directives),
      after: directiveValue(output.directives),
    });
  }
}

/** 把可空 directive 记录转换成可写入证据的普通对象。 */
function directiveValue(
  directives: readonly { kind: string; values: string[] }[] | null
) {
  return directives === null
    ? null
    : directives.map((entry) => ({ kind: entry.kind, values: entry.values }));
}

function checkRisks(
  add: AddFinding,
  input: AnalyzerResult,
  output: AnalyzerResult
) {
  const inputRisks = requireParsed(input.risks);
  const outputRisks = requireParsed(output.risks);

  for (const key of RISK_KEYS) {
    const before = inputRisks[key];
    const after = outputRisks[key];

    if (after > before) {
      add(
        "risky-construct-drift",
        "error",
        `Output introduces ${key} (${before} -> ${after})`,
        {
          construct: key,
          before,
          after,
        }
      );
    }
  }
}

function checkTaint(
  add: AddFinding,
  input: AnalyzerResult,
  output: AnalyzerResult
) {
  const inputTaint = requireParsed(input.taint);
  const outputTaint = requireParsed(output.taint);

  const newlyTainted = outputTaint.tainted.filter(
    (name) => !inputTaint.tainted.includes(name)
  );

  if (newlyTainted.length > 0) {
    add(
      "global-taint-drift",
      "error",
      "Output introduces new global write / taint targets",
      {
        names: newlyTainted,
      }
    );
  }

  const newlyPrototypeTainted = outputTaint.prototypeTainted.filter(
    (name) => !inputTaint.prototypeTainted.includes(name)
  );

  if (newlyPrototypeTainted.length > 0) {
    add(
      "prototype-taint-drift",
      "error",
      "Output introduces prototype mutation",
      {
        names: newlyPrototypeTainted,
      }
    );
  }

  if (outputTaint.hasDirectEval && !inputTaint.hasDirectEval) {
    add("direct-eval-drift", "error", "Output introduces a direct eval");
  }
}

function checkGrowth(
  add: AddFinding,
  input: AnalyzerResult,
  output: AnalyzerResult,
  maxGrowthPercent: number
) {
  if (input.compactBytes == null || output.compactBytes == null) {
    return;
  }

  if (input.compactBytes === 0) {
    return;
  }

  const growthPercent =
    ((output.compactBytes - input.compactBytes) / input.compactBytes) * 100;

  if (growthPercent > maxGrowthPercent) {
    add(
      "output-growth",
      "warn",
      `Compact output grew by ${roundNumber(growthPercent)}%`,
      {
        inputCompactBytes: input.compactBytes,
        outputCompactBytes: output.compactBytes,
        growthPercent: roundNumber(growthPercent),
        limitPercent: maxGrowthPercent,
      }
    );
  }
}

function checkResidue(
  add: AddFinding,
  input: AnalyzerResult,
  output: AnalyzerResult
) {
  const inputFeatures = requireParsed(input.features);
  const outputFeatures = requireParsed(output.features);

  for (const key of RESIDUE_KEYS) {
    const before = inputFeatures[key];
    const after = outputFeatures[key];

    if (after > before) {
      add(
        "feature-increase",
        "warn",
        `Output increases ${key} (${before} -> ${after})`,
        {
          feature: key,
          before,
          after,
        }
      );
      continue;
    }

    if (before > 0 && after === before) {
      add("residue", "info", `No reduction for ${key} (${before} remaining)`, {
        feature: key,
        before,
        after,
      });
    }
  }
}

function checkBaseline(
  add: AddFinding,
  { baseline, testCase, input, outcome, failOnDrift }: BaselineCheckInput
) {
  const entry = baselineCaseEntry(baseline, testCase.id);

  if (!entry) {
    add("baseline-new-case", "info", "Case is not present in the baseline");

    return;
  }

  if (entry.inputHash !== input.hash) {
    add(
      "baseline-input-drift",
      failOnDrift ? "warn" : "info",
      "Corpus input changed since the baseline"
    );

    return;
  }

  if (outcome.ok && entry.outputHash !== outcome.outputHash) {
    add(
      "output-drift",
      failOnDrift ? "warn" : "info",
      "Same input now produces a different output",
      {
        baselineOutputHash: entry.outputHash,
        currentOutputHash: outcome.outputHash,
      }
    );
  }
}

/** 只读取基线文档的自有 case 字段，避免 `__proto__` 等原型链名字命中。 */
function baselineCaseEntry(baseline: BaselineDocument, id: string) {
  const cases = baseline.cases;

  return cases && Object.hasOwn(cases, id) ? cases[id] : undefined;
}

/** 断言解析派生字段存在；解析失败时保持原有的访问错误。 */
// oxlint-disable-next-line landmines/no-explicit-return-types -- generic narrowing requires an explicit signature
function requireParsed<T>(value: T | null): T {
  // SAFETY: callers only reach this on the analysis path that follows a
  // successful parse; the cast is erased so null still surfaces the same
  // runtime error the pre-existing code produced.
  return value as T;
}

function caseStatus(findings: readonly FindingRecord[]) {
  if (findings.some((entry) => entry.severity === "error")) {
    return "fail";
  }

  if (findings.some((entry) => entry.severity === "warn")) {
    return "warn";
  }

  return "pass";
}

function countSeverity(findings: readonly FindingRecord[]) {
  const counts = { error: 0, warn: 0, info: 0 };

  for (const entry of findings) {
    if (entry.severity === "error") {
      counts.error++;
    } else if (entry.severity === "info") {
      counts.info++;
    } else {
      counts.warn++;
    }
  }

  return counts;
}

const DRIFT_FINDING_CODES = new Set([
  "output-drift",
  "baseline-input-drift",
  "baseline-corpus-drift",
  "baseline-stale-config",
  "baseline-deleted-case",
]);

function resolveBaselinePathError(cwd: string, configured: string) {
  if (!configured || configured.includes("\0")) {
    return "Baseline path is empty or invalid";
  }

  if (path.isAbsolute(configured)) {
    return null;
  }

  const root = path.resolve(cwd);
  const target = path.resolve(root, configured);

  if (target === root || !target.startsWith(`${root}${path.sep}`)) {
    return `Baseline path escapes cwd: ${configured}`;
  }

  return null;
}

function deletedBaselineFindings(
  ctx: StageContext,
  baseline: BaselineDocument,
  failOnDrift: boolean
) {
  const currentIds = new Set(ctx.cases.map((testCase) => testCase.id));
  const deleted = Object.keys(baseline.cases ?? {})
    .filter((id) => !currentIds.has(id))
    .sort(compareText);

  return deleted.map((id) =>
    makeFinding({
      caseId: id,
      code: "baseline-deleted-case",
      severity: failOnDrift ? "warn" : "info",
      message: "Baseline case is missing from the current corpus",
    })
  );
}

interface BuildBaselineOptions {
  baseline: BaselineDocument | null;
  cases: readonly DetectCase[];
  configHash: string;
  corpusHash: string;
  now: () => Date;
}

function buildBaselineDocument({
  baseline,
  cases,
  configHash,
  corpusHash,
  now,
}: BuildBaselineOptions) {
  const sortedCases = [...cases].sort((left, right) =>
    compareText(left.id, right.id)
  );
  const caseMap = Object.fromEntries(
    sortedCases.map((testCase) => [
      testCase.id,
      {
        inputHash: testCase.inputHash,
        outputHash: testCase.outputHash,
        inputCompactBytes: testCase.bytes.inputCompact,
        outputCompactBytes: testCase.bytes.outputCompact,
      },
    ])
  );
  const semantic = {
    schemaVersion: 1,
    configHash,
    corpusHash,
    cases: caseMap,
  };
  const unchanged =
    baseline != null &&
    stableStringify({
      schemaVersion: baseline.schemaVersion,
      configHash: baseline.configHash,
      corpusHash: baseline.corpusHash,
      cases: baseline.cases,
    }) === stableStringify(semantic);
  const generatedAt =
    unchanged && typeof baseline?.generatedAt === "string"
      ? baseline.generatedAt
      : now().toISOString();

  return { generatedAt, ...semantic };
}

function readBaseline(file: string) {
  if (!fs.existsSync(file)) {
    return { status: "missing", value: null };
  }

  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));

    if (!isValidBaselineDocument(parsed)) {
      return { status: "invalid", value: null };
    }

    // SAFETY: isValidBaselineDocument() checked every field consumed by the
    // baseline comparisons, including each case entry.
    return { status: "ok", value: parsed as BaselineDocument };
  } catch {
    return { status: "invalid", value: null };
  }
}

function isValidBaselineDocument(value: unknown): value is BaselineDocument {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  if (
    Reflect.get(value, "schemaVersion") !== 1 ||
    typeof Reflect.get(value, "configHash") !== "string" ||
    typeof Reflect.get(value, "corpusHash") !== "string"
  ) {
    return false;
  }

  const cases: unknown = Reflect.get(value, "cases");

  if (!cases || typeof cases !== "object" || Array.isArray(cases)) {
    return false;
  }

  return Object.values(cases).every(isValidBaselineEntry);
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- baseline JSON entries are validated before use
function isValidBaselineEntry(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  const inputHash: unknown = Reflect.get(value, "inputHash");
  const outputHash: unknown = Reflect.get(value, "outputHash");
  const inputCompact: unknown = Reflect.get(value, "inputCompactBytes");
  const outputCompact: unknown = Reflect.get(value, "outputCompactBytes");

  return (
    typeof inputHash === "string" &&
    (typeof outputHash === "string" || outputHash === null) &&
    (inputCompact == null ||
      (typeof inputCompact === "number" && Number.isFinite(inputCompact))) &&
    (outputCompact == null ||
      (typeof outputCompact === "number" && Number.isFinite(outputCompact)))
  );
}

function writeBaseline(file: string, baseline: BaselineDocument) {
  const serialized = `${JSON.stringify(baseline, null, 2)}\n`;

  if (fs.existsSync(file) && fs.readFileSync(file, "utf-8") === serialized) {
    return false;
  }

  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}`;

  try {
    fs.writeFileSync(temporary, serialized, "utf-8");
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) {
      fs.rmSync(temporary, { force: true });
    }
  }

  return true;
}
