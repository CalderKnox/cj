import { createHash } from "node:crypto";

import { parse } from "@babel/parser";
import * as t from "@babel/types";

/** 允许清单：只有这些 helper 可以被删除。 */
export const ALLOWED_HELPERS = Object.freeze([
  "__awaiter",
  "__generator",
  "__assign",
  "__rest",
  "__spreadArray",
  "__read",
  "__extends",
]);

/**
 * 已知 emitter 形态（TypeScript target ES5）。
 *
 * 值是 `var __x = <source>;` 的右侧表达式。`__extends` 使用 TS 的 IIFE 包装；
 * 其余使用 `(this && this.__x) || function ...` 包装。这些源码只用于在模块
 * 加载时生成结构指纹，不会被求值。
 */
export const HELPER_SOURCES: Readonly<Record<string, string>> = Object.freeze({
  __awaiter: `(this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
}`,
  __generator: `(this && this.__generator) || function (thisArg, body) {
    var _ = { label: 0, sent: function() { if (t[0] & 1) throw t[1]; return t[1]; }, trys: [], ops: [] }, f, y, t, g;
    return g = { next: verb(0), "throw": verb(1), "return": verb(2) }, typeof Symbol === "function" && (g[Symbol.iterator] = function() { return this; }), g;
    function verb(n) { return function (v) { return step([n, v]); }; }
    function step(op) {
        if (f) throw new TypeError("Generator is already executing.");
        while (g && (g = 0, op[0] && (_ = 0)), _) try {
            if (f = 1, y && (t = op[0] & 2 ? y["return"] : op[0] ? y["throw"] || ((t = y["return"]) && t.call(y), 0) : y.next) && !(t = t.call(y, op[1])).done) return t;
            if (y = 0, t) op = [op[0] & 2, t.value];
            switch (op[0]) {
                case 0: case 1: t = op; break;
                case 4: _.label++; return { value: op[1], done: false };
                case 5: _.label++; y = op[1]; op = [0]; continue;
                case 7: op = _.ops.pop(); _.trys.pop(); continue;
                default:
                    if (!(t = _.trys, t = t.length > 0 && t[t.length - 1]) && (op[0] === 6 || op[0] === 2)) { _ = 0; continue; }
                    if (op[0] === 3 && (!t || (op[1] > t[0] && op[1] < t[3]))) { _.label = op[1]; break; }
                    if (op[0] === 6 && _.label < t[1]) { _.label = t[1]; t = op; break; }
                    if (t && _.label < t[2]) { _.label = t[2]; _.ops.push(op); break; }
                    if (t[2]) _.ops.pop();
                    _.trys.pop(); continue;
            }
            op = body.call(thisArg, _);
        } catch (e) { op = [6, e]; y = 0; } finally { f = t = 0; }
        if (op[0] & 5) throw op[1]; return { value: op[0] ? op[1] : void 0, done: true };
    }
}`,
  __assign: `(this && this.__assign) || function () {
    __assign = Object.assign || function(t) {
        for (var s, i = 1, n = arguments.length; i < n; i++) {
            s = arguments[i];
            for (var p in s) if (Object.prototype.hasOwnProperty.call(s, p))
                t[p] = s[p];
        }
        return t;
    };
    return __assign.apply(this, arguments);
}`,
  __rest: `(this && this.__rest) || function (s, e) {
    var t = {};
    for (var p in s) if (Object.prototype.hasOwnProperty.call(s, p) && e.indexOf(p) < 0)
        t[p] = s[p];
    if (s != null && typeof Object.getOwnPropertySymbols === "function")
        for (var i = 0, p = Object.getOwnPropertySymbols(s); i < p.length; i++) {
            if (e.indexOf(p[i]) < 0 && Object.prototype.propertyIsEnumerable.call(s, p[i]))
                t[p[i]] = s[p[i]];
        }
    return t;
}`,
  __spreadArray: `(this && this.__spreadArray) || function (to, from, pack) {
    if (pack || arguments.length === 2) for (var i = 0, l = from.length, ar; i < l; i++) {
        if (ar || !(i in from)) {
            if (!ar) ar = Array.prototype.slice.call(from, 0, i);
            ar[i] = from[i];
        }
    }
    return to.concat(ar || Array.prototype.slice.call(from));
}`,
  __read: `(this && this.__read) || function (o, n) {
    var m = typeof Symbol === "function" && o[Symbol.iterator];
    if (!m) return o;
    var i = m.call(o), r, ar = [], e;
    try {
        while ((n === void 0 || n-- > 0) && !(r = i.next()).done) ar.push(r.value);
    }
    catch (error) { e = { error: error }; }
    finally {
        try { if (r && !r.done && (m = i["return"])) m.call(i); }
        finally { if (e) throw e.error; }
    }
    return ar;
}`,
  __extends: `(this && this.__extends) || (function () {
    var extendStatics = function (d, b) {
        extendStatics = Object.setPrototypeOf ||
            ({ __proto__: [] } instanceof Array && function (d, b) { d.__proto__ = b; }) ||
            function (d, b) { for (var p in b) if (Object.prototype.hasOwnProperty.call(b, p)) d[p] = b[p]; };
        return extendStatics(d, b);
    };
    return function (d, b) {
        if (typeof b !== "function" && b !== null)
            throw new TypeError("Class extends value " + String(b) + " is not a constructor or null");
        extendStatics(d, b);
        function __() { this.constructor = d; }
        d.prototype = b === null ? Object.create(b) : (__.prototype = b.prototype, new __());
    };
})()`,
});

/** 指纹时丢弃的 trivia / 位置字段；结构字段全部保留。 */
const TRIVIA_KEYS = new Set([
  "start",
  "end",
  "loc",
  "range",
  "extra",
  "comments",
  "leadingComments",
  "trailingComments",
  "innerComments",
  "tokens",
  "errors",
  "_blockHoist",
  "pure",
]);

const FUNCTION_TYPES = new Set(["FunctionDeclaration", "FunctionExpression"]);

const IDENTIFIER_NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

type FingerprintScalar = string | number | boolean | null;

type FingerprintValue =
  | FingerprintScalar
  | FingerprintValue[]
  | FingerprintNode;

interface FingerprintNode {
  [key: string]: FingerprintValue | undefined;
  type?: string;
  computed?: boolean;
  property?: FingerprintNode;
  key?: FingerprintNode;
  name?: string;
}

const normalizeForFingerprint: (
  node: FingerprintValue | t.Node
) => FingerprintValue = (node) => {
  if (isFingerprintArray(node)) {
    return node.map((item) => normalizeForFingerprint(item));
  }

  if (node === null || typeof node !== "object") {
    return node;
  }

  // SAFETY: AST nodes and their sub-values are plain enumerable objects;
  // normalization only reads own keys and never invokes accessors.
  const record = node as FingerprintNode;
  const isFunction = FUNCTION_TYPES.has(record.type ?? "");
  const out: FingerprintNode = {};

  for (const key of Object.keys(record).sort()) {
    if (TRIVIA_KEYS.has(key)) {
      continue;
    }

    // 函数名 / 声明 vs 表达式不影响 helper 形态；统一为 "Function"。
    if (isFunction && key === "id") {
      continue;
    }

    const value = record[key];

    if (value === undefined) {
      continue;
    }

    out[key] = normalizeForFingerprint(value);
  }

  if (isFunction) {
    out.type = "Function";
  }

  canonicalizeStaticKeys(out);

  return out;
};

/** 允许 helper 的规范化结构指纹；模块加载时由 `HELPER_SOURCES` 生成。 */
export const HELPER_FINGERPRINTS = buildFingerprints();

/* -------------------------------------------------------------------------- *
 * Profile extraction & fingerprint
 * -------------------------------------------------------------------------- */

interface ExtractionCandidate {
  readonly sourceText?: string | null;
  readonly node: t.VariableDeclarator | t.FunctionDeclaration;
  readonly declarationKind: "declarator" | "function";
}

type Extraction =
  | {
      readonly ok: true;
      readonly fnNode: t.Function;
      readonly wrapped: boolean;
    }
  | { readonly ok: false; readonly reason: string };

/** 从候选声明中提取 helper 函数值；优先使用源码切片，失败时退回 AST。 */
export function extractCandidateFunction(
  candidate: ExtractionCandidate,
  name: string
) {
  // 生产固定点里 TS pre-pass 排在 `buildPlugins()` 之后，AST 已被
  // `resolveMemberAccess` / `normalizeSingleBindings` / `splitSequences` 等
  // 语义保持变换改写。若直接对改写后的 AST 取指纹，canonical emitter 形态
  // 会被误判为 mismatch。
  //
  // 原始节点仍保留本轮输入的 `start`/`end` 位置，因此优先从
  // `state.file.code` 切片并重新解析，得到**变换前**的 helper 形态；只有在
  // 源文本/位置不可用时才退回 AST 指纹（fail-closed：源切片解析失败不退回，
  // 避免规范化后的改写形态恰好命中）。
  const sourced = extractCandidateFromSource(candidate, name);

  if (sourced) {
    return sourced;
  }

  return extractFromAst(candidate, name);
}

function extractCandidateFromSource(
  candidate: ExtractionCandidate,
  name: string
) {
  const { sourceText, node, declarationKind } = candidate;

  if (typeof sourceText !== "string") {
    return null;
  }

  const start = node.start;
  const end = node.end;

  if (
    typeof start !== "number" ||
    typeof end !== "number" ||
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end > sourceText.length ||
    end <= start
  ) {
    return null;
  }

  const slice = sourceText.slice(start, end);

  if (slice.length === 0) {
    return null;
  }

  try {
    if (declarationKind === "function") {
      const ast = parse(slice, { sourceType: "script" });
      const declaration = ast.program.body[0];

      if (
        !t.isFunctionDeclaration(declaration) ||
        declaration.id?.name !== name
      ) {
        const mismatch: Extraction = {
          ok: false,
          reason: "source-shape-mismatch",
        };

        return mismatch;
      }

      const accepted: Extraction = {
        ok: true,
        fnNode: declaration,
        wrapped: false,
      };

      return accepted;
    }

    const ast = parse(`var ${slice};`, { sourceType: "script" });
    const declaration = ast.program.body[0];

    if (
      !t.isVariableDeclaration(declaration) ||
      declaration.declarations.length !== 1
    ) {
      const mismatch: Extraction = {
        ok: false,
        reason: "source-shape-mismatch",
      };

      return mismatch;
    }

    const declarator = declaration.declarations[0];

    if (!declarator || !t.isIdentifier(declarator.id, { name })) {
      const mismatch: Extraction = {
        ok: false,
        reason: "source-shape-mismatch",
      };

      return mismatch;
    }

    return extractFromInit(declarator.init, name);
  } catch {
    const parseError: Extraction = {
      ok: false,
      reason: "source-parse-error",
    };

    return parseError;
  }
}

function extractFromAst(candidate: ExtractionCandidate, name: string) {
  const { node, declarationKind } = candidate;

  if (declarationKind === "function") {
    if (!t.isFunctionDeclaration(node)) {
      const mismatch: Extraction = {
        ok: false,
        reason: "source-shape-mismatch",
      };

      return mismatch;
    }

    const accepted: Extraction = { ok: true, fnNode: node, wrapped: false };

    return accepted;
  }

  if (!t.isVariableDeclarator(node)) {
    const mismatch: Extraction = {
      ok: false,
      reason: "source-shape-mismatch",
    };

    return mismatch;
  }

  return extractFromInit(node.init, name);
}

function extractFromInit(init: t.Node | null | undefined, name: string) {
  if (!init) {
    const missing: Extraction = {
      ok: false,
      reason: "missing-initializer",
    };

    return missing;
  }

  if (t.isFunctionExpression(init)) {
    const accepted: Extraction = { ok: true, fnNode: init, wrapped: false };

    return accepted;
  }

  if (!t.isLogicalExpression(init) || init.operator !== "||") {
    const unsupported: Extraction = {
      ok: false,
      reason: "unsupported-initializer",
    };

    return unsupported;
  }

  if (!isSelfReadGuard(init.left, name)) {
    const unsupported: Extraction = {
      ok: false,
      reason: "unsupported-self-guard",
    };

    return unsupported;
  }

  const fnNode = unwrapHelperValue(init.right);

  if (!fnNode) {
    const unsupported: Extraction = {
      ok: false,
      reason: "unsupported-wrapper",
    };

    return unsupported;
  }

  const wrapped: Extraction = { ok: true, fnNode, wrapped: true };

  return wrapped;
}

function isSelfReadGuard(node: t.Node | null | undefined, name: string) {
  return Boolean(
    node &&
    t.isLogicalExpression(node, { operator: "&&" }) &&
    t.isThisExpression(node.left) &&
    t.isMemberExpression(node.right) &&
    !node.right.computed &&
    t.isThisExpression(node.right.object) &&
    t.isIdentifier(node.right.property, { name })
  );
}

/**
 * 取包装右侧的 helper 函数值。
 *
 * - 普通 `|| function ...`：函数表达式本身；
 * - `__extends` 的 `|| (function () { var extendStatics = ...; return function
 *   (d, b) { ... }; })()`：**整个 IIFE 函数体**。
 *
 * 这里刻意不把 IIFE 内层返回的函数拆出来单独指纹：`extendStatics` 等闭包
 * 变量同样决定 helper 行为，只哈希内层函数会漏掉对闭包体的改写。
 */
function unwrapHelperValue(node: t.Node | null | undefined) {
  if (t.isFunctionExpression(node)) {
    return node;
  }

  if (
    t.isCallExpression(node) &&
    node.arguments.length === 0 &&
    t.isFunctionExpression(node.callee) &&
    t.isBlockStatement(node.callee.body)
  ) {
    return node.callee;
  }

  return null;
}

/** 计算 helper 函数值的规范化结构指纹。 */
export function fingerprintFunction(fnNode: t.Function) {
  return hashStructure(normalizeForFingerprint(fnNode));
}

function isFingerprintArray(
  value: FingerprintValue | t.Node
): value is FingerprintValue[] {
  return Array.isArray(value);
}

/**
 * 把静态字符串键统一成标识符形态，使 `a["throw"]` 与 `a.throw`、`{ "throw": 1 }`
 * 与 `{ throw: 1 }` 得到同一指纹。
 *
 * 生产固定点中 `resolveMemberAccess` 会在 TS pre-pass 之前做同样的归一化；
 * 这里对两侧同时归一化，保证 canonical 源与流水线输出可比较。`__proto__`
 * 作为对象字面量键必须保留 computed / non-computed 的区别，不做归一化。
 */
function canonicalizeStaticKeys(node: FingerprintNode) {
  const nodeType = node.type;
  const property = node.property;
  const propertyValue = property?.value;

  if (
    (nodeType === "MemberExpression" ||
      nodeType === "OptionalMemberExpression") &&
    node.computed === true &&
    property?.type === "StringLiteral" &&
    typeof propertyValue === "string" &&
    IDENTIFIER_NAME.test(propertyValue)
  ) {
    node.property = { type: "Identifier", name: propertyValue };
    node.computed = false;

    return;
  }

  const key = node.key;
  const keyValue = key?.value;

  if (
    (nodeType === "ObjectProperty" || nodeType === "ObjectMethod") &&
    key?.type === "StringLiteral" &&
    typeof keyValue === "string" &&
    keyValue !== "__proto__" &&
    IDENTIFIER_NAME.test(keyValue)
  ) {
    node.key = { type: "Identifier", name: keyValue };
    node.computed = false;
  }
}

/** 与 `engine/hash.js` 的 canonical JSON 同语义；transformer 层不得导入 engine。 */
function hashStructure(value: FingerprintValue) {
  return createHash("sha256")
    .update(canonicalJson(value), "utf-8")
    .digest("hex");
}

function canonicalJson(value: FingerprintValue): string {
  if (isFingerprintArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }

  if (value !== null && typeof value === "object") {
    const entries = Object.keys(value)
      .sort()
      .map((key) => {
        const entry = value[key];

        return entry === undefined
          ? null
          : `${JSON.stringify(key)}:${canonicalJson(entry)}`;
      })
      .filter((entry): entry is string => entry !== null);

    return `{${entries.join(",")}}`;
  }

  const serialized = JSON.stringify(value);

  return serialized === undefined ? "null" : serialized;
}

function buildFingerprints() {
  const fingerprints = new Map<string, Set<string>>();

  for (const name of ALLOWED_HELPERS) {
    const source = HELPER_SOURCES[name];
    const ast = parse(`var ${name} = ${source};`, { sourceType: "script" });
    const first = ast.program.body[0];

    if (!t.isVariableDeclaration(first)) {
      throw new Error(`canonical TypeScript helper form failed: ${name}`);
    }

    const declarator = first.declarations[0];

    if (!declarator) {
      throw new Error(`canonical TypeScript helper form failed: ${name}`);
    }

    const candidate: ExtractionCandidate = {
      node: declarator,
      declarationKind: "declarator",
    };
    const extraction = extractCandidateFunction(candidate, name);

    if (!extraction.ok) {
      throw new Error(
        `canonical TypeScript helper form failed to parse: ${name}`
      );
    }

    fingerprints.set(name, new Set([fingerprintFunction(extraction.fnNode)]));
  }

  return fingerprints;
}
