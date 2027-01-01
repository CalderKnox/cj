import type { NodePath } from "@babel/traverse";

import { calleeIdentityOf } from "./call-shape.js";
import type { CallNode } from "./call-shape.js";
import type { BindingTable } from "./op-symbol.js";
import type { TaintPolicy, TaintSpec } from "./taint-types.js";

/**
 * 污点配置与模式匹配。
 *
 * MECE 定位：本模块只负责“什么算 source / sink / sanitizer”以及访问路径
 * 与模式的确定性匹配，不传播污点、不做过程间分析。
 *
 */

/** 调用方对默认 source / sink / sanitizer 集合的覆盖选项。 */
export interface TaintSpecOptions {
  readonly sources?: readonly string[] | ReadonlySet<string>;
  readonly sinks?: readonly string[] | ReadonlySet<string>;
  readonly sanitizers?: readonly string[] | ReadonlySet<string>;
  readonly patternsArePrefixes?: boolean;
}

export const DEFAULT_SOURCES: string[] = [
  "document.cookie",
  "document.location",
  "location.*",
  "window.name",
  "window.location.*",
  "localStorage.*",
  "sessionStorage.*",
  "process.env.*",
  "process.argv",
  "req.*",
  "request.*",
  "URLSearchParams",
  "window.location.search",
  "window.location.hash",
];

export const DEFAULT_SINKS: string[] = [
  "eval",
  "Function",
  "setTimeout",
  "setInterval",
  "document.write",
  "document.writeln",
  "innerHTML",
  "outerHTML",
  "insertAdjacentHTML",
  "child_process.exec",
  "child_process.execSync",
  "child_process.spawn",
  "child_process.spawnSync",
  "vm.runInContext",
  "vm.runInNewContext",
  "vm.runInThisContext",
  "vm.compileFunction",
  "require",
];

export const DEFAULT_SANITIZERS: string[] = [
  "encodeURIComponent",
  "encodeURI",
  "DOMPurify.sanitize",
  "sanitizeHtml",
  "escapeHtml",
  "escapeHTML",
  "htmlEscape",
  "Number",
  "parseInt",
  "parseFloat",
  "Boolean",
];

/** 已知 sink 的相关实参下标；未列出的 sink 检查全部实参。 */
export const SINK_ARGUMENTS = new Map<string, readonly number[]>([
  ["eval", [0]],
  ["setTimeout", [0]],
  ["setInterval", [0]],
  ["require", [0]],
  ["insertAdjacentHTML", [1]],
  ["child_process.exec", [0]],
  ["child_process.execSync", [0]],
  ["child_process.spawn", [0]],
  ["child_process.spawnSync", [0]],
  ["vm.runInContext", [0]],
  ["vm.runInNewContext", [0]],
  ["vm.runInThisContext", [0]],
  ["vm.compileFunction", [0]],
]);

/** 只作为赋值目标（写）出现的 sink。 */
export const WRITE_ONLY_SINKS = new Set<string>(["innerHTML", "outerHTML"]);

/**
 * 归一化污点配置。
 *
 * 模式语法：点分访问路径，`*` 匹配单个段；不含点的模式只匹配精确的
 * 全局 / 本地直呼（或受白名单保护的已知方法），不按任意段匹配。
 * 已知全局对象前缀（`window.` / `globalThis.` / `global.` / `self.`）
 * 在路径与模式两侧都会归一化。
 *
 * 默认 sources：`document.cookie`、`document.location`、`location.*`、
 * `window.name`、`window.location.*`（含 search/hash）、`localStorage.*`、
 * `sessionStorage.*`、`process.env.*`、`process.argv`、`req.*`、`request.*`、
 * `new URLSearchParams(...)`（按被调名识别）。
 *
 * 默认 sinks：`eval`、`Function`、`setTimeout`/`setInterval` 首参、
 * `document.write`/`writeln`、`innerHTML`/`outerHTML`/`insertAdjacentHTML`
 * 写入、`child_process.*`、`vm.*`、`require` 实参。
 *
 * 默认 sanitizers：`encodeURIComponent`、`encodeURI`、`DOMPurify.sanitize`、
 * `sanitizeHtml`、`escapeHtml`、`escapeHTML`、`htmlEscape`、`Number`、
 * `parseInt`、`parseFloat`、`Boolean`。
 *
 */
export function createTaintSpec(options: TaintSpecOptions = {}) {
  if (
    options === null ||
    typeof options !== "object" ||
    Array.isArray(options)
  ) {
    throw new TypeError("createTaintSpec() expects an options object");
  }

  const spec: TaintSpec = {
    sources: normalizePatterns(options.sources, DEFAULT_SOURCES, "sources"),
    sinks: normalizePatterns(options.sinks, DEFAULT_SINKS, "sinks"),
    sanitizers: normalizePatterns(
      options.sanitizers,
      DEFAULT_SANITIZERS,
      "sanitizers"
    ),
    patternsArePrefixes: Boolean(options.patternsArePrefixes ?? false),
  };

  return spec;
}

function normalizePatterns(
  value: readonly string[] | ReadonlySet<string> | undefined,
  fallback: readonly string[],
  label: string
) {
  if (value === undefined || value === null) {
    return [...fallback];
  }

  if (
    typeof value === "string" ||
    typeof value !== "object" ||
    // SAFETY: the runtime check above proves value is a non-null object; probes
    // its iterator slot without trusting the caller-supplied type contract.
    typeof (value as Iterable<unknown>)[Symbol.iterator] !== "function"
  ) {
    throw new TypeError(
      `createTaintSpec() option ${label} must be an iterable of strings`
    );
  }

  const patterns: string[] = [];

  let iterator: Iterator<unknown>;

  try {
    // SAFETY: the iterator probe above established a callable Symbol.iterator.
    iterator = (value as Iterable<unknown>)[Symbol.iterator]();
  } catch (error) {
    throw new TypeError(
      `createTaintSpec() option ${label} must be an iterable of strings`,
      { cause: error }
    );
  }

  for (;;) {
    const next = iterator.next();

    if (next.done) {
      break;
    }

    if (typeof next.value !== "string" || next.value.trim().length === 0) {
      throw new TypeError(
        `createTaintSpec() option ${label} must contain non-empty strings`
      );
    }

    if (normalizeSegments(next.value).some((segment) => segment.length === 0)) {
      throw new TypeError(
        `createTaintSpec() option ${label} contains an invalid pattern ${JSON.stringify(next.value)}`
      );
    }

    patterns.push(next.value);
  }

  return patterns;
}

const GLOBAL_OBJECT_PREFIXES = new Set([
  "window",
  "globalThis",
  "global",
  "self",
]);

type PatternRole = "source" | "sink" | "sanitizer" | "any";

const SAFE_METHOD_SANITIZER_PATHS = new Map<string, readonly string[]>([
  ["parseInt", ["Number", "parseInt"]],
  ["parseFloat", ["Number", "parseFloat"]],
]);

const SINK_METHOD_PATTERNS = new Set([
  "innerHTML",
  "outerHTML",
  "insertAdjacentHTML",
]);

/** 去掉 `global:` / 全局对象前缀与 `#bN` 绑定后缀，得到用于匹配的段数组。 */
function normalizeSegments(accessPath: string) {
  let path = accessPath;

  while (path.startsWith("global:")) {
    path = path.slice("global:".length);
  }

  let segments = path.split(".");

  while (segments.length > 1) {
    const first = segments[0] ?? "";

    if (/#b\d+$/.test(first) || !GLOBAL_OBJECT_PREFIXES.has(first)) {
      break;
    }

    segments = segments.slice(1);
  }

  return segments.map((segment) => segment.replace(/#b\d+$/, ""));
}

function isUnboundQualifiedPath(accessPath: string) {
  const path = accessPath.startsWith("global:")
    ? accessPath.slice("global:".length)
    : accessPath;

  return !/#b\d+/.test(path);
}

function segmentsMatch(
  patternSegments: readonly string[],
  pathSegments: readonly string[]
) {
  if (patternSegments.length !== pathSegments.length) {
    return false;
  }

  for (let index = 0; index < patternSegments.length; index++) {
    if (patternSegments[index] === "*") {
      continue;
    }

    if (patternSegments[index] !== pathSegments[index]) {
      return false;
    }
  }

  return true;
}

function barePatternMatches(
  pattern: string,
  accessPath: string | null,
  role: PatternRole
) {
  if (!accessPath) {
    return false;
  }

  const segments = normalizeSegments(accessPath);

  if (segments.length === 1 && segments[0] === pattern) {
    return true;
  }

  if (role === "sanitizer" || role === "any") {
    const safePath = SAFE_METHOD_SANITIZER_PATHS.get(pattern);

    if (
      safePath &&
      isUnboundQualifiedPath(accessPath) &&
      segmentsMatch(safePath, segments)
    ) {
      return true;
    }
  }

  if (role === "sink" || role === "any") {
    if (SINK_METHOD_PATTERNS.has(pattern) && segments.at(-1) === pattern) {
      return true;
    }
  }

  return false;
}

/**
 * 单模式匹配。不含点的模式只接受精确的全局 / 本地直呼或白名单方法；
 * 含点的模式按段匹配，`allowPrefix` 为真时也接受前缀匹配。
 *
 */
export function patternMatches(
  pattern: string,
  accessPath: string | null,
  _name: string | null,
  allowPrefix: boolean,
  role: PatternRole = "any"
) {
  if (!pattern.includes(".")) {
    return barePatternMatches(pattern, accessPath, role);
  }

  if (!accessPath) {
    return false;
  }

  const segments = normalizeSegments(accessPath);
  const patternSegments = normalizeSegments(pattern);

  if (segmentsMatch(patternSegments, segments)) {
    return true;
  }

  if (allowPrefix && patternSegments.length < segments.length) {
    return segmentsMatch(
      patternSegments,
      segments.slice(0, patternSegments.length)
    );
  }

  return false;
}

/**
 * 返回第一条匹配的模式；无匹配返回 null。
 *
 */
export function firstMatch(
  patterns: readonly string[],
  accessPath: string | null,
  name: string | null,
  allowPrefix: boolean,
  role: PatternRole = "any"
) {
  for (const pattern of patterns) {
    if (patternMatches(pattern, accessPath, name, allowPrefix, role)) {
      return pattern;
    }
  }

  return null;
}

/**
 * source 匹配：先整体匹配；整体不中时，敏感对象的后代字段也视为敏感
 * （例如 `document.location` 匹配 `document.location.href`）。
 *
 */
export function matchSourcePattern(
  spec: TaintSpec,
  accessPath: string | null,
  name: string | null
) {
  const direct = firstMatch(
    spec.sources,
    accessPath,
    name,
    spec.patternsArePrefixes,
    "source"
  );

  if (direct) {
    return direct;
  }

  if (!accessPath) {
    return null;
  }

  const segments = normalizeSegments(accessPath);

  for (let length = segments.length - 1; length >= 1; length--) {
    const prefixPath = segments.slice(0, length).join(".");
    const matched = firstMatch(spec.sources, prefixPath, null, false, "source");

    if (matched && matched.includes(".")) {
      return matched;
    }
  }

  return null;
}

/**
 * 一次调用点的 source / sink / sanitizer 匹配；op 与 legacy identity 共用。
 *
 */
export function taintPolicyOf(
  identity: {
    readonly accessPath: string | null;
    readonly name: string | null;
  },
  spec: TaintSpec
) {
  const { accessPath, name } = identity;

  const source = matchSourcePattern(spec, accessPath, name);
  const sink = firstMatch(
    spec.sinks,
    accessPath,
    name,
    spec.patternsArePrefixes,
    "sink"
  );
  const sanitizer = firstMatch(
    spec.sanitizers,
    accessPath,
    name,
    spec.patternsArePrefixes,
    "sanitizer"
  );
  const policy: TaintPolicy = {
    // A sanitizer must never hide a configured source or sink on the same call.
    sanitized: Boolean(sanitizer) && !source && !sink,
    source,
    sink,
    label: accessPath ?? name ?? "<call>",
    sourceLabel: accessPath ?? name,
  };

  return policy;
}

/**
 * 调用 / new 的被调身份（访问路径 + 静态名字）。
 *
 */
export function calleeIdentity(
  path: NodePath<CallNode> | null | undefined,
  table: BindingTable
) {
  if (!path?.node) {
    return { accessPath: null, name: null };
  }

  const callee = calleeIdentityOf(path.node, path, table);

  return { accessPath: callee.accessPath, name: callee.patternName };
}
