/**
 * 轻量静态模式匹配：直接在 AST 上识别已知危险模式、反射写入与可疑正则，
 * 不构建 CFG、不执行输入、不修改 AST。
 *
 * 这是静态分析中的“模式匹配 / 词法-语法分析”能力：它比流分析便宜，适合在
 * 完整分析之前提供快速风险面，也适合作为洞察引擎的 `mine` 证据。
 *
 * 规则保持保守：只报告**语法上确定**的构造；无法区分安全 / 不安全时宁可不报。
 */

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
]);

const REFLECTIVE_METHODS = new Set([
  "assign",
  "defineProperty",
  "defineProperties",
  "setPrototypeOf",
]);

const DANGEROUS_METHODS = new Set([
  "exec",
  "execSync",
  "spawn",
  "spawnSync",
  "fork",
]);

/**
 * 扫描 AST 中的已知模式。
 *
 * @param {import("@babel/traverse").NodePath} programPath
 * @param {{ programCFG?: object, maxFindings?: number }} [options]
 * @returns {{
 *   findings: object[],
 *   truncated: boolean,
 *   complete: boolean,
 *   limitations: string[],
 *   stats: object,
 * }}
 */
export function scanPatterns(programPath, options = {}) {
  if (!programPath?.isProgram?.()) {
    throw new TypeError("scanPatterns() expects a Program NodePath");
  }

  const maxFindings = positiveInteger(
    options.maxFindings,
    DEFAULT_MAX_FINDINGS
  );
  const sites = buildSiteIndex(options.programCFG ?? null);
  const findings = [];
  const seen = new Set();
  let truncated = false;

  const add = (code, path, message, extra = {}) => {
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
        DANGEROUS_METHODS.has(member.property)
      ) {
        add(
          "pattern/dangerous-call",
          path,
          `child_process.${member.property} executes a host process`
        );
      }

      if (
        name === "require" &&
        path.node.arguments[0]?.type === "StringLiteral" &&
        path.node.arguments[0].value === "child_process"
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
        path.node.callee.type === "Identifier" &&
        path.node.callee.name === "Function" &&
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

  const limitations = [];

  if (truncated) {
    limitations.push("pattern-budget");
  }

  return {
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
}

/**
 * @param {string} code
 * @returns {"info" | "warning" | "error"}
 */
function severityOf(code) {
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
 *
 * @param {string} pattern
 * @returns {boolean}
 */
function hasNestedQuantifier(pattern) {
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

/**
 * @param {object | null} programCFG
 * @returns {Map<string, { cfgId: number, nodeId: number }>}
 */
function buildSiteIndex(programCFG) {
  const sites = new Map();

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

/**
 * @param {object | null | undefined} node
 * @returns {boolean}
 */
function isPrototypeTarget(node) {
  if (!node) {
    return false;
  }

  if (node.type === "Identifier") {
    return node.name === "__proto__";
  }

  if (
    node.type !== "MemberExpression" &&
    node.type !== "OptionalMemberExpression"
  ) {
    return false;
  }

  if (isPrototypeReference(node.object)) {
    return true;
  }

  const key = memberKey(node);

  return key === "prototype" || key === "__proto__";
}

/**
 * @param {object | null | undefined} node
 * @returns {boolean}
 */
function isPrototypeReference(node) {
  if (!node) {
    return false;
  }

  if (node.type === "Identifier") {
    return node.name === "__proto__";
  }

  if (
    node.type !== "MemberExpression" &&
    node.type !== "OptionalMemberExpression"
  ) {
    return false;
  }

  const key = memberKey(node);

  return key === "prototype" || key === "__proto__";
}

/**
 * @param {object} node
 * @returns {string | null}
 */
function memberKey(node) {
  return node.computed
    ? node.property.type === "StringLiteral"
      ? node.property.value
      : null
    : node.property.type === "Identifier"
      ? node.property.name
      : null;
}

/**
 * @param {object | null | undefined} node
 * @returns {string | null}
 */
function identifierName(node) {
  return node?.type === "Identifier" ? node.name : null;
}

/**
 * @param {object | null | undefined} node
 * @returns {{ object: string | null, property: string | null } | null}
 */
function memberName(node) {
  if (
    node?.type !== "MemberExpression" &&
    node?.type !== "OptionalMemberExpression"
  ) {
    return null;
  }

  const object =
    node.object.type === "Identifier"
      ? node.object.name
      : node.object.type === "MemberExpression" &&
          node.object.object.type === "Identifier" &&
          node.object.property.type === "Identifier"
        ? `${node.object.object.name}.${node.object.property.name}`
        : null;
  const property = node.computed
    ? node.property.type === "StringLiteral"
      ? node.property.value
      : null
    : node.property.type === "Identifier"
      ? node.property.name
      : null;

  return { object, property };
}

/**
 * @param {object[]} findings
 * @returns {Record<string, number>}
 */
function countByCode(findings) {
  const counts = {};

  for (const finding of findings) {
    counts[finding.code] = (counts[finding.code] ?? 0) + 1;
  }

  return counts;
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}
