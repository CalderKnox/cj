import { createHash } from "node:crypto";

import { parse } from "@babel/parser";
import * as t from "@babel/types";

import { staticMemberName } from "../../../utils/globals-dynamic-code.js";
import {
  collectGlobalMemberWrites,
  dynamicScopeReason,
} from "../../../utils/globals.js";
import { isAlive } from "../../../utils/path.js";
import { createStats, recordDecision } from "../../model/stats.js";
import { decisionPath } from "../analysis/indirect-shared.js";
import { removalPromotesDirective } from "../statement/directive.js";
import {
  isStatementListParent,
  removeStatementOrEmpty,
} from "../statement/statement.js";

/**
 * TypeScript helper recovery（P3-I，受限子集，暂未注册到 `rebuild.js`）。
 *
 * 目标：识别 TypeScript 发射器生成的运行时 helper，并在**可证明安全**时把它
 * 从函数 / IIFE 作用域中删除（消除脚手架）。本 pass 刻意不实现 helper 调用点
 * 的语法级还原（async/await、class、对象 rest、数组 spread 等）：
 * - 调用点还原由 P3-G（async）、P3-H（class）、P3-F（syntax）负责；
 * - 本 pass 只做“调用点被还原后，helper 已无引用”这一条干净路径；
 * - 任何仍然存在的引用（调用、别名、导出、动态访问）都 fail-closed 拒绝，
 *   不猜测、不内联、不静默跳过。
 *
 * 允许清单（与计划 §0.2 / A3 §4.7 一致）：
 *   `__awaiter` / `__generator` / `__assign` / `__rest` / `__spreadArray` /
 *   `__read` / `__extends`。
 *
 * 明确排除：`__decorate` / `__param` / `__metadata` / `__importStar` /
 * `__importDefault`，以及任何未知 / 变体 helper（如 `__assign2`）。
 *
 * 安全论证（全部满足才删除）：
 * 1. **形态**：helper 的函数值必须与已知 emitter 形态的规范化结构指纹一致
 *    （`HELPER_SOURCES` 中内置的 TS ES5 emit 形态）。指纹只保留结构字段，
 *    丢弃位置 / 注释 / 原始字面量等 trivia，因此格式差异不影响识别；任何
 *    函数体改写都会改变指纹并被拒绝。生产固定点中本 pass 排在
 *    `buildPlugins()` 之后，AST 已被计算键归一化、声明拆分、序列拆分等
 *    语义保持变换改写；因此优先用原始节点的 `start`/`end` 从本轮输入源码
 *    切片重新解析出**变换前**形态，源切片不可用时才退回 AST 指纹，并把
 *    静态字符串成员键 / 对象键统一成标识符形态（`a["throw"]` ≡ `a.throw`）。
 * 2. **绑定**：声明必须拥有该绑定；不得有外部重复声明 / 写入（重绑定）。
 * 3. **作用域**：`var` / `function` 在 Program 顶层会创建全局自有可枚举属性，
 *    删除会改变快照观测面，因此**顶层 helper 一律拒绝**。只有函数 / IIFE
 *    作用域内的 helper 可以删除。未来若要支持顶层删除，必须依赖 P3-A 的
 *    内部绑定契约 + 观测豁免，本 pass 不实现。
 * 4. **引用**：删除前要求零外部引用。任何外部引用按类别拒绝：直接调用
 *    （`helper-called`）、别名 / 值逃逸（`aliased`）、外部写入（`rebound`）、
 *    导出（`exported`）。
 * 5. **动态访问**：直接 `eval` / `with` 会让按名字解析不可判定；`globalThis`
 *    / `window` 等对象上的同名成员访问或写入会把 helper 的名字暴露到绑定外。
 *    两者都拒绝。
 * 6. **初始化器副作用**：裸函数表达式 / 函数声明只创建函数值，无副作用；
 *    TS 标准的 `(this && this.__x) || function ...` 包装包含一次 `this.__x`
 *    读取。只有包装位于**直接调用的 IIFE** 内、且程序没有对该属性做可观测
 *    写入时才接受，避免删除 getter / 全局写入带来的可观测差异。
 * 7. **directive 保护**：删除整条声明可能把后续字符串提升为 directive，
 *    与 `deadBindings` 使用同一守卫（`removalPromotesDirective`）。
 *
 * 每个候选（允许、排除、未知变体）都写入一条 A0 纯 JSON 裁决；`check` 是
 * 守卫族，`code` 是稳定的具体原因码。裁决不参与放行判断。
 */

export const TYPESCRIPT_HELPERS_PASS = "typescriptHelpers";

const KIND = "remove-helper";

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

/** 明确排除：装饰器 / metadata / ESM interop 依赖宿主语义。 */
export const EXCLUDED_HELPERS = Object.freeze([
  "__decorate",
  "__param",
  "__metadata",
  "__importStar",
  "__importDefault",
]);

const EXCLUDED_SET = new Set(EXCLUDED_HELPERS);
const KNOWN_SET = new Set([...ALLOWED_HELPERS, ...EXCLUDED_HELPERS]);

/** 变体识别用的基名；后缀必须是数字或 `_` 分隔，避免误伤 `__readline`。 */
const VARIANT_BASES = Object.freeze(
  [...KNOWN_SET].map((name) => name.slice(2))
);

/** 稳定的守卫族 / 原因码。 */
export const HELPER_CHECKS = Object.freeze({
  canonicalProfile: "canonical-emitter-profile",
  allowlist: "helper-allowlist",
  scope: "function-scope",
  emitterProfile: "emitter-profile",
  immutableBinding: "immutable-binding",
  noAlias: "no-alias",
  notExported: "not-exported",
  noDynamicAccess: "no-dynamic-access",
  noDynamicScope: "dynamic-scope-clean",
  unreferenced: "unreferenced-helper",
  observableInitializer: "observable-initializer",
  directivePrologue: "directive-prologue",
  supportedPosition: "supported-position",
});

export const HELPER_CODES = Object.freeze({
  removed: "helper-removed",
  excludedHelper: "excluded-helper",
  unknownHelper: "unknown-variant",
  topLevelScope: "top-level-scope",
  profileMismatch: "profile-mismatch",
  rebound: "rebound",
  duplicateDeclaration: "duplicate-declaration",
  missingBinding: "missing-binding",
  aliased: "aliased",
  helperCalled: "helper-called",
  exported: "exported",
  dynamicAccess: "dynamic-access",
  dynamicGlobalWrite: "global-write",
  dynamicScope: "dynamic-scope",
  thisReadUnguarded: "this-read-unguarded",
  directivePromotion: "directive-promotion",
  unsupportedPosition: "unsupported-position",
});

/**
 * 已知 emitter 形态（TypeScript target ES5）。
 *
 * 值是 `var __x = <source>;` 的右侧表达式。`__extends` 使用 TS 的 IIFE 包装；
 * 其余使用 `(this && this.__x) || function ...` 包装。这些源码只用于在模块
 * 加载时生成结构指纹，不会被求值。
 */
export const HELPER_SOURCES = Object.freeze({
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

/** 允许 helper 的规范化结构指纹；模块加载时由 `HELPER_SOURCES` 生成。 */
export const HELPER_FINGERPRINTS = buildFingerprints();

/**
 * 构造 TS helper recovery pass。
 *
 * @param {{
 *   stats?: ReturnType<typeof createStats>,
 *   sourceHash?: string,
 * }} [options]
 * @returns {{
 *   name: string,
 *   visitor: { Program: { exit(programPath: import("@babel/traverse").NodePath): void } },
 * }}
 */
export function typeScriptHelpersPass({ stats, sourceHash } = {}) {
  const decisionStats = stats ?? createStats();

  return {
    name: "remove-typescript-helpers",
    visitor: {
      Program: {
        exit(programPath, state) {
          runTypeScriptHelpersPass(programPath, decisionStats, {
            sourceHash,
            sourceText: state?.file?.code ?? null,
          });
        },
      },
    },
  };
}

/**
 * 在给定 Program 路径上运行 pass。拆分出来便于直接测试。
 *
 * @param {import("@babel/traverse").NodePath} programPath
 * @param {ReturnType<typeof createStats>} [stats]
 * @param {{ sourceHash?: string, sourceText?: string | null }} [options]
 * @returns {{ candidates: number, accepted: number, rejected: number } | null}
 */
export function runTypeScriptHelpersPass(programPath, stats, options = {}) {
  if (!programPath?.node) {
    return null;
  }

  const decisionStats = stats ?? createStats();
  const sourceText =
    typeof options.sourceText === "string" ? options.sourceText : null;
  const candidates = collectCandidates(programPath, sourceText);

  if (candidates.length === 0) {
    return { candidates: 0, accepted: 0, rejected: 0 };
  }

  // 全程序分析只做一次；候选很少，避免每个候选重复遍历。
  const dynamicReason = dynamicScopeReason(programPath);
  const memberWrites = collectGlobalMemberWrites(programPath);
  const exportedNames = collectExportedNames(programPath);
  const memberAccesses = collectMemberAccesses(programPath, KNOWN_SET);

  let accepted = 0;
  let rejected = 0;

  for (const candidate of candidates) {
    if (!isAlive(candidate.path)) {
      continue;
    }

    const outcome = evaluateCandidate(candidate, {
      dynamicReason,
      memberWrites,
      exportedNames,
      memberAccesses,
    });

    if (outcome.verdict === "accept") {
      applyRemoval(candidate);
      accepted += 1;
    } else {
      rejected += 1;
    }

    recordCandidateDecision(decisionStats, candidate, outcome);
  }

  return { candidates: candidates.length, accepted, rejected };
}

/* -------------------------------------------------------------------------- *
 * Candidate collection
 * -------------------------------------------------------------------------- */

function collectCandidates(programPath, sourceText = null) {
  const candidates = [];
  let ordinal = 0;

  programPath.traverse({
    VariableDeclarator(path) {
      if (!t.isIdentifier(path.node.id)) {
        return;
      }

      const name = path.node.id.name;

      if (!isHelperName(name)) {
        return;
      }

      candidates.push(
        makeCandidate(path, ordinal, name, "declarator", sourceText)
      );
      ordinal += 1;
    },
    FunctionDeclaration(path) {
      const name = path.node.id?.name;

      if (!name || !isHelperName(name)) {
        return;
      }

      candidates.push(
        makeCandidate(path, ordinal, name, "function", sourceText)
      );
      ordinal += 1;
    },
  });

  return candidates;
}

function makeCandidate(path, ordinal, name, declarationKind, sourceText) {
  const { node } = path;
  const hasSpan = Number.isInteger(node?.start) && Number.isInteger(node?.end);

  return {
    path,
    node,
    name,
    declarationKind,
    sourceText,
    nodeType: node.type,
    start: hasSpan ? node.start : null,
    end: hasSpan ? node.end : null,
    ordinal,
    fallbackPath: decisionPath(path),
  };
}

function isHelperName(name) {
  return (
    typeof name === "string" &&
    (KNOWN_SET.has(name) || isVariantHelperName(name))
  );
}

function isVariantHelperName(name) {
  if (typeof name !== "string" || !name.startsWith("__")) {
    return false;
  }

  const suffix = name.slice(2);

  for (const base of VARIANT_BASES) {
    if (!suffix.startsWith(base)) {
      continue;
    }

    const rest = suffix.slice(base.length);

    if (rest.length === 0) {
      continue;
    }

    if (/^[0-9]+$/.test(rest) || /^_[A-Za-z0-9_]+$/.test(rest)) {
      return true;
    }
  }

  return false;
}

/* -------------------------------------------------------------------------- *
 * Candidate evaluation
 * -------------------------------------------------------------------------- */

function evaluateCandidate(candidate, context) {
  const { name } = candidate;

  // 1. allowlist / 排除清单。
  if (EXCLUDED_SET.has(name)) {
    return reject(HELPER_CHECKS.allowlist, HELPER_CODES.excludedHelper, {
      helper: name,
      category: "excluded",
    });
  }

  if (isVariantHelperName(name)) {
    return reject(HELPER_CHECKS.allowlist, HELPER_CODES.unknownHelper, {
      helper: name,
      category: "unknown",
    });
  }

  // 2. 顶层删除会改变全局属性面；导出优先级更高，便于区分守卫。
  if (context.exportedNames.has(name) || isDirectlyExported(candidate.path)) {
    return reject(HELPER_CHECKS.notExported, HELPER_CODES.exported, {
      helper: name,
    });
  }

  if (candidate.path.getFunctionParent() === null) {
    return reject(HELPER_CHECKS.scope, HELPER_CODES.topLevelScope, {
      helper: name,
    });
  }

  // 3. 形态：只接受已知 emitter 函数值。
  const extraction = extractCandidateFunction(candidate, name);

  if (!extraction.ok) {
    return reject(HELPER_CHECKS.emitterProfile, HELPER_CODES.profileMismatch, {
      helper: name,
      reason: extraction.reason,
    });
  }

  const profileHash = fingerprintFunction(extraction.fnNode);
  const known = HELPER_FINGERPRINTS.get(name);

  if (!known || !known.has(profileHash)) {
    return reject(
      HELPER_CHECKS.emitterProfile,
      HELPER_CODES.profileMismatch,
      { helper: name, profile: profileHash },
      profileHash
    );
  }

  // 4. 初始化器副作用：包装形态的 `this.__x` 读取必须位于直接调用的 IIFE。
  if (extraction.wrapped) {
    const fnParent = candidate.path.getFunctionParent();

    if (!isDirectIifeFunction(fnParent)) {
      return reject(
        HELPER_CHECKS.observableInitializer,
        HELPER_CODES.thisReadUnguarded,
        { helper: name },
        profileHash
      );
    }

    if (context.memberWrites.has(name) || context.memberWrites.has("*")) {
      return reject(
        HELPER_CHECKS.noDynamicAccess,
        HELPER_CODES.dynamicGlobalWrite,
        { helper: name },
        profileHash
      );
    }
  }

  // 5. 动态作用域：直接 eval / with 可按名字访问局部绑定。
  if (context.dynamicReason) {
    return reject(
      HELPER_CHECKS.noDynamicScope,
      HELPER_CODES.dynamicScope,
      { helper: name, reason: context.dynamicReason },
      profileHash
    );
  }

  // 6. 绑定必须由当前声明拥有，且没有外部重绑定 / 重复声明。
  const bindingResult = resolveCandidateBinding(candidate);

  if (!bindingResult.ok) {
    return reject(
      HELPER_CHECKS.immutableBinding,
      bindingResult.code,
      { helper: name, reason: bindingResult.reason },
      profileHash
    );
  }

  const externalViolations = bindingResult.binding.constantViolations.filter(
    (path) => !isWithin(path, candidate.path)
  );

  if (externalViolations.length > 0) {
    return reject(
      HELPER_CHECKS.immutableBinding,
      HELPER_CODES.rebound,
      { helper: name, violations: externalViolations.length },
      profileHash
    );
  }

  // 7. 动态访问：绑定名被当作成员键读写，说明它逃出了词法绑定。
  const accesses = (context.memberAccesses.get(name) ?? []).filter(
    (path) => !isWithin(path, candidate.path)
  );

  if (accesses.length > 0) {
    return reject(
      HELPER_CHECKS.noDynamicAccess,
      HELPER_CODES.dynamicAccess,
      { helper: name, accesses: accesses.length },
      profileHash
    );
  }

  // 8. 引用：本 pass 不还原调用点，任何外部引用都拒绝。
  const externalReferences = bindingResult.binding.referencePaths.filter(
    (path) => !isWithin(path, candidate.path)
  );

  if (externalReferences.length > 0) {
    const classification = classifyReferences(externalReferences);

    return reject(
      classification.check,
      classification.code,
      { helper: name, references: externalReferences.length },
      profileHash
    );
  }

  // 9. 删除整条声明前保护 directive prologue。
  if (wouldPromoteDirective(candidate)) {
    return reject(
      HELPER_CHECKS.directivePrologue,
      HELPER_CODES.directivePromotion,
      { helper: name },
      profileHash
    );
  }

  // 10. 位置：只支持语句列表中的普通声明。
  if (!isRemovablePosition(candidate)) {
    return reject(
      HELPER_CHECKS.supportedPosition,
      HELPER_CODES.unsupportedPosition,
      { helper: name },
      profileHash
    );
  }

  return {
    verdict: "accept",
    check: HELPER_CHECKS.canonicalProfile,
    code: HELPER_CODES.removed,
    evidence: { helper: name, category: "allowed" },
    evidenceHash: `sha256:${profileHash}`,
  };
}

function reject(check, code, evidence, profileHash) {
  return {
    verdict: "reject",
    check,
    code,
    evidence,
    ...(profileHash ? { evidenceHash: `sha256:${profileHash}` } : {}),
  };
}

/* -------------------------------------------------------------------------- *
 * Profile extraction & fingerprint
 * -------------------------------------------------------------------------- */

function extractCandidateFunction(candidate, name) {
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

function extractCandidateFromSource(candidate, name) {
  const { sourceText, node, declarationKind } = candidate;

  if (typeof sourceText !== "string") {
    return null;
  }

  if (
    !Number.isInteger(node?.start) ||
    !Number.isInteger(node?.end) ||
    node.start < 0 ||
    node.end > sourceText.length ||
    node.end <= node.start
  ) {
    return null;
  }

  const slice = sourceText.slice(node.start, node.end);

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
        return { ok: false, reason: "source-shape-mismatch" };
      }

      return { ok: true, fnNode: declaration, wrapped: false };
    }

    const ast = parse(`var ${slice};`, { sourceType: "script" });
    const declaration = ast.program.body[0];

    if (
      !t.isVariableDeclaration(declaration) ||
      declaration.declarations.length !== 1
    ) {
      return { ok: false, reason: "source-shape-mismatch" };
    }

    const declarator = declaration.declarations[0];

    if (!t.isIdentifier(declarator.id, { name })) {
      return { ok: false, reason: "source-shape-mismatch" };
    }

    return extractFromInit(declarator.init, name);
  } catch {
    return { ok: false, reason: "source-parse-error" };
  }
}

function extractFromAst(candidate, name) {
  const { node, declarationKind } = candidate;

  if (declarationKind === "function") {
    return { ok: true, fnNode: node, wrapped: false };
  }

  return extractFromInit(node.init, name);
}

function extractFromInit(init, name) {
  if (!init) {
    return { ok: false, reason: "missing-initializer" };
  }

  if (t.isFunctionExpression(init)) {
    return { ok: true, fnNode: init, wrapped: false };
  }

  if (!t.isLogicalExpression(init) || init.operator !== "||") {
    return { ok: false, reason: "unsupported-initializer" };
  }

  if (!isSelfReadGuard(init.left, name)) {
    return { ok: false, reason: "unsupported-self-guard" };
  }

  const fnNode = unwrapHelperValue(init.right);

  if (!fnNode) {
    return { ok: false, reason: "unsupported-wrapper" };
  }

  return { ok: true, fnNode, wrapped: true };
}

function isSelfReadGuard(node, name) {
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
function unwrapHelperValue(node) {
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

function fingerprintFunction(fnNode) {
  return hashStructure(normalizeForFingerprint(fnNode));
}

function normalizeForFingerprint(node) {
  if (Array.isArray(node)) {
    return node.map((item) => normalizeForFingerprint(item));
  }

  if (!node || typeof node !== "object") {
    return node;
  }

  const isFunction = FUNCTION_TYPES.has(node.type);
  const out = {};

  for (const key of Object.keys(node).sort()) {
    if (TRIVIA_KEYS.has(key)) {
      continue;
    }

    // 函数名 / 声明 vs 表达式不影响 helper 形态；统一为 "Function"。
    if (isFunction && key === "id") {
      continue;
    }

    const value = node[key];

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
}

/**
 * 把静态字符串键统一成标识符形态，使 `a["throw"]` 与 `a.throw`、`{ "throw": 1 }`
 * 与 `{ throw: 1 }` 得到同一指纹。
 *
 * 生产固定点中 `resolveMemberAccess` 会在 TS pre-pass 之前做同样的归一化；
 * 这里对两侧同时归一化，保证 canonical 源与流水线输出可比较。`__proto__`
 * 作为对象字面量键必须保留 computed / non-computed 的区别，不做归一化。
 */
function canonicalizeStaticKeys(node) {
  if (
    (node.type === "MemberExpression" ||
      node.type === "OptionalMemberExpression") &&
    node.computed === true &&
    node.property?.type === "StringLiteral" &&
    IDENTIFIER_NAME.test(node.property.value)
  ) {
    node.property = { type: "Identifier", name: node.property.value };
    node.computed = false;

    return;
  }

  if (
    (node.type === "ObjectProperty" || node.type === "ObjectMethod") &&
    node.key?.type === "StringLiteral" &&
    node.key.value !== "__proto__" &&
    IDENTIFIER_NAME.test(node.key.value)
  ) {
    node.key = { type: "Identifier", name: node.key.value };
    node.computed = false;
  }
}

/** 与 `engine/hash.js` 的 canonical JSON 同语义；transformer 层不得导入 engine。 */
function hashStructure(value) {
  return createHash("sha256")
    .update(canonicalJson(value), "utf-8")
    .digest("hex");
}

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }

  if (value && typeof value === "object") {
    const entries = Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);

    return `{${entries.join(",")}}`;
  }

  return JSON.stringify(value);
}

function buildFingerprints() {
  const fingerprints = new Map();

  for (const name of ALLOWED_HELPERS) {
    const source = HELPER_SOURCES[name];
    const ast = parse(`var ${name} = ${source};`, { sourceType: "script" });
    const declarator = ast.program.body[0].declarations[0];
    const candidate = { node: declarator, declarationKind: "declarator" };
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

/* -------------------------------------------------------------------------- *
 * Binding / reference guards
 * -------------------------------------------------------------------------- */

function resolveCandidateBinding(candidate) {
  const { path, name } = candidate;
  const binding = path.scope.getBinding(name);

  if (!binding) {
    return {
      ok: false,
      code: HELPER_CODES.missingBinding,
      reason: "no-binding",
    };
  }

  if (binding.identifier !== path.node.id) {
    return {
      ok: false,
      code: HELPER_CODES.duplicateDeclaration,
      reason: "binding-owned-elsewhere",
    };
  }

  return { ok: true, binding };
}

function classifyReferences(referencePaths) {
  for (const reference of referencePaths) {
    if (isCjsExportReference(reference)) {
      return {
        check: HELPER_CHECKS.notExported,
        code: HELPER_CODES.exported,
      };
    }
  }

  for (const reference of referencePaths) {
    if (isCallCallee(reference)) {
      return {
        check: HELPER_CHECKS.unreferenced,
        code: HELPER_CODES.helperCalled,
      };
    }
  }

  for (const reference of referencePaths) {
    if (isWriteTarget(reference)) {
      return {
        check: HELPER_CHECKS.immutableBinding,
        code: HELPER_CODES.rebound,
      };
    }
  }

  return { check: HELPER_CHECKS.noAlias, code: HELPER_CODES.aliased };
}

function isCallCallee(reference) {
  const parent = reference.parentPath;
  const { node } = reference;

  if (!parent?.node) {
    return false;
  }

  return Boolean(
    (parent.isCallExpression() && parent.node.callee === node) ||
    (parent.isOptionalCallExpression?.() && parent.node.callee === node) ||
    (parent.isNewExpression?.() && parent.node.callee === node) ||
    (parent.isTaggedTemplateExpression?.() && parent.node.tag === node)
  );
}

function isWriteTarget(reference) {
  const parent = reference.parentPath;
  const { node } = reference;

  if (!parent?.node) {
    return false;
  }

  if (parent.isAssignmentExpression() && parent.node.left === node) {
    return true;
  }

  if (parent.isUpdateExpression() && parent.node.argument === node) {
    return true;
  }

  return Boolean(
    (parent.isForInStatement?.() || parent.isForOfStatement?.()) &&
    parent.node.left === node
  );
}

function isCjsExportReference(reference) {
  const parent = reference.parentPath;

  if (!parent?.node) {
    return false;
  }

  if (parent.isAssignmentExpression()) {
    return isCjsExportTarget(parent.node.left);
  }

  if (
    parent.isCallExpression() &&
    parent.node.callee?.type === "MemberExpression" &&
    staticMemberName(parent.node.callee) === "defineProperty"
  ) {
    return isCjsExportTarget(parent.node.arguments[0]);
  }

  return false;
}

function isCjsExportTarget(node) {
  if (!t.isMemberExpression(node)) {
    return false;
  }

  return Boolean(
    t.isIdentifier(node.object, { name: "exports" }) ||
    t.isIdentifier(node.object, { name: "module" })
  );
}

function collectExportedNames(programPath) {
  const names = new Set();

  programPath.traverse({
    ExportNamedDeclaration(path) {
      for (const specifier of path.node.specifiers) {
        const local = specifier.local?.name ?? specifier.exported?.name;

        if (local) {
          names.add(local);
        }
      }

      if (path.node.declaration) {
        for (const name of Object.keys(
          t.getBindingIdentifiers(path.node.declaration)
        )) {
          names.add(name);
        }
      }
    },
    ExportDefaultDeclaration(path) {
      if (t.isIdentifier(path.node.declaration)) {
        names.add(path.node.declaration.name);
      }
    },
  });

  return names;
}

function isDirectlyExported(path) {
  return Boolean(
    path.parentPath?.isExportNamedDeclaration?.() ||
    path.parentPath?.isExportDefaultDeclaration?.()
  );
}

function collectMemberAccesses(programPath, names) {
  const byName = new Map([...names].map((name) => [name, []]));

  programPath.traverse({
    "MemberExpression|OptionalMemberExpression"(path) {
      const property = memberAccessName(path.node);

      if (property && byName.has(property)) {
        byName.get(property).push(path);
      }
    },
  });

  return byName;
}

/** `a.name` / `a["name"]` / 可选链版本的静态属性名。 */
function memberAccessName(node) {
  if (
    !node ||
    (node.type !== "MemberExpression" &&
      node.type !== "OptionalMemberExpression")
  ) {
    return null;
  }

  if (!node.computed) {
    return t.isIdentifier(node.property) ? node.property.name : null;
  }

  return t.isStringLiteral(node.property) ? node.property.value : null;
}

function isDirectIifeFunction(functionPath) {
  if (!functionPath?.node || !t.isFunctionExpression(functionPath.node)) {
    return false;
  }

  const parent = functionPath.parentPath;

  return Boolean(
    parent?.isCallExpression?.() && parent.node.callee === functionPath.node
  );
}

function isWithin(path, ancestor) {
  return Boolean(
    path && (path === ancestor || isWithin(path.parentPath, ancestor))
  );
}

/* -------------------------------------------------------------------------- *
 * Removal
 * -------------------------------------------------------------------------- */

function wouldPromoteDirective(candidate) {
  const { path, declarationKind } = candidate;

  if (declarationKind === "function") {
    return removalPromotesDirective(path);
  }

  const declarationPath = path.parentPath;

  if (
    !declarationPath?.isVariableDeclaration?.() ||
    declarationPath.node.declarations.length !== 1
  ) {
    return false;
  }

  return removalPromotesDirective(declarationPath);
}

function isRemovablePosition(candidate) {
  const { path, declarationKind } = candidate;

  if (declarationKind === "function") {
    return isStatementListParent(path.parentPath);
  }

  const declarationPath = path.parentPath;

  if (!declarationPath?.isVariableDeclaration?.()) {
    return false;
  }

  return isStatementListParent(declarationPath.parentPath);
}

function applyRemoval(candidate) {
  const { path, declarationKind } = candidate;

  if (declarationKind === "function") {
    path.remove();

    return;
  }

  const declarationPath = path.parentPath;

  if (declarationPath.node.declarations.length === 1) {
    removeStatementOrEmpty(declarationPath);

    return;
  }

  path.remove();
}

/* -------------------------------------------------------------------------- *
 * Decisions
 * -------------------------------------------------------------------------- */

function recordCandidateDecision(stats, candidate, outcome) {
  recordDecision(stats, {
    pass: TYPESCRIPT_HELPERS_PASS,
    kind: KIND,
    nodeType: candidate.nodeType,
    start: candidate.start,
    end: candidate.end,
    ...(candidate.start === null ? { path: candidate.fallbackPath } : {}),
    ordinal: candidate.ordinal,
    verdict: outcome.verdict,
    check: outcome.check,
    code: outcome.code,
    ...(outcome.evidence ? { evidence: outcome.evidence } : {}),
    ...(outcome.evidenceHash ? { evidenceHash: outcome.evidenceHash } : {}),
  });
}
