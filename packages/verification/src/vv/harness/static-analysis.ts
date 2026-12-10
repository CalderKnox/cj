import type { ParserPlugin } from "@babel/parser";
import { parse } from "@babel/parser";
import type { NodePath } from "@babel/traverse";
import traverseModule from "@babel/traverse";
import type * as t from "@babel/types";
import { generate } from "@cj/core/utils/babel.js";
import { collectGlobalTaint } from "@cj/core/utils/globals.js";

import { sha256, stableStringify } from "./stable.js";

const traverse = traverseModule;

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
] as const;

export const FEATURE_KEYS = [
  ...RESIDUE_KEYS,
  "templateLiterals",
  "uninitializedDeclarators",
] as const;

export const RISK_KEYS = [
  "evalCalls",
  "withStatements",
  "functionConstructors",
] as const;

/** 解析选项；字段与去混淆 API 保持一致。 */
export interface ParseOptions {
  sourceType?: "script" | "module" | "unambiguous";
  parserPlugins?: readonly (string | ParserPlugin)[];
  filename?: string;
  attachComment?: boolean;
}

/** 解析失败的错误信息。 */
export interface ParseFailure {
  ok: false;
  error: {
    name: string;
    message: string;
    code: string | null;
    line: number | null;
    column: number | null;
  };
}

/** 解析成功的结果。 */
export interface ParseSuccess {
  ok: true;
  ast: t.File;
}

/** 解析的判别联合结果。 */
export type ParseResult = ParseSuccess | ParseFailure;

interface CaughtLocation {
  line?: number;
  column?: number;
}

/**
 * 解析源码。options 与去混淆 API 保持一致（sourceType / parserPlugins）。
 */
export function parseCode(code: string, options: ParseOptions = {}) {
  try {
    // SAFETY: corpus options carry Babel plugin names; Babel validates each
    // name when parsing, and ParserPlugin is the literal subset of those names.
    const plugins = [...(options.parserPlugins ?? [])] as ParserPlugin[];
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

    const success: ParseResult = { ok: true, ast };

    return success;
  } catch (error) {
    const name = caughtString(error, "name") ?? "SyntaxError";
    const message = caughtString(error, "message") ?? String(error);
    const code = caughtString(error, "code");
    const loc = caughtLocation(error);

    const failure: ParseResult = {
      ok: false,
      error: {
        name,
        message,
        code: code ?? null,
        line: loc?.line ?? null,
        column: loc?.column ?? null,
      },
    };

    return failure;
  }
}

/** 统计去混淆前后的语法特征。 */
export function collectFeatures(ast: t.File) {
  const features = zeroCounts(FEATURE_KEYS);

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

/** 一条 directive prologue 记录。 */
export interface DirectiveRecord {
  kind: string;
  values: string[];
}

/**
 * 记录所有 Program / Function 的 directive prologue。
 *
 * 比较时使用遍历顺序而不是字符位置，因为去混淆会改变位置但不应改变
 * 结构。`("use strict")` 这类带括号的字符串不是 directive，会表现为
 * 空 prologue；如果它被错误地去掉括号，这里就能检测到。
 */
export function collectDirectives(ast: t.File) {
  const directives: DirectiveRecord[] = [];

  const record = (path: NodePath<t.Program> | NodePath<t.Function>) => {
    const list = directivesOf(path.node);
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
export function collectRisks(ast: t.File) {
  const risks = zeroCounts(RISK_KEYS);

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

/** 全局污染证据。 */
export interface TaintInfo {
  tainted: string[];
  prototypeTainted: string[];
  hasDirectEval: boolean;
}

/** 收集全局污染证据（赋值目标、原型链方法、直接 eval）。 */
export function collectTaintInfo(ast: t.File) {
  let info: TaintInfo = {
    tainted: [],
    prototypeTainted: [],
    hasDirectEval: false,
  };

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
export function compactCode(ast: t.File) {
  try {
    return generate(ast, { compact: true, minified: true, comments: false });
  } catch {
    return null;
  }
}

/** 压缩生成后的字节数；生成失败返回 null。 */
export function compactByteLength(ast: t.File) {
  const code = compactCode(ast);

  return code == null ? null : Buffer.byteLength(code, "utf-8");
}

/**
 * 一次性完成解析与所有静态分析。调用方通常会缓存结果。
 */
export function analyzeCode(code: string, options: ParseOptions = {}) {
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
export function createAnalyzer(cwd?: string) {
  void cwd;
  const cache = new Map<string, ReturnType<typeof analyzeCode>>();

  return function analyze(code: string, options: ParseOptions = {}) {
    const key = `${sha256(code)}:${sha256(stableStringify(options))}`;

    const cached = cache.get(key);

    if (cached === undefined) {
      const result = analyzeCode(code, options);
      cache.set(key, result);

      return result;
    }

    return cached;
  };
}

function zeroCounts<K extends string>(keys: readonly K[]) {
  // SAFETY: every key in the tuple is initialized to 0, so the mapping is total.
  return Object.fromEntries(keys.map((key) => [key, 0])) as {
    [P in K]: number;
  };
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function caughtString(error: unknown, field: string) {
  return typeof error === "object" && error !== null && field in error
    ? Reflect.get(error, field)
    : undefined;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
function caughtLocation(error: unknown) {
  const loc = caughtString(error, "loc");

  if (typeof loc !== "object" || loc === null) {
    return null;
  }

  // SAFETY: loc was checked to be a non-null object; Babel syntax errors expose
  // numeric line/column fields at this boundary.
  return loc as CaughtLocation;
}

function directivesOf(node: t.Program | t.Function) {
  if (node.type === "Program") {
    return node.directives ?? [];
  }

  const body = node.body;

  if (body.type !== "BlockStatement") {
    return [];
  }

  return body.directives;
}

function isUnshadowedIdentifier(path: NodePath, name: string) {
  const node = path?.node;

  if (node?.type !== "Identifier" || node.name !== name) {
    return false;
  }

  return !path.scope.getBinding(name);
}

function isFromCharCode(callee: t.Node | null | undefined) {
  return (
    callee?.type === "MemberExpression" &&
    callee.object?.type === "Identifier" &&
    callee.object.name === "String" &&
    !callee.computed &&
    callee.property?.type === "Identifier" &&
    callee.property.name === "fromCharCode"
  );
}

function directiveKind(type: string) {
  if (type === "Program") {
    return "Program";
  }

  if (type === "ArrowFunctionExpression") {
    return "ArrowFunction";
  }

  return "Function";
}
