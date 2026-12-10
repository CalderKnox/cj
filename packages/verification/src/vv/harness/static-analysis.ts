import { parse } from "@babel/parser";
import traverseModule from "@babel/traverse";
import { generate } from "@cj/core/utils/babel.js";
import { collectGlobalTaint } from "@cj/core/utils/globals.js";

import { sha256, stableStringify } from "./stable.js";

const traverse = traverseModule.default ?? traverseModule;

/**
 * 去混淆“残留特征”计数。这些是应当被工具消除的语法形态，用于评估变换
 * 效果，以及检测“看起来处理过、实际没有折叠”的回归。
 */
export const RESIDUE_KEYS = [
  "hexLiterals",
  "negatedBooleans",
  "bracketStringMembers",
  "regexpConstructors",
  "atobCalls",
  "fromCharCodeCalls",
  "switchStatements",
];

export const FEATURE_KEYS = [
  ...RESIDUE_KEYS,
  "templateLiterals",
  "uninitializedDeclarators",
];

export const RISK_KEYS = [
  "evalCalls",
  "withStatements",
  "functionConstructors",
];

/**
 * 解析源码。options 与去混淆 API 保持一致（sourceType / parserPlugins）。
 *
 * @param {string} code
 * @param {object} [options]
 * @returns {{ ok: true, ast: object } | { ok: false, error: { name: string, message: string, code: string | null } }}
 */
export function parseCode(code, options = {}) {
  try {
    const plugins = [...(options.parserPlugins ?? [])];
    const filename = String(options.filename ?? "");

    const lowerFilename = filename.toLowerCase();
    const typescriptFile =
      lowerFilename.endsWith(".ts") ||
      lowerFilename.endsWith(".tsx") ||
      lowerFilename.endsWith(".mts") ||
      lowerFilename.endsWith(".cts");

    if (typescriptFile) {
      plugins.push("typescript");

      if (lowerFilename.endsWith(".tsx")) {
        plugins.push("jsx");
      }
    }

    const ast = parse(code, {
      sourceType: options.sourceType ?? "unambiguous",
      plugins,
      allowReturnOutsideFunction: true,
      errorRecovery: false,
      attachComment: options.attachComment ?? false,
    });

    return { ok: true, ast };
  } catch (error) {
    return {
      ok: false,
      error: {
        name: error?.name ?? "SyntaxError",
        message: error?.message ?? String(error),
        code: typeof error?.code === "string" ? error.code : null,
        line: error?.loc?.line ?? null,
        column: error?.loc?.column ?? null,
      },
    };
  }
}

/** 统计去混淆前后的语法特征。 */
export function collectFeatures(ast) {
  const features = Object.fromEntries(FEATURE_KEYS.map((key) => [key, 0]));

  traverse(ast, {
    NumericLiteral(path) {
      const raw = path.node.extra?.raw;

      if (typeof raw === "string" && /^0[xXbBoO]/.test(raw)) {
        features.hexLiterals++;
      }
    },
    UnaryExpression(path) {
      const { operator, argument } = path.node;

      if (operator === "!" && argument.type === "NumericLiteral") {
        if (argument.value === 0 || argument.value === 1) {
          features.negatedBooleans++;
        }
      }
    },
    MemberExpression(path) {
      if (path.node.computed && path.node.property.type === "StringLiteral") {
        features.bracketStringMembers++;
      }
    },
    TemplateLiteral() {
      features.templateLiterals++;
    },
    NewExpression(path) {
      if (isUnshadowedIdentifier(path.get("callee"), "RegExp")) {
        features.regexpConstructors++;
      }

      if (isUnshadowedIdentifier(path.get("callee"), "Function")) {
        // 风险统计在 collectRisks 中；这里不重复。
      }
    },
    CallExpression(path) {
      if (isUnshadowedIdentifier(path.get("callee"), "RegExp")) {
        features.regexpConstructors++;
      }

      if (isUnshadowedIdentifier(path.get("callee"), "atob")) {
        features.atobCalls++;
      }

      if (isFromCharCode(path.node.callee)) {
        features.fromCharCodeCalls++;
      }
    },
    SwitchStatement() {
      features.switchStatements++;
    },
    VariableDeclarator(path) {
      if (path.node.init == null) {
        features.uninitializedDeclarators++;
      }
    },
  });

  return features;
}

/**
 * 记录所有 Program / Function 的 directive prologue。
 *
 * 比较时使用遍历顺序而不是字符位置，因为去混淆会改变位置但不应改变
 * 结构。`("use strict")` 这类带括号的字符串不是 directive，会表现为
 * 空 prologue；如果它被错误地去掉括号，这里就能检测到。
 */
export function collectDirectives(ast) {
  const directives = [];

  const record = (path) => {
    const list =
      path.node.type === "Program"
        ? (path.node.directives ?? [])
        : (path.node.body?.directives ?? []);

    const values = list.map((directive) => directive.value?.value ?? "");
    directives.push({ kind: directiveKind(path.node.type), values });
  };

  traverse(ast, {
    Program: record,
    Function: record,
  });

  return directives;
}

/** 检测可能引入安全 / 语义风险的构造。 */
export function collectRisks(ast) {
  const risks = Object.fromEntries(RISK_KEYS.map((key) => [key, 0]));

  traverse(ast, {
    WithStatement() {
      risks.withStatements++;
    },
    CallExpression(path) {
      if (isUnshadowedIdentifier(path.get("callee"), "eval")) {
        risks.evalCalls++;
      }

      if (isUnshadowedIdentifier(path.get("callee"), "Function")) {
        risks.functionConstructors++;
      }
    },
    NewExpression(path) {
      if (isUnshadowedIdentifier(path.get("callee"), "Function")) {
        risks.functionConstructors++;
      }
    },
  });

  return risks;
}

/** 收集全局污染证据（赋值目标、原型链方法、直接 eval）。 */
export function collectTaintInfo(ast) {
  let info = { tainted: [], prototypeTainted: [], hasDirectEval: false };

  traverse(ast, {
    Program(path) {
      const taint = collectGlobalTaint(path);
      info = {
        tainted: [...taint.tainted].sort(),
        prototypeTainted: [...taint.prototypeTainted].sort(),
        hasDirectEval: taint.hasDirectEval,
      };
      path.stop();
    },
  });

  return info;
}

/** 用压缩生成后的字节数衡量“信息量”，避免格式化差异污染体积指标。 */
export function compactCode(ast) {
  try {
    return generate(ast, { compact: true, minified: true, comments: false });
  } catch {
    return null;
  }
}

export function compactByteLength(ast) {
  const code = compactCode(ast);

  return code == null ? null : Buffer.byteLength(code, "utf-8");
}

/**
 * 一次性完成解析与所有静态分析。调用方通常会缓存结果。
 *
 * @param {string} code
 * @param {object} [options]
 */
export function analyzeCode(code, options = {}) {
  const parsed = parseCode(code, options);
  const bytes = Buffer.byteLength(code, "utf-8");

  if (!parsed.ok) {
    return {
      parse: parsed,
      hash: sha256(code),
      bytes,
      compactBytes: null,
      compactHash: null,
      features: null,
      directives: null,
      risks: null,
      taint: null,
    };
  }

  const { ast } = parsed;
  const compact = compactCode(ast);

  return {
    parse: parsed,
    hash: sha256(code),
    bytes,
    compactBytes: compact == null ? null : Buffer.byteLength(compact, "utf-8"),
    compactHash: compact == null ? null : sha256(compact),
    features: collectFeatures(ast),
    directives: collectDirectives(ast),
    risks: collectRisks(ast),
    taint: collectTaintInfo(ast),
  };
}

/**
 * 创建带缓存的 analyzer。detect / evaluate 会重复分析同一份源码，
 * 缓存以“源码 hash + options hash”为 key，避免重复 parse / generate。
 */
export function createAnalyzer() {
  const cache = new Map();

  return function analyze(code, options = {}) {
    const key = `${sha256(code)}:${sha256(stableStringify(options))}`;

    if (!cache.has(key)) {
      cache.set(key, analyzeCode(code, options));
    }

    return cache.get(key);
  };
}

function isUnshadowedIdentifier(path, name) {
  const node = path?.node;

  if (node?.type !== "Identifier" || node.name !== name) {
    return false;
  }

  return !path.scope.getBinding(name);
}

function isFromCharCode(callee) {
  return (
    callee?.type === "MemberExpression" &&
    callee.object?.type === "Identifier" &&
    callee.object.name === "String" &&
    !callee.computed &&
    callee.property?.type === "Identifier" &&
    callee.property.name === "fromCharCode"
  );
}

function directiveKind(type) {
  if (type === "Program") {
    return "Program";
  }

  if (type === "ArrowFunctionExpression") {
    return "ArrowFunction";
  }

  return "Function";
}
