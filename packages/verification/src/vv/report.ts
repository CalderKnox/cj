import type { JsonSerializable } from "@cj/engine/hash.js";

import type {
  ArtifactCheck,
  ArtifactMap,
  ArtifactSummary,
  EvidenceChainStep,
  EvidenceManifest,
  StageArtifact,
} from "./evidence.js";
import { STAGE_META, STAGE_ORDER } from "./stage-order.js";
import type { StageName } from "./stage-order.js";

/**
 * 生成人类可读的 Markdown 报告。
 *
 * JSON 产物是权威证据；Markdown 只是它的展示层，并显式提示读者以
 * payload / chain hash 校验为准。
 */
export function renderMarkdown({
  manifest,
  artifacts,
  outDir,
}: {
  manifest: EvidenceManifest | null;
  artifacts: ArtifactMap;
  outDir?: string | null;
}) {
  const acceptance = artifacts.accept;
  const lines: string[] = [];
  const environment = manifest?.environment;

  lines.push(
    "# cj Verification & Validation Report",
    "",
    `- Run: \`${manifest?.runId ?? "unknown"}\``,
    `- Command: \`${manifest?.command ?? "unknown"}\``,
    `- Started: ${manifest?.startedAt ?? "unknown"}`
  );
  lines.push(
    `- Verdict: **${acceptance?.verdict ?? "INCOMPLETE"}**`,
    `- Config hash: \`${short(manifest?.configHash)}\``,
    `- Corpus hash: \`${short(manifest?.corpusHash)}\``,
    `- Environment: Node ${environment?.node ?? "?"} · ${environment?.platform ?? "?"}/${environment?.arch ?? "?"}`
  );

  const git = environment?.git;

  if (git?.available) {
    lines.push(
      `- Git: \`${git.commit ? git.commit.slice(0, 12) : "(no commits)"}\`${git.dirty ? " (dirty)" : ""}`
    );
  }

  lines.push(
    "",
    "## Stage summary",
    "",
    "| Stage | Status | Duration | Key metrics |",
    "| --- | --- | ---: | --- |"
  );
  for (const stage of STAGE_ORDER) {
    const artifact = artifacts[stage];

    if (!artifact) {
      lines.push(`| ${label(stage)} | MISSING | - | - |`);
      continue;
    }

    lines.push(
      `| ${label(stage)} | ${status(artifact.status)} | ${artifact.durationMs ?? "-"} ms | ${keyMetrics(stage, artifact)} |`
    );
  }

  lines.push("");

  renderDetect(lines, artifacts.detect);
  renderTest(lines, artifacts.test);
  renderVerify(lines, artifacts.verify);
  renderEvaluate(lines, artifacts.evaluate);
  renderConfirm(lines, artifacts.confirm);
  renderAccept(lines, artifacts.accept);
  renderEvidenceChain(lines, artifacts);

  lines.push(
    "## Notes",
    "",
    "- JSON artifacts in this directory are the authoritative evidence.",
    "- Each artifact binds `meta.configHash` and `meta.corpusHash`.",
    "- The chain hash is `sha256(previousChain + ':' + payloadHash)`."
  );
  lines.push(`- Output directory: \`${outDir ?? "."}\``, "");

  return lines.join("\n");
}

/** 生成终端摘要；只展示已存在的阶段，避免刷屏。 */
export function renderConsoleSummary({
  artifacts,
  outDir,
  acceptance,
}: {
  artifacts: ArtifactMap;
  outDir?: string | null;
  acceptance?: StageArtifact | null;
}) {
  const lines: string[] = [];

  for (const stage of STAGE_ORDER) {
    const artifact = artifacts[stage];

    if (!artifact) {
      continue;
    }

    lines.push(
      `${pad(label(stage), 12)} ${pad(status(artifact.status), 4)}  ${pad(`${artifact.durationMs ?? "-"} ms`, 10)} ${keyMetrics(stage, artifact)}`
    );
  }

  if (acceptance) {
    lines.push("", `Verdict: ${acceptance.verdict}`);
    const summary: ArtifactSummary = acceptance.summary ?? {};
    lines.push(
      `Criteria: ${summary.passed ?? 0} passed, ${summary.failed ?? 0} failed, ${summary.waived ?? 0} waived`
    );
  }

  if (outDir) {
    lines.push(`Evidence: ${outDir}`);
  }

  return lines.join("\n");
}

function renderDetect(lines: string[], artifact: StageArtifact | undefined) {
  if (!artifact) {
    return;
  }

  const summary: ArtifactSummary = artifact.summary ?? {};
  const findings = artifact.findings ?? [];

  lines.push(
    "## 检测 Detection",
    "",
    `Findings: ${summary.findings?.error ?? 0} error, ${summary.findings?.warn ?? 0} warn, ${summary.findings?.info ?? 0} info. ` +
      `Baseline drift: ${summary.baseline?.drift ?? 0}.`,
    ""
  );

  if (findings.length === 0) {
    lines.push("No findings.");
  } else {
    lines.push(
      "| Severity | Case | Code | Message |",
      "| --- | --- | --- | --- |"
    );

    for (const finding of findings.slice(0, 100)) {
      lines.push(
        `| ${finding.severity} | ${cell(finding.caseId)} | ${cell(finding.code)} | ${cell(finding.message)} |`
      );
    }

    if (findings.length > 100) {
      lines.push(`| … | | | ${findings.length - 100} more |`);
    }
  }

  renderLanes(lines, "Check lanes", artifact.checks);
  lines.push("");
}

function renderTest(lines: string[], artifact: StageArtifact | undefined) {
  if (!artifact) {
    return;
  }

  const summary: ArtifactSummary = artifact.summary ?? {};

  lines.push(
    "## 测试 Testing",
    "",
    `Tests: ${summary.passed ?? 0}/${summary.total ?? 0} passed, ${summary.failed ?? 0} failed, ` +
      `${summary.pending ?? 0} pending. Duration: ${summary.durationMs ?? "-"} ms.`,
    ""
  );

  const failedTests = artifact.failedTests ?? [];

  if (failedTests.length > 0) {
    lines.push("| File | Test | Failure |", "| --- | --- | --- |");

    for (const failed of failedTests.slice(0, 50)) {
      lines.push(
        `| ${cell(failed.file)} | ${cell(failed.title)} | ${cell(failed.message)} |`
      );
    }

    lines.push("");
  }

  renderLanes(lines, "Test lanes", artifact.lanes);
  lines.push("");
}

function renderVerify(lines: string[], artifact: StageArtifact | undefined) {
  if (!artifact) {
    return;
  }

  const summary: ArtifactSummary = artifact.summary ?? {};

  lines.push(
    "## 验证 Verification",
    "",
    `Cases: ${summary.passed ?? 0}/${summary.total ?? 0} passed, ${summary.failed ?? 0} failed. ` +
      `Differential: ${artifact.semantic?.matched ?? 0}/${artifact.semantic?.executed ?? 0} matched, ${artifact.semantic?.declaredSkips ?? 0} declared skip. ` +
      `Expected-behavior: ${artifact.validation?.passed ?? 0}/${artifact.validation?.checked ?? 0}.`,
    ""
  );

  const failedCases = (artifact.cases ?? []).filter(
    (testCase) => testCase.status === "fail"
  );

  if (failedCases.length > 0) {
    lines.push("| Case | Failed checks | Detail |", "| --- | --- | --- |");

    for (const testCase of failedCases.slice(0, 50)) {
      const failedChecks = (testCase.checks ?? []).filter(
        (entry) => entry.status === "fail"
      );

      lines.push(
        `| ${cell(testCase.id)} | ${cell(failedChecks.map((entry) => entry.name).join(", "))} | ${cell(
          truncateJson(failedChecks[0]?.detail)
        )} |`
      );
    }

    lines.push("");
  }

  renderLanes(lines, "Validation lanes", artifact.validations);
  lines.push("");
}

function renderEvaluate(lines: string[], artifact: StageArtifact | undefined) {
  if (!artifact) {
    return;
  }

  const summary: ArtifactSummary = artifact.summary ?? {};

  lines.push(
    "## 评估 Evaluation",
    "",
    `Score: **${summary.score ?? "n/a"}** · transformed ${summary.transformed ?? 0}/${summary.total ?? 0} · ` +
      `compact size Δ ${summary.bytes?.deltaPercent ?? 0}% · p95 ${summary.timings?.p95Ms ?? 0} ms · ` +
      `residue reduction ${summary.residue?.reductionRate ?? "n/a"}.`,
    "",
    "### Thresholds",
    ""
  );
  lines.push(
    "| Threshold | Actual | Requirement | Status |",
    "| --- | ---: | --- | --- |"
  );

  for (const threshold of artifact.thresholds ?? []) {
    lines.push(
      `| ${threshold.id} | ${threshold.actual ?? "-"} | ${threshold.comparator} ${threshold.limit} | ${status(threshold.status)} |`
    );
  }

  lines.push(
    "",
    "### Residue features",
    "",
    "| Feature | Before | After | Reduction rate |",
    "| --- | ---: | ---: | ---: |"
  );
  for (const [feature, entry] of Object.entries(summary.features ?? {})) {
    lines.push(
      `| ${feature} | ${entry.before} | ${entry.after} | ${entry.reductionRate ?? "-"} |`
    );
  }

  lines.push("");

  const lanes = summary.lanes;

  if (lanes) {
    const categories: readonly ("check" | "test" | "validate")[] = [
      "check",
      "test",
      "validate",
    ];

    lines.push(
      "### Lane coverage",
      "",
      "| Category | Passed | Failed | Skipped | Missing |",
      "| --- | ---: | ---: | ---: | ---: |"
    );

    for (const category of categories) {
      const entry = lanes[category];

      if (!entry) {
        continue;
      }

      lines.push(
        `| ${category} | ${entry.passed ?? 0} | ${entry.failed ?? 0} | ${entry.skipped ?? 0} | ${entry.missing ?? 0} |`
      );
    }

    lines.push("");
  }
}

function renderConfirm(lines: string[], artifact: StageArtifact | undefined) {
  if (!artifact) {
    return;
  }

  const summary: ArtifactSummary = artifact.summary ?? {};

  lines.push(
    "## 确认 Confirmation",
    "",
    `Checks: ${summary.checks?.passed ?? 0}/${summary.checks?.total ?? 0} passed. ` +
      `Requirements: ${summary.requirements?.passed ?? 0}/${summary.requirements?.total ?? 0} passed, ` +
      `${summary.requirements?.failed ?? 0} failed, ${summary.requirements?.notCovered ?? 0} not covered. ` +
      `Replay: ${summary.replay?.matched ?? 0}/${summary.replay?.total ?? 0}.`,
    "",
    "### Requirements traceability",
    ""
  );
  lines.push("| Requirement | Status | Evidence |", "| --- | --- | --- |");

  for (const requirement of artifact.requirements ?? []) {
    lines.push(
      `| ${cell(requirement.id)} — ${cell(requirement.text)} | ${status(requirement.status)} | ${cell(
        JSON.stringify(requirement.evidence ?? {})
      )} |`
    );
  }

  lines.push(
    "",
    "### Confirmation checks",
    "",
    "| Check | Status | Detail |",
    "| --- | --- | --- |"
  );
  for (const check of artifact.checks ?? []) {
    lines.push(
      `| ${cell(check.name)} | ${status(check.status)} | ${cell(truncateJson(check.detail))} |`
    );
  }

  lines.push("");
}

function renderAccept(lines: string[], artifact: StageArtifact | undefined) {
  if (!artifact) {
    lines.push("## 验收 Acceptance", "", "Acceptance was not run.", "");

    return;
  }

  lines.push(
    "## 验收 Acceptance",
    "",
    `Verdict: **${artifact.verdict}**`,
    "",
    "| Criterion | Status | Detail |"
  );
  lines.push("| --- | --- | --- |");

  for (const criterion of artifact.criteria ?? []) {
    const suffix = criterion.waiver
      ? ` (waiver: ${criterion.waiver.reason}${criterion.waiver.expires ? `, expires ${criterion.waiver.expires}` : ""})`
      : "";

    lines.push(
      `| ${cell(criterion.id)} | ${status(criterion.status)}${suffix} | ${cell(truncateJson(criterion.detail))} |`
    );
  }

  lines.push("");
}

function renderEvidenceChain(lines: string[], artifacts: ArtifactMap) {
  const { confirm } = artifacts;

  if (!confirm) {
    return;
  }

  const chain = readEvidenceChain(confirm.chain ?? confirm.evidence);

  if (!chain) {
    return;
  }

  lines.push(
    "## Evidence chain",
    "",
    `Genesis chain: \`${chain.genesis ?? "-"}\``,
    "",
    "| Stage | Payload hash | Chain hash |"
  );
  lines.push("| --- | --- | --- |");

  for (const step of chain.steps) {
    lines.push(
      `| ${step.stage} | \`${short(step.payloadHash)}\` | \`${short(step.chainHash)}\` |`
    );
  }

  lines.push("");
}

/** 从 confirm 产物里收窄链记录（历史证据的 `chain` 是开放 JSON）。 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- confirm evidence is open JSON by design
function readEvidenceChain(value: unknown) {
  if (typeof value !== "object" || value === null) {
    return null;
  }

  const rawSteps: unknown = Reflect.get(value, "steps");

  if (!Array.isArray(rawSteps)) {
    return null;
  }

  const steps: EvidenceChainStep[] = [];

  for (const rawStep of rawSteps) {
    if (typeof rawStep !== "object" || rawStep === null) {
      continue;
    }

    const stage: unknown = Reflect.get(rawStep, "stage");
    const payloadHash: unknown = Reflect.get(rawStep, "payloadHash");
    const chainHash: unknown = Reflect.get(rawStep, "chainHash");

    if (
      typeof stage === "string" &&
      typeof payloadHash === "string" &&
      typeof chainHash === "string"
    ) {
      steps.push({ stage, payloadHash, chainHash });
    }
  }

  const rawGenesis: unknown = Reflect.get(value, "genesis");
  const chain: ReadableEvidenceChain = {
    genesis: typeof rawGenesis === "string" ? rawGenesis : null,
    steps,
  };

  return chain;
}

interface ReadableEvidenceChain {
  genesis: string | null;
  steps: EvidenceChainStep[];
}

function keyMetrics(stage: StageName, artifact: StageArtifact) {
  const summary: ArtifactSummary = artifact.summary ?? {};

  switch (stage) {
    case "detect": {
      return `errors=${summary.findings?.error ?? 0} warn=${summary.findings?.warn ?? 0} info=${summary.findings?.info ?? 0} drift=${summary.baseline?.drift ?? 0} checks=${summary.checks?.passed ?? 0}/${summary.checks?.total ?? 0}`;
    }

    case "test": {
      return `${summary.passed ?? 0}/${summary.total ?? 0} passed lanes=${summary.lanes?.passed ?? 0}/${summary.lanes?.total ?? 0}`;
    }

    case "verify": {
      return `${summary.passed ?? 0}/${summary.total ?? 0} cases, differential=${artifact.semantic?.matched ?? 0}/${artifact.semantic?.executed ?? 0} validations=${summary.validations?.passed ?? 0}/${summary.validations?.total ?? 0}`;
    }

    case "evaluate": {
      return `score=${summary.score ?? "n/a"} Δ=${summary.bytes?.deltaPercent ?? 0}% p95=${summary.timings?.p95Ms ?? 0}ms lanes=${summary.lanes?.totals?.passed ?? 0}/${summary.lanes?.totals?.total ?? 0}`;
    }

    case "confirm": {
      return `checks=${summary.checks?.passed ?? 0}/${summary.checks?.total ?? 0} requirements=${summary.requirements?.passed ?? 0}/${summary.requirements?.total ?? 0}`;
    }

    case "accept": {
      return `verdict=${artifact.verdict ?? "-"} failed=${summary.failed ?? 0} waived=${summary.waived ?? 0}`;
    }

    default: {
      return "";
    }
  }
}

function renderLanes(
  lines: string[],
  title: string,
  lanes: readonly ArtifactCheck[] | undefined
) {
  if (!Array.isArray(lanes) || lanes.length === 0) {
    return;
  }

  lines.push(
    `### ${title}`,
    "",
    "| Lane | Status | Duration | Summary |",
    "| --- | --- | ---: | --- |"
  );

  for (const lane of lanes) {
    lines.push(
      `| ${cell(lane.id)} | ${status(lane.status)} | ${lane.durationMs ?? "-"} ms | ${cell(
        truncateJson(lane.summary)
      )} |`
    );
  }

  lines.push("");
}

function label(stage: StageName) {
  return `${STAGE_META[stage]?.label ?? stage} ${stage}`;
}

function status(value: string | null | undefined) {
  const normalized = String(value ?? "unknown").toUpperCase();

  if (normalized === "PASS") {
    return "PASS";
  }

  if (normalized === "FAIL") {
    return "FAIL";
  }

  if (normalized === "SKIP") {
    return "SKIP";
  }

  if (normalized === "WAIVED") {
    return "WAIVED";
  }

  if (normalized === "NOT-COVERED") {
    return "NOT-COVERED";
  }

  return normalized;
}

function short(hash: string | null | undefined) {
  return typeof hash === "string" && hash.length > 16
    ? `${hash.slice(0, 16)}…`
    : (hash ?? "-");
}

function cell(value: JsonSerializable | undefined) {
  return String(value ?? "-")
    .replaceAll("|", "\\|")
    .replaceAll(/\r?\n/g, " ");
}

function truncateJson(value: JsonSerializable | undefined) {
  if (value === undefined) {
    return "-";
  }

  const text =
    typeof value === "string"
      ? value
      : (JSON.stringify(value) ?? String(value));

  return text.length <= 500 ? text : `${text.slice(0, 500)}…`;
}

function pad(text: string, width: number) {
  return text.length >= width ? text : text + " ".repeat(width - text.length);
}
