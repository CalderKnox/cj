import * as t from "@babel/types";
import type { Node } from "@babel/types";

import type { ParseOptions, ParseResult } from "../harness/static-analysis.js";
import { parseCode } from "../harness/static-analysis.js";

type ParseError = Extract<ParseResult, { ok: false }>["error"];

/** Finding 严重级别，与证据链中的 severity 取值一致。 */
export type Severity = "error" | "warn" | "info";

/** 单个检查项发现的统一结构。 */
export interface Finding {
  severity: Severity;
  code: string;
  file?: string | null;
  line?: number | null;
  message: string;
  evidence?: unknown;
  detail?: unknown;
  rule?: string;
  case?: string | null;
}

/** summary 中允许的标量值。 */
export type SummaryPrimitive = string | number | boolean | null | undefined;

/** summary 中允许的嵌套值（数组或对象）。 */
export type SummaryValue =
  | SummaryPrimitive
  | readonly SummaryValue[]
  | { readonly [key: string]: SummaryValue };

/** summary 的字典契约：键为 lane 自定义字段名，值为可序列化的证据。 */
export interface Summary {
  readonly [key: string]: SummaryValue;
}

/** check lane 的返回值。summary 由各 lane 自行填充，保持原有字段。 */
export interface CheckResult {
  status: "pass" | "fail";
  summary: Summary;
  findings: Finding[];
  /** types lane 额外记录逐项检查结果。 */
  checks?: readonly { name: string; status: "pass" | "fail" }[];
}

/** 解析配置中 check 段落里 lane 会用到的字段。 */
export interface CheckConfig {
  format: {
    roots: string[];
    timeoutMs: number;
  };
  lint: {
    roots: string[];
    maxErrors: number;
    maxWarnings: number;
    timeoutMs: number;
  };
  types: Record<string, never>;
  syntax: {
    roots: string[];
    jsonFiles: string[];
  };
  static: {
    includeTests: boolean;
    maxErrors: number;
    maxWarnings: number;
  };
  deadCode: {
    includeTests: boolean;
    maxErrors: number;
    maxWarnings: number;
  };
  duplicate: {
    roots: string[];
    minNodes: number;
    maxGroups: number;
  };
  complexity: {
    roots: string[];
    cyclomatic: number;
    cognitive: number;
    maxViolations: number;
  };
  smell: {
    roots: string[];
    softFunctionLines: number;
    hardFunctionLines: number;
    softParams: number;
    hardParams: number;
    softNesting: number;
    hardNesting: number;
    softFileLines: number;
    hardFileLines: number;
  };
  apiBaseline: string;
  docs: {
    required: string[];
    roots: string[];
    codeRoots: string[];
  };
  ontology: {
    binary: string;
    timeoutMs: number;
  };
  /** 可选：output-lint lane 的放行上限，未配置时表示不限。 */
  outputLint?: {
    residueLimit?: number | null;
  };
}

/** V&V 配置中 checks 目录实际读取的部分。 */
export interface VvConfig {
  check: CheckConfig;
}

/** check lane 运行时上下文（仅建模 checks 目录实际读取的字段）。 */
export interface CheckContext {
  cwd: string;
  config: VvConfig;
  cases?: readonly { id: string; code: string }[];
}

/** check lane 的公共形状，用于以 satisfies 固定 run 的参数与返回契约。 */
export interface CheckLane {
  id: string;
  label: string;
  category: "check";
  run: (ctx: CheckContext) => CheckResult | Promise<CheckResult>;
}

/** 收窄后的解析结果：成功带 ast，失败带 error。 */
export type ParseOutcome = ParseResult;

/** 解析源码并返回判别联合结果。 */
export function parseSource(code: string, options: ParseOptions) {
  return parseCode(code, options);
}

/** 把解析失败转换成统一的 error finding，避免质量 lane 静默跳过文件。 */
export function parseErrorFinding(file: string, error: ParseError) {
  return {
    severity: "error",
    code: "parse-error",
    file,
    line: error.line ?? null,
    message: `无法解析源码: ${error.message}`,
  } satisfies Finding;
}

/** 把缺失的配置扫描根路径转换成稳定的 error finding。 */
export function missingRootFindings(roots: readonly string[]) {
  const findings: Finding[] = roots.map((root) => ({
    severity: "error",
    code: "check-root-missing",
    file: root,
    message: `配置的扫描根路径不存在: ${root}`,
  }));

  return findings;
}

/** 递归遍历时可能遇到的 AST 值：节点、节点数组或标量控制字段。 */
export type AstValue =
  | Node
  | readonly AstValue[]
  | string
  | number
  | boolean
  | null
  | undefined;

/** 判断任意值是否属于递归 AST 遍历的取值域。 */
export function isAstValue(value: unknown): value is AstValue {
  if (value === null || value === undefined) {
    return true;
  }

  const kind = typeof value;

  if (kind === "string" || kind === "number" || kind === "boolean") {
    return true;
  }

  if (Array.isArray(value)) {
    return true;
  }

  return isAstNode(value);
}

/** 判断任意值是否是 Babel AST 节点（带字符串 type）。 */
export function isAstNode(value: unknown): value is Node {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    typeof value.type === "string"
  );
}

/**
 * 按 VISITOR_KEYS 展开一个 AST 节点的子节点。
 *
 * VISITOR_KEYS 只会指向子节点或子节点数组；这里按节点校验后摊平，
 * 空值跳过，与三个手写遍历器原有行为一致。用 Reflect.get 读取动态键，
 * 避免对 Node 做索引签名断言。
 */
export function astChildNodes(node: Node) {
  const children: Node[] = [];

  for (const key of t.VISITOR_KEYS[node.type] ?? []) {
    const value: unknown = Reflect.get(node, key);

    if (Array.isArray(value)) {
      for (const entry of value) {
        if (isAstNode(entry)) {
          children.push(entry);
        }
      }
    } else if (isAstNode(value)) {
      children.push(value);
    }
  }

  return children;
}

/** 从 unknown 中读取错误消息，兼容 Error 与带 message 的普通对象。 */
export function errorMessage(cause: unknown) {
  if (typeof cause === "object" && cause !== null && "message" in cause) {
    return typeof cause.message === "string"
      ? cause.message
      : String(cause.message);
  }

  return String(cause);
}

/** 生成检查报告使用的函数或方法名。 */
export function functionName(node: t.Node) {
  if (t.isFunctionDeclaration(node) || t.isFunctionExpression(node)) {
    return node.id?.name ?? "<anonymous>";
  }

  if (
    t.isObjectMethod(node) ||
    t.isClassMethod(node) ||
    t.isClassPrivateMethod(node)
  ) {
    return t.isIdentifier(node.key) ? node.key.name : "<anonymous>";
  }

  return "<anonymous>";
}
