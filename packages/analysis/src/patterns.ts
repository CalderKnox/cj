/**
 * 轻量静态模式匹配：直接在 AST 上识别已知危险模式、反射写入与可疑正则，
 * 不构建 CFG、不执行输入、不修改 AST。
 *
 * 这是静态分析中的“模式匹配 / 词法-语法分析”能力：它比流分析便宜，适合在
 * 完整分析之前提供快速风险面，也适合作为洞察引擎的 `mine` 证据。
 *
 * 规则保持保守：只报告**语法上确定**的构造；无法区分安全 / 不安全时宁可不报。
 */

import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import type { buildProgramCFG } from "./cfg.js";

const DEFAULT_MAX_FINDINGS = 500;

/** 稳定规则 id；测试与审计依赖这些字符串。 */
export const PATTERN_CODES = Object.freeze([
  "pattern/dynamic-code",
  "pattern/prototype-mutation",
  "pattern/reflective-mutation",
  "pattern/dangerous-call",
  "pattern/regex-dos",
  "pattern/debugger",
  "pattern/empty-catch",
] as const);

/** 静态模式扫描的稳定规则标识。 */
export type PatternCode = (typeof PATTERN_CODES)[number];

/** 静态模式扫描的严重度。 */
export type PatternSeverity = "info" | "warning" | "error";

/** 一条可定位、可序列化的静态模式命中。 */
export interface PatternFinding {
  readonly code: PatternCode;
  readonly severity: PatternSeverity;
  readonly message: string;
  readonly line: number | null;
  readonly column: number | null;
  readonly cfgId: number | null;
  readonly nodeId: number | null;
  readonly nodeType: t.Node["type"] | null;
  readonly pattern?: string;
}

/** 扫描预算与可选 CFG 站点索引。 */
export interface PatternScanOptions {
  readonly programCFG?: ProgramCFGResult | null;
  readonly maxFindings?: number;
}

/** 按规则聚合的命中数量。 */
export interface PatternStats {
  readonly findings: number;
  readonly byCode: Readonly<Partial<Record<PatternCode, number>>>;
  readonly maxFindings: number;
}

/** 静态模式扫描的完整、确定性结果。 */
export interface PatternScanResult {
  readonly findings: PatternFinding[];
  readonly truncated: boolean;
  readonly complete: boolean;
  readonly limitations: string[];
  readonly stats: PatternStats;
}

type ProgramCFGResult = ReturnType<typeof buildProgramCFG>;
type SiteIndexEntry = Readonly<{ cfgId: number; nodeId: number }>;
type PatternFindingExtra = Readonly<{ pattern?: string }>;

const REFLECTIVE_METHODS: ReadonlySet<string> = new Set([
  "assign",
  "defineProperty",
  "defineProperties",
  "setPrototypeOf",
]);

const DANGEROUS_METHODS: ReadonlySet<string> = new Set([
  "exec",
  "execSync",
  "spawn",
  "spawnSync",
  "fork",
]);

/**
 * 扫描 AST 中的已知模式。
 *
 * 输入必须是 Babel Program NodePath；扫描只读，并按 `line / column / code`
 * 稳定排序。达到预算后保留已有命中的完整集合语义：`truncated=true`，
 * `complete=false`，并记录 `pattern-budget` limitation。
 */
export function scanPatterns(
  programPath: NodePath<t.Program> | null | undefined,
  options: PatternScanOptions = {}
) {
  if (!programPath?.isProgram()) {
    throw new TypeError("scanPatterns() expects a Program NodePath");
  }

  const maxFindings = positiveInteger(
    options.maxFindings,
    DEFAULT_MAX_FINDINGS
  );
  const sites = buildSiteIndex(options.programCFG ?? null);
  const findings: PatternFinding[] = [];
  const seen = new Set<string>();
  let truncated = false;

  const add = (
    code: PatternCode,
    path: NodePath<t.Node>,
    message: string,
    extra: PatternFindingExtra = {}
  ) => {
    const start = path.node?.loc?.start ?? null;
    const line = start?.line ?? null;
    const column = start?.column ?? null;
    const key = `${code}|${line}|${column}`;

    if (seen.has(key)) {
      return;
    }

    if (findings.length >= maxFindings) {
      truncated = true;
      return;
    }

    seen.add(key);

    const site = line == null ? null : sites.get(`${line}:${column}`);

    findings.push({
      code,
      severity: severityOf(code),
      message,
      line,
      column,
      cfgId: site?.cfgId ?? null,
      nodeId: site?.nodeId ?? null,
      nodeType: path.node?.type ?? null,
      ...extra,
    });
  };

  programPath.traverse({
    CallExpression(path) {
      const callee = path.node.callee;
      const name = identifierName(callee);
      const member = memberName(callee);

      if (name === "eval" && !path.scope.getBinding("eval")) {
        add("pattern/dynamic-code", path, "direct or global eval call");
      }

      if (name === "Function" && !path.scope.getBinding("Function")) {
        add("pattern/dynamic-code", path, "Function constructor call");
      }

      if (member?.object === "Function" && member.property === "constructor") {
        add(
          "pattern/dynamic-code",
          path,
          "Function.prototype.constructor call"
        );
      }

      if (
        member?.object === "Object" &&
        member.property != null &&
        REFLECTIVE_METHODS.has(member.property)
      ) {
        add(
          "pattern/reflective-mutation",
          path,
          `Object.${member.property} may mutate object shape`
        );
      }

      if (member?.object === "Reflect" && member.property === "set") {
        add(
          "pattern/reflective-mutation",
          path,
          "Reflect.set may mutate object"
        );
      }

      if (
        member?.object === "child_process" &&
        member.property != null &&
        DANGEROUS_METHODS.has(member.property)
      ) {
        add(
          "pattern/dangerous-call",
          path,
          `child_process.${member.property} executes a host process`
        );
      }

      const firstArgument = path.node.arguments[0];

      if (
        name === "require" &&
        t.isStringLiteral(firstArgument) &&
        firstArgument.value === "child_process"
      ) {
        add("pattern/dangerous-call", path, "child_process import");
      }

      if (member?.object === "Object" && member.property === "defineProperty") {
        const target = path.node.arguments[0];

        if (isPrototypeTarget(target)) {
          add(
            "pattern/prototype-mutation",
            path,
            "prototype descriptor mutation"
          );
        }
      }
    },

    NewExpression(path) {
      if (
        t.isIdentifier(path.node.callee, { name: "Function" }) &&
        !path.scope.getBinding("Function")
      ) {
        add("pattern/dynamic-code", path, "new Function constructor");
      }
    },

    WithStatement(path) {
      add(
        "pattern/dynamic-code",
        path,
        "with statement changes scope resolution"
      );
    },

    AssignmentExpression(path) {
      if (isPrototypeTarget(path.node.left)) {
        add(
          "pattern/prototype-mutation",
          path,
          "assignment to prototype or __proto__"
        );
      }
    },

    UnaryExpression(path) {
      if (
        path.node.operator === "delete" &&
        isPrototypeTarget(path.node.argument)
      ) {
        add(
          "pattern/prototype-mutation",
          path,
          "delete on prototype or __proto__"
        );
      }
    },

    RegExpLiteral(path) {
      if (hasNestedQuantifier(path.node.pattern)) {
        add("pattern/regex-dos", path, "nested quantifier may cause ReDoS", {
          pattern: path.node.pattern,
        });
      }
    },

    DebuggerStatement(path) {
      add("pattern/debugger", path, "debugger statement");
    },

    CatchClause(path) {
      if (path.node.body.body.length === 0) {
        add("pattern/empty-catch", path, "empty catch block swallows errors");
      }
    },
  });

  findings.sort(
    (left, right) =>
      (left.line ?? 0) - (right.line ?? 0) ||
      (left.column ?? 0) - (right.column ?? 0) ||
      left.code.localeCompare(right.code)
  );

  const limitations: string[] = [];

  if (truncated) {
    limitations.push("pattern-budget");
  }

  const result: PatternScanResult = {
    findings,
    truncated,
    complete: !truncated,
    limitations,
    stats: {
      findings: findings.length,
      byCode: countByCode(findings),
      maxFindings,
    },
  };

  return result;
}

function severityOf(code: PatternCode) {
  switch (code) {
    case "pattern/dynamic-code":
    case "pattern/prototype-mutation":
    case "pattern/dangerous-call":
    case "pattern/regex-dos": {
      return "warning";
    }

    default: {
      return "info";
    }
  }
}

/**
 * 检测 `(a+)+` / `(a*)*` 一类嵌套量词；线性扫描，避免正则回溯。
 */
function hasNestedQuantifier(pattern: string) {
  let depth = 0;
  let start = -1;

  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index];

    if (char === "\\") {
      index++;
      continue;
    }

    if (char === "(") {
      depth++;

      if (depth === 1) {
        start = index;
      }

      continue;
    }

    if (char !== ")") {
      continue;
    }

    if (depth === 1 && start >= 0) {
      const body = pattern.slice(start + 1, index);
      const next = pattern[index + 1];

      if ((next === "+" || next === "*") && /[+*]/.test(body)) {
        return true;
      }
    }

    depth--;
  }

  return false;
}

function buildSiteIndex(programCFG: ProgramCFGResult | null) {
  const sites = new Map<string, SiteIndexEntry>();

  if (!programCFG?.program || !Array.isArray(programCFG.functions)) {
    return sites;
  }

  for (const cfg of [programCFG.program, ...programCFG.functions]) {
    for (const node of cfg.nodes) {
      const start = node.loc?.start;

      if (!start) {
        continue;
      }

      const key = `${start.line}:${start.column}`;

      if (!sites.has(key)) {
        sites.set(key, { cfgId: cfg.id, nodeId: node.id });
      }
    }
  }

  return sites;
}

function isPrototypeTarget(node: t.Node | null | undefined) {
  if (!node) {
    return false;
  }

  if (t.isIdentifier(node)) {
    return node.name === "__proto__";
  }

  if (!t.isMemberExpression(node) && !t.isOptionalMemberExpression(node)) {
    return false;
  }

  if (isPrototypeReference(node.object)) {
    return true;
  }

  const key = memberKey(node);

  return key === "prototype" || key === "__proto__";
}

function isPrototypeReference(node: t.Node | null | undefined) {
  if (!node) {
    return false;
  }

  if (t.isIdentifier(node)) {
    return node.name === "__proto__";
  }

  if (!t.isMemberExpression(node) && !t.isOptionalMemberExpression(node)) {
    return false;
  }

  const key = memberKey(node);

  return key === "prototype" || key === "__proto__";
}

function memberKey(node: t.MemberExpression | t.OptionalMemberExpression) {
  if (node.computed) {
    return t.isStringLiteral(node.property) ? node.property.value : null;
  }

  return t.isIdentifier(node.property) ? node.property.name : null;
}

function identifierName(node: t.Node | null | undefined) {
  return t.isIdentifier(node) ? node.name : null;
}

function memberName(node: t.Node | null | undefined) {
  if (!t.isMemberExpression(node) && !t.isOptionalMemberExpression(node)) {
    return null;
  }

  const object = t.isIdentifier(node.object)
    ? node.object.name
    : t.isMemberExpression(node.object) &&
        t.isIdentifier(node.object.object) &&
        t.isIdentifier(node.object.property)
      ? `${node.object.object.name}.${node.object.property.name}`
      : null;
  const property = node.computed
    ? t.isStringLiteral(node.property)
      ? node.property.value
      : null
    : t.isIdentifier(node.property)
      ? node.property.name
      : null;

  return { object, property };
}

function countByCode(findings: readonly PatternFinding[]) {
  const counts: Partial<Record<PatternCode, number>> = {};

  for (const finding of findings) {
    counts[finding.code] = (counts[finding.code] ?? 0) + 1;
  }

  return counts;
}

function positiveInteger(
  value: PatternScanOptions["maxFindings"],
  fallback: number
) {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : fallback;
}
