import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { truncate } from "../harness/stable.js";
import type {
  CheckContext,
  CheckLane,
  CheckResult,
  Finding,
} from "./shared.js";

const INSTALL_HINT =
  "install open-ontologies v2.1.0 from https://github.com/fabio-rovai/open-ontologies/releases";

/**
 * 不变量数量下限：删除一条 ASK 就等于静默关闭一项检查。新增不变量时
 * 必须同时提高这个下限（与 ontology/facts 的 lane 计数同一纪律）。
 */
const MIN_INVARIANTS = 14;

const SOURCE_FILES_QUERY =
  "PREFIX cj: <https://github.com/CalderKnox/cj/ontology#> SELECT DISTINCT ?file WHERE { ?entity cj:sourceFile ?file } ORDER BY ?file";

interface BatchResultValue {
  version?: string | null;
  triples_loaded?: number;
  triples?: number | null;
  ok?: boolean;
  issue_count?: number | null;
  issues?: { message?: string }[];
  conforms?: boolean;
  focus_nodes?: number | null;
  violation_count?: number | null;
  violations?: { message?: string }[];
  result?: boolean;
  results?: SourceFileRow[];
}

interface BatchEntry {
  result?: BatchResultValue;
}

interface Invariant {
  id: string;
  query: string;
}

interface SourceFileRow {
  file: string;
}

/**
 * 本体一致性检查：把 schema / facts / shapes 合成一张图，运行
 * validate、lint、SHACL 与 `cj-invariants.sparql` 的全部 ASK 不变量。
 *
 * 工具缺失是失败而不是跳过：CI 负责安装二进制，本地 `pnpm vv` 同样需要。
 */
export const ontologyLane = {
  id: "check/ontology",
  label: "本体一致性检查",
  category: "check",
  run(ctx: CheckContext) {
    const config = ctx.config.check.ontology;
    const binary =
      config.binary || process.env.OPEN_ONTOLOGIES_BIN || "open-ontologies";
    const root = path.resolve(ctx.cwd, "ontology");
    const constraintsFile = path.join(root, "shapes", "cj-shapes.ttl");
    const invariantsFile = path.join(root, "shapes", "cj-invariants.sparql");
    const ttlFiles = [
      ...listTtl(path.join(root, "schema")),
      ...listTtl(path.join(root, "facts")),
      ...listTtl(path.join(root, "shapes")),
    ];

    if (ttlFiles.length === 0 || !fs.existsSync(constraintsFile)) {
      return {
        status: "fail",
        summary: { files: ttlFiles.length },
        findings: [
          {
            severity: "error",
            code: "ontology-missing",
            message: "ontology/schema、facts 或 shapes 缺失",
          },
        ],
      };
    }

    const invariants = fs.existsSync(invariantsFile)
      ? parseInvariants(fs.readFileSync(invariantsFile, "utf-8"))
      : [];

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cj-ontology-"));
    const combinedFile = path.join(dir, "cj-ontology-all.ttl");
    const batchFile = path.join(dir, "batch.txt");

    try {
      fs.writeFileSync(
        combinedFile,
        `${ttlFiles.map((file) => fs.readFileSync(file, "utf-8")).join("\n")}\n`
      );

      const commands = [
        "status",
        `load ${combinedFile}`,
        `validate ${combinedFile}`,
        `lint ${combinedFile}`,
        `shacl ${constraintsFile}`,
        `query ${SOURCE_FILES_QUERY}`,
        ...invariants.map((entry) => `query ${entry.query}`),
      ];

      fs.writeFileSync(batchFile, `${commands.join("\n")}\n`);

      const result = spawnSync(
        binary,
        [
          "batch",
          batchFile,
          "--data-dir",
          path.join(dir, "data"),
          "--no-connect",
        ],
        {
          cwd: ctx.cwd,
          encoding: "utf-8",
          timeout: config.timeoutMs,
          maxBuffer: 64 * 1024 * 1024,
        }
      );

      if (result.error) {
        return toolFailure(result.error, binary);
      }

      const parsed = parseBatch(result.stdout);
      const findings: Finding[] = [];
      const expected = commands.length;

      if (invariants.length < MIN_INVARIANTS) {
        findings.push({
          severity: "error",
          code: "ontology-invariant-count",
          message: `expected at least ${MIN_INVARIANTS} SPARQL invariants, found ${invariants.length}`,
        });
      }

      if (parsed.length < expected) {
        findings.push({
          severity: "error",
          code: "ontology-tool-error",
          message: `expected ${expected} batch results, received ${parsed.length}`,
          detail: truncate(result.stderr || result.stdout, 2000),
        });
      }

      const [status, load, validate, lint, shacl, sourceFiles, ...queries] =
        parsed;
      findings.push(...checkSourceFiles(ctx.cwd, sourceFiles?.result?.results));
      const loadResult = resultObject(load);

      if (!loadResult || loadResult.ok !== true) {
        findings.push({
          severity: "error",
          code: "ontology-load-failed",
          message: "combined graph did not load",
        });
      }

      const validateCheck = checkValidateResult(validate, findings);
      const lintIssues = checkLintResult(lint, findings);
      const shaclCheck = checkShaclResult(shacl, findings);
      const statusResult = resultObject(status);

      const summary = {
        version:
          typeof statusResult?.version === "string"
            ? statusResult.version
            : null,
        files: ttlFiles.length,
        triples: numberOrNull(loadResult?.triples_loaded) ?? 0,
        statements: validateCheck.triples,
        lintIssues,
        conforms: shaclCheck.conforms,
        focusNodes: shaclCheck.focusNodes,
        violations: shaclCheck.violations,
        invariants: invariants.length,
        invariantsPassed: queries.filter(
          (entry) => entry.result?.result === true
        ).length,
      };

      invariants.forEach((entry, index) => {
        if (queries[index]?.result?.result !== true) {
          findings.push({
            severity: "error",
            code: "ontology-invariant-failed",
            message: `${entry.id} returned false`,
          });
        }
      });

      if (result.status !== 0 && findings.length === 0) {
        findings.push({
          severity: "error",
          code: "ontology-tool-error",
          message: `open-ontologies exited with ${result.status}`,
          detail: truncate(result.stderr, 2000),
        });
      }

      const errors = findings.filter(
        (entry) => entry.severity === "error"
      ).length;

      return {
        status: errors > 0 ? "fail" : "pass",
        summary: { ...summary, errors },
        findings,
      };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
} satisfies CheckLane;

const MAX_ONTOLOGY_DETAILS = 20;

interface BatchMessage {
  message?: string;
}

function isBatchResultValue(value: unknown): value is BatchResultValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resultObject(entry: BatchEntry | undefined) {
  if (!entry) {
    return null;
  }

  const value: unknown = Reflect.get(entry, "result");

  return isBatchResultValue(value) ? value : null;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- JSON batch cells are unvalidated input by definition
function numberOrNull(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isValidCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isMessageRecord(value: unknown): value is BatchMessage {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (Reflect.get(value, "message") === undefined ||
      typeof Reflect.get(value, "message") === "string")
  );
}

function isMessageRecordArray(value: unknown): value is BatchMessage[] {
  return Array.isArray(value) && value.every(isMessageRecord);
}

function messageOf(value: BatchMessage, fallback: string) {
  return typeof value.message === "string" ? value.message : fallback;
}

function validationFinding(message: string) {
  const finding: Finding = {
    severity: "error",
    code: "ontology-invalid",
    message,
  };

  return finding;
}

function checkValidateResult(
  entry: BatchEntry | undefined,
  findings: Finding[]
) {
  const result = resultObject(entry);

  if (!result) {
    findings.push(
      validationFinding("RDF/OWL syntax validation result missing or malformed")
    );
    return { triples: null };
  }

  if (result.ok !== true) {
    findings.push(validationFinding("RDF/OWL syntax validation failed"));
  }

  return { triples: numberOrNull(result.triples) };
}

function checkLintResult(entry: BatchEntry | undefined, findings: Finding[]) {
  const result = resultObject(entry);

  if (!result) {
    findings.push({
      severity: "error",
      code: "ontology-lint-result-invalid",
      message: "ontology lint result missing or malformed",
    });
    return null;
  }

  const issuesValue = result.issues;
  const issues = isMessageRecordArray(issuesValue) ? issuesValue : null;
  const ok = result.ok;
  const issueCount = result.issue_count;
  const okWellFormed = ok === undefined || typeof ok === "boolean";
  const fieldsWellFormed = okWellFormed && isValidCount(issueCount);

  if (!fieldsWellFormed || !issues) {
    findings.push({
      severity: "error",
      code: "ontology-lint-result-invalid",
      message: "ontology lint result is missing or malformed",
      detail: {
        ok,
        issue_count: issueCount,
        issues: Array.isArray(issuesValue) ? issuesValue.length : issuesValue,
      },
    });
  }

  if (ok === false) {
    findings.push({
      severity: "error",
      code: "ontology-lint",
      message: "ontology lint reported failure",
      detail: { ok, issue_count: issueCount },
    });
  }

  if (issues) {
    for (const issue of issues.slice(0, MAX_ONTOLOGY_DETAILS)) {
      findings.push({
        severity: "error",
        code: "ontology-lint",
        message: messageOf(issue, "ontology lint issue"),
        detail: issue,
      });
    }

    if (issues.length === 0 && isValidCount(issueCount) && issueCount !== 0) {
      findings.push({
        severity: "error",
        code: "ontology-lint",
        message: `ontology lint reported ${issueCount} issue(s) without details`,
        detail: { ok, issue_count: issueCount },
      });
    }
  }

  return isValidCount(issueCount) ? issueCount : null;
}

function checkShaclResult(entry: BatchEntry | undefined, findings: Finding[]) {
  const result = resultObject(entry);

  if (!result) {
    findings.push({
      severity: "error",
      code: "ontology-shacl-result-invalid",
      message: "SHACL result missing or malformed",
    });
    return { conforms: false, focusNodes: null, violations: null };
  }

  const conforms = result.conforms;
  const violationsValue = result.violations;
  const violations = isMessageRecordArray(violationsValue)
    ? violationsValue
    : null;
  const violationsWellFormed =
    violationsValue === undefined || violations !== null;
  const focusNodes = result.focus_nodes;
  const violationCount = result.violation_count;

  for (const [field, value] of [
    ["focus_nodes", focusNodes],
    ["violation_count", violationCount],
  ] as const) {
    if (value !== undefined && value !== null && !isValidCount(value)) {
      findings.push({
        severity: "error",
        code: "ontology-shacl-result-invalid",
        message: `SHACL result ${field} must be a non-negative integer`,
        detail: { field, value },
      });
    }
  }

  if (violationsWellFormed && violations) {
    for (const violation of violations.slice(0, MAX_ONTOLOGY_DETAILS)) {
      findings.push({
        severity: "error",
        code: "ontology-shacl-violation",
        message: messageOf(violation, "SHACL violation"),
        detail: violation,
      });
    }
  }

  if (typeof conforms !== "boolean") {
    findings.push({
      severity: "error",
      code: "ontology-shacl-result-invalid",
      message: "SHACL result missing boolean conforms verdict",
    });
  } else if (!violationsWellFormed) {
    findings.push({
      severity: "error",
      code: "ontology-shacl-result-invalid",
      message: "SHACL violations list is malformed",
      detail: violationsValue,
    });
  } else if (conforms === false && (violations?.length ?? 0) === 0) {
    findings.push({
      severity: "error",
      code: "ontology-shacl-nonconforming",
      message: "SHACL reported conforms=false without violation details",
    });
  } else if (
    conforms === true &&
    (violations?.length ?? 0) === 0 &&
    isValidCount(violationCount) &&
    violationCount > 0
  ) {
    findings.push({
      severity: "error",
      code: "ontology-shacl-violation",
      message: `SHACL reported conforms=true with ${violationCount} violation(s) but no violation details`,
      detail: { violation_count: violationCount, violations: violationsValue },
    });
  }

  return {
    conforms: conforms === true,
    focusNodes: numberOrNull(focusNodes),
    violations: numberOrNull(violationCount),
  };
}

function isSourceFileRow(value: unknown): value is SourceFileRow {
  return (
    typeof value === "object" &&
    value !== null &&
    "file" in value &&
    typeof value.file === "string"
  );
}

function checkSourceFiles(cwd: string, rows: SourceFileRow[] | undefined) {
  if (!(Array.isArray(rows) && rows.length > 0)) {
    const failed: Finding = {
      severity: "error",
      code: "ontology-source-query-failed",
      message: "expected source files from the ontology graph",
    };

    return [failed];
  }

  const root = fs.realpathSync(cwd);
  return rows.flatMap((row) => {
    const file = isSourceFileRow(row) ? row.file : String(row);
    // The CLI returns plain RDF string literals in quoted N-Triples form.
    const relative = /^"([^"\\]+)"$/.exec(file)?.[1];

    if (relative && isRepositoryFile(root, relative)) {
      return [];
    }

    const invalid: Finding = {
      severity: "error",
      code: "ontology-source-file-invalid",
      message: `source evidence must name a repository file: ${file}`,
    };

    return [invalid];
  });
}

function isRepositoryFile(root: string, relative: string) {
  if (path.isAbsolute(relative) || relative.split("/").includes("..")) {
    return false;
  }

  try {
    const file = fs.realpathSync(path.join(root, relative));
    return file.startsWith(`${root}${path.sep}`) && fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function listTtl(dir: string) {
  if (!fs.existsSync(dir)) {
    return [];
  }

  return fs
    .readdirSync(dir)
    .filter((entry) => entry.endsWith(".ttl"))
    .sort()
    .map((entry) => path.join(dir, entry));
}

function parseInvariants(source: string) {
  const lines = source.split("\n");
  const prefix = lines
    .filter((line) => line.startsWith("PREFIX "))
    .map((line) => line.trim());
  const invariants: Invariant[] = [];
  let pendingId: string | null = null;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const idMatch = line.match(/#\s*(INV-\d+)/);

    if (idMatch) {
      pendingId = idMatch[1] ?? null;
    }

    if (!line.startsWith("ASK")) {
      continue;
    }

    const body = [line];

    index++;

    while (index < lines.length && (lines[index] ?? "")[0] !== "}") {
      const next = lines[index];

      if (next !== undefined) {
        body.push(next);
      }

      index++;
    }

    body.push("}");

    invariants.push({
      id: pendingId ?? `ASK-${invariants.length + 1}`,
      query: `${prefix.join(" ")} ${body.join(" ").replaceAll(/\s+/g, " ").trim()}`,
    });

    pendingId = null;
  }

  return invariants;
}

function isBatchEntry(value: unknown): value is BatchEntry {
  return typeof value === "object" && value !== null;
}

function parseBatch(stdout: string) {
  const results: BatchEntry[] = [];

  for (const line of (stdout ?? "").split("\n")) {
    if (!line.trim()) {
      continue;
    }

    let parsed: unknown;

    try {
      parsed = JSON.parse(line);
    } catch {
      // 非 JSON 行（警告）不参与判定；工具错误由长度检查与退出码暴露。
      continue;
    }

    results.push(isBatchEntry(parsed) ? parsed : {});
  }

  return results;
}

function toolFailure(error: NodeJS.ErrnoException, binary: string) {
  const missing = error.code === "ENOENT";

  const failed: CheckResult = {
    status: "fail",
    summary: { errors: 1 },
    findings: [
      {
        severity: "error",
        code: missing ? "ontology-tool-missing" : "ontology-tool-error",
        message: missing
          ? `\`${binary}\` not found; ${INSTALL_HINT}`
          : `\`${binary}\` failed: ${error.message}`,
      },
    ],
  };

  return failed;
}
