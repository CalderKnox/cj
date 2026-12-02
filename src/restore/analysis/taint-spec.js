import * as t from "@babel/types";

import { accessPathOf } from "./references.js";

/**
 * 污点配置与模式匹配。
 *
 * MECE 定位：本模块只负责“什么算 source / sink / sanitizer”以及访问路径
 * 与模式的确定性匹配，不传播污点、不做过程间分析。
 *
 * @typedef {{
 *   sources: string[],
 *   sinks: string[],
 *   sanitizers: string[],
 *   patternsArePrefixes: boolean,
 * }} TaintSpec
 */

export const DEFAULT_SOURCES = [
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

export const DEFAULT_SINKS = [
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

export const DEFAULT_SANITIZERS = [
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
export const SINK_ARGUMENTS = new Map([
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
export const WRITE_ONLY_SINKS = new Set(["innerHTML", "outerHTML"]);

export const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ObjectMethod",
  "ClassMethod",
  "ClassPrivateMethod",
]);

export const CLASS_TYPES = new Set(["ClassDeclaration", "ClassExpression"]);

/**
 * 归一化污点配置。
 *
 * 模式语法：点分访问路径，`*` 匹配单个段；不含点的模式匹配任意段的
 * 标识符 / 调用名（例如 `eval`、`URLSearchParams`）。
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
 * @param {{
 *   sources?: string[] | Set<string>,
 *   sinks?: string[] | Set<string>,
 *   sanitizers?: string[] | Set<string>,
 *   patternsArePrefixes?: boolean,
 * }} [options]
 * @returns {TaintSpec}
 */
export function createTaintSpec(options = {}) {
  return {
    sources: normalizePatterns(options.sources, DEFAULT_SOURCES),
    sinks: normalizePatterns(options.sinks, DEFAULT_SINKS),
    sanitizers: normalizePatterns(options.sanitizers, DEFAULT_SANITIZERS),
    patternsArePrefixes: Boolean(options.patternsArePrefixes ?? false),
  };
}

function normalizePatterns(value, fallback) {
  if (value == null) {
    return [...fallback];
  }

  if (value instanceof Set) {
    return [...value].map(String);
  }

  if (Array.isArray(value)) {
    return value.map(String);
  }

  return [...fallback];
}

/** 去掉 `global:` 前缀与 `#bN` 绑定后缀，得到用于匹配的段数组。 */
function normalizeSegments(accessPath) {
  let path = accessPath;

  if (path.startsWith("global:")) {
    path = path.slice("global:".length);
  }

  return path.split(".").map((segment) => segment.replace(/#b\d+$/, ""));
}

function segmentsMatch(patternSegments, pathSegments) {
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

/**
 * 单模式匹配。不含点的模式按名字 / 任意段匹配；含点的模式按段匹配，
 * `allowPrefix` 为真时也接受前缀匹配。
 *
 * @param {string} pattern
 * @param {string | null} accessPath
 * @param {string | null} name
 * @param {boolean} allowPrefix
 * @returns {boolean}
 */
export function patternMatches(pattern, accessPath, name, allowPrefix) {
  if (!pattern.includes(".")) {
    if (name === pattern) {
      return true;
    }

    if (!accessPath) {
      return false;
    }

    return normalizeSegments(accessPath).includes(pattern);
  }

  if (!accessPath) {
    return false;
  }

  const segments = normalizeSegments(accessPath);
  const patternSegments = pattern.split(".");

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
 * @param {string[]} patterns
 * @param {string | null} accessPath
 * @param {string | null} name
 * @param {boolean} allowPrefix
 * @returns {string | null}
 */
export function firstMatch(patterns, accessPath, name, allowPrefix) {
  for (const pattern of patterns) {
    if (patternMatches(pattern, accessPath, name, allowPrefix)) {
      return pattern;
    }
  }

  return null;
}

/**
 * source 匹配：先整体匹配；整体不中时，敏感对象的后代字段也视为敏感
 * （例如 `document.location` 匹配 `document.location.href`）。
 *
 * @param {TaintSpec} spec
 * @param {string | null} accessPath
 * @param {string | null} name
 * @returns {string | null}
 */
export function matchSourcePattern(spec, accessPath, name) {
  const direct = firstMatch(
    spec.sources,
    accessPath,
    name,
    spec.patternsArePrefixes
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
    const matched = firstMatch(spec.sources, prefixPath, null, false);

    if (matched && matched.includes(".")) {
      return matched;
    }
  }

  return null;
}

function staticPropertyName(node) {
  const property = node?.property;

  if (!property) {
    return null;
  }

  if (!node.computed && t.isIdentifier(property)) {
    return property.name;
  }

  if (node.computed && t.isStringLiteral(property)) {
    return property.value;
  }

  if (node.computed && t.isNumericLiteral(property)) {
    return String(property.value);
  }

  return null;
}

/**
 * 解析调用 / new 的被调身份（访问路径 + 静态名字）。
 *
 * @param {import("@babel/traverse").NodePath | null} path
 * @param {object} table
 * @returns {{ accessPath: string | null, name: string | null }}
 */
export function calleeIdentity(path, table) {
  const node = path?.node ?? null;

  if (!node) {
    return { accessPath: null, name: null };
  }

  if (t.isIdentifier(node)) {
    return { accessPath: accessPathOf(path, table), name: node.name };
  }

  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    return {
      accessPath: accessPathOf(path, table),
      name: staticPropertyName(node),
    };
  }

  return { accessPath: null, name: null };
}
