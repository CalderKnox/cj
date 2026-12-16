import type { Binding, NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";
import {
  isGlobalObjectExpression,
  staticMemberName,
} from "@cj/core/utils/globals-dynamic-code.js";
import {
  collectGlobalMemberWrites,
  dynamicScopeReason,
} from "@cj/core/utils/globals.js";
import { isAlive } from "@cj/core/utils/path.js";

import { createStats, recordDecision } from "../../model/stats.js";
import type { TransformStats } from "../../model/stats.js";
import { decisionPath } from "../analysis/indirect-shared.js";
import { removalPromotesDirective } from "../statement/directive.js";
import {
  isStatementListParent,
  removeStatementOrEmpty,
} from "../statement/statement.js";
import {
  ALLOWED_HELPERS,
  extractCandidateFunction,
  fingerprintFunction,
  HELPER_FINGERPRINTS,
} from "./helpers-fingerprint.js";

export {
  ALLOWED_HELPERS,
  HELPER_FINGERPRINTS,
  HELPER_SOURCES,
} from "./helpers-fingerprint.js";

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

/** 明确排除：装饰器 / metadata / ESM interop 依赖宿主语义。 */
export const EXCLUDED_HELPERS = Object.freeze([
  "__decorate",
  "__param",
  "__metadata",
  "__importStar",
  "__importDefault",
]);

const EXCLUDED_SET = new Set(EXCLUDED_HELPERS);
const ALLOWED_SET = new Set(ALLOWED_HELPERS);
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

/** pass 选项。 */
export interface TypeScriptHelpersPassOptions {
  readonly stats?: TransformStats;
  readonly sourceHash?: string;
}

/** 单独运行 pass 的选项。 */
export interface RunTypeScriptHelpersOptions {
  readonly sourceHash?: string;
  readonly sourceText?: string | null;
}

interface BabelFileState {
  readonly file?: { readonly code?: string | null } | null;
}

/** 返回的 Babel plugin 形状。 */
export interface TypeScriptHelperPlugin {
  readonly name: string;
  readonly visitor: {
    readonly Program: {
      readonly exit: (
        programPath: NodePath<t.Program>,
        state?: BabelFileState
      ) => void;
    };
  };
}

interface HelperCandidate {
  readonly path: NodePath<t.VariableDeclarator | t.FunctionDeclaration>;
  readonly node: t.VariableDeclarator | t.FunctionDeclaration;
  readonly name: string;
  readonly declarationKind: "declarator" | "function";
  readonly sourceText: string | null;
  readonly nodeType: string;
  readonly start: number | null;
  readonly end: number | null;
  readonly ordinal: number;
  readonly fallbackPath: string;
}

type HelperEvidence = Readonly<
  Record<string, string | number | boolean | null | undefined>
>;

type CandidateOutcome =
  | {
      readonly verdict: "accept";
      readonly check: string;
      readonly code: string;
      readonly evidence: HelperEvidence;
      readonly evidenceHash: string;
    }
  | {
      readonly verdict: "reject";
      readonly check: string;
      readonly code: string;
      readonly evidence: HelperEvidence;
      readonly evidenceHash?: string;
    };

interface CandidateContext {
  readonly dynamicReason: ReturnType<typeof dynamicScopeReason>;
  readonly memberWrites: Set<string>;
  readonly exportedNames: Set<string>;
  readonly memberAccesses: Map<string, NodePath[]>;
  readonly globalProtoReplaced: boolean;
}

type BindingResolution =
  | { readonly ok: true; readonly binding: Binding }
  | { readonly ok: false; readonly code: string; readonly reason: string };

interface ReferenceClassification {
  readonly check: string;
  readonly code: string;
}

/**
 * 构造 TS helper recovery pass。
 */
export function typeScriptHelpersPass({
  stats,
  sourceHash,
}: TypeScriptHelpersPassOptions = {}) {
  const decisionStats = stats ?? createStats();

  const plugin: TypeScriptHelperPlugin = {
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

  return plugin;
}

/**
 * 在给定 Program 路径上运行 pass。拆分出来便于直接测试。
 */
export function runTypeScriptHelpersPass(
  programPath: NodePath<t.Program>,
  stats?: TransformStats,
  options: RunTypeScriptHelpersOptions = {}
) {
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
  const canonicalHelperBodies = collectCanonicalHelperBodies(candidates);
  const globalProtoReplaced = hasGlobalPrototypeReplacement(
    programPath,
    canonicalHelperBodies
  );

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
      globalProtoReplaced,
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

function collectCandidates(
  programPath: NodePath<t.Program>,
  sourceText: string | null = null
) {
  const candidates: HelperCandidate[] = [];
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

function makeCandidate(
  path: NodePath<t.VariableDeclarator> | NodePath<t.FunctionDeclaration>,
  ordinal: number,
  name: string,
  declarationKind: "declarator" | "function",
  sourceText: string | null
) {
  const { node } = path;
  const rawStart =
    typeof node.start === "number" && Number.isInteger(node.start)
      ? node.start
      : undefined;
  const rawEnd =
    typeof node.end === "number" && Number.isInteger(node.end)
      ? node.end
      : undefined;
  const hasSpan = rawStart !== undefined && rawEnd !== undefined;
  const start = hasSpan ? (rawStart ?? null) : null;
  const end = hasSpan ? (rawEnd ?? null) : null;

  const candidate: HelperCandidate = {
    path,
    node,
    name,
    declarationKind,
    sourceText,
    nodeType: node.type,
    start,
    end,
    ordinal,
    fallbackPath: decisionPath(path),
  };

  return candidate;
}

function isHelperName(name: string) {
  return KNOWN_SET.has(name) || isVariantHelperName(name);
}

function isVariantHelperName(name: string) {
  if (!name.startsWith("__")) {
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

function evaluateCandidate(
  candidate: HelperCandidate,
  context: CandidateContext
) {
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
  // 类静态块里的 `this` 是类构造器（可能触发静态 getter），全局 `__proto__`
  // 替换会让该读取命中继承 getter，两者都不等效于普通 IIFE 的 this 读取。
  if (extraction.wrapped) {
    const fnParent = candidate.path.getFunctionParent();

    if (
      !isDirectIifeFunction(fnParent) ||
      hasStaticBlockBetween(candidate.path, fnParent)
    ) {
      return reject(
        HELPER_CHECKS.observableInitializer,
        HELPER_CODES.thisReadUnguarded,
        { helper: name },
        profileHash
      );
    }

    if (
      context.memberWrites.has(name) ||
      context.memberWrites.has("*") ||
      context.globalProtoReplaced
    ) {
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

  const accepted: CandidateOutcome = {
    verdict: "accept",
    check: HELPER_CHECKS.canonicalProfile,
    code: HELPER_CODES.removed,
    evidence: { helper: name, category: "allowed" },
    evidenceHash: `sha256:${profileHash}`,
  };

  return accepted;
}

function reject(
  check: string,
  code: string,
  evidence: HelperEvidence,
  profileHash?: string
) {
  const outcome: CandidateOutcome = {
    verdict: "reject",
    check,
    code,
    evidence,
    ...(profileHash ? { evidenceHash: `sha256:${profileHash}` } : {}),
  };

  return outcome;
}

/* -------------------------------------------------------------------------- *
 * Binding / reference guards
 * -------------------------------------------------------------------------- */

function resolveCandidateBinding(candidate: HelperCandidate) {
  const { path, name } = candidate;
  const binding = path.scope.getBinding(name);

  if (!binding) {
    const missing: BindingResolution = {
      ok: false,
      code: HELPER_CODES.missingBinding,
      reason: "no-binding",
    };

    return missing;
  }

  if (binding.identifier !== candidate.node.id) {
    const duplicate: BindingResolution = {
      ok: false,
      code: HELPER_CODES.duplicateDeclaration,
      reason: "binding-owned-elsewhere",
    };

    return duplicate;
  }

  const resolved: BindingResolution = { ok: true, binding };

  return resolved;
}

// 优先级跨所有引用生效，不能按遇到的第一个引用决定拒绝原因。
const classifyReferences: (paths: NodePath[]) => ReferenceClassification = (
  paths
) => {
  if (paths.some(isCjsExportReference)) {
    return { check: HELPER_CHECKS.notExported, code: HELPER_CODES.exported };
  }

  if (paths.some(isCallCallee)) {
    return {
      check: HELPER_CHECKS.unreferenced,
      code: HELPER_CODES.helperCalled,
    };
  }

  if (paths.some(isWriteTarget)) {
    return {
      check: HELPER_CHECKS.immutableBinding,
      code: HELPER_CODES.rebound,
    };
  }

  return { check: HELPER_CHECKS.noAlias, code: HELPER_CODES.aliased };
};

function isCallCallee(reference: NodePath) {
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

function isWriteTarget(reference: NodePath) {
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

function isCjsExportReference(reference: NodePath) {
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

function isCjsExportTarget(node: t.Node | null | undefined) {
  if (!t.isMemberExpression(node)) {
    return false;
  }

  return Boolean(
    t.isIdentifier(node.object, { name: "exports" }) ||
    t.isIdentifier(node.object, { name: "module" })
  );
}

function collectExportedNames(programPath: NodePath<t.Program>) {
  const names = new Set<string>();

  programPath.traverse({
    ExportNamedDeclaration(path) {
      for (const specifier of path.node.specifiers) {
        const local = "local" in specifier ? specifier.local : undefined;
        const localName = t.isIdentifier(local)
          ? local.name
          : specifier.exported?.type === "Identifier"
            ? specifier.exported.name
            : undefined;

        if (localName) {
          names.add(localName);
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

function isDirectlyExported(path: NodePath) {
  return Boolean(
    path.parentPath?.isExportNamedDeclaration?.() ||
    path.parentPath?.isExportDefaultDeclaration?.()
  );
}

function collectMemberAccesses(
  programPath: NodePath<t.Program>,
  names: ReadonlySet<string>
) {
  const byName = new Map<string, NodePath[]>();

  for (const name of names) {
    byName.set(name, []);
  }

  programPath.traverse({
    "MemberExpression|OptionalMemberExpression"(path) {
      const property = memberAccessName(path.node);

      if (property && byName.has(property)) {
        byName.get(property)?.push(path);
      }
    },
  });

  return byName;
}

/** `a.name` / `a["name"]` / 可选链版本的静态属性名。 */
function memberAccessName(node: t.Node | null | undefined) {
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

/** 收集规范化 emitter 指纹匹配的 helper 函数体（其内部良性 `__proto__` 写不算外部污染）。 */
function collectCanonicalHelperBodies(candidates: readonly HelperCandidate[]) {
  const bodies = new Set<t.Node>();

  for (const candidate of candidates) {
    if (!ALLOWED_SET.has(candidate.name)) {
      continue;
    }

    const extraction = extractCandidateFunction(candidate, candidate.name);

    if (!extraction.ok) {
      continue;
    }

    const known = HELPER_FINGERPRINTS.get(candidate.name);

    if (known?.has(fingerprintFunction(extraction.fnNode))) {
      // 记录当前 AST 中的候选声明节点（提取结果可能来自源码切片的重新解析，
      // 节点身份与 traverse 路径不同）。
      bodies.add(candidate.node);
    }
  }

  return bodies;
}

function isInsideIgnoredBody(path: NodePath, bodies: ReadonlySet<t.Node>) {
  if (bodies.size === 0) {
    return false;
  }

  let current: NodePath | null = path;

  while (current?.node) {
    if (bodies.has(current.node)) {
      return true;
    }

    current = current.parentPath;
  }

  return false;
}

/** 上下文无关的地址 / 局部字面量：不可能是全局对象或内建原型。 */
function isPlainLocalLiteral(node: t.Node) {
  return (
    t.isObjectExpression(node) ||
    t.isArrayExpression(node) ||
    t.isFunctionExpression(node) ||
    t.isArrowFunctionExpression(node) ||
    t.isClassExpression(node) ||
    t.isRegExpLiteral(node) ||
    t.isStringLiteral(node) ||
    t.isNumericLiteral(node) ||
    t.isBooleanLiteral(node) ||
    t.isNullLiteral(node) ||
    t.isTemplateLiteral(node)
  );
}

/**
 * 判断对象表达式是否可能指向全局对象、内建原型或其未知别名。
 *
 * 对无法静态证明为局部字面量的标识符 / 调用结果 / 成员表达式一律保守视为
 * 危险（helper 函数参数、helper 返回值、`Object.prototype` 别名等）。
 */
function isDangerousProtoObject(
  node: t.Node | null | undefined,
  scope: Scope | null | undefined,
  seen = new Set<Binding>()
): boolean {
  if (!node) {
    return false;
  }

  if (t.isParenthesizedExpression(node)) {
    return isDangerousProtoObject(node.expression, scope, seen);
  }

  if (t.isSequenceExpression(node)) {
    return isDangerousProtoObject(node.expressions.at(-1), scope, seen);
  }

  if (isGlobalObjectExpression(node, scope)) {
    return true;
  }

  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    return true;
  }

  if (t.isIdentifier(node)) {
    const binding = scope?.getBinding(node.name);

    if (!binding || seen.has(binding) || !binding.constant) {
      return true;
    }

    const bindingPath = binding.path;

    if (!bindingPath?.isVariableDeclarator()) {
      return true;
    }

    const id = bindingPath.node.id;

    if (!t.isIdentifier(id) || id.name !== node.name) {
      return true;
    }

    const init = bindingPath.node.init;

    if (!init) {
      return false;
    }

    seen.add(binding);

    try {
      return isDangerousProtoObject(init, bindingPath.scope, seen);
    } finally {
      seen.delete(binding);
    }
  }

  return !isPlainLocalLiteral(node);
}

function isDangerousProtoWrite(node: t.Node | null | undefined, scope: Scope) {
  if (
    !node ||
    (!t.isMemberExpression(node) && !t.isOptionalMemberExpression(node))
  ) {
    return false;
  }

  if (staticMemberName(node) !== "__proto__") {
    return false;
  }

  return isDangerousProtoObject(node.object, scope);
}

/** 展开赋值目标中的解构模式，收集实际写入的成员 / 标识符节点。 */
function assignmentTargetNodes(node: t.Node | null | undefined) {
  const targets: t.Node[] = [];
  const stack = node ? [node] : [];

  while (stack.length > 0) {
    const current = stack.pop();

    if (!current) {
      continue;
    }

    if (t.isAssignmentPattern(current)) {
      stack.push(current.left);
      continue;
    }

    if (t.isRestElement(current)) {
      stack.push(current.argument);
      continue;
    }

    if (t.isArrayPattern(current)) {
      for (const element of current.elements) {
        if (element) {
          stack.push(element);
        }
      }

      continue;
    }

    if (t.isObjectPattern(current)) {
      for (const property of current.properties) {
        if (t.isRestElement(property)) {
          stack.push(property.argument);
        } else if (t.isObjectProperty(property)) {
          stack.push(property.value);
        }
      }

      continue;
    }

    targets.push(current);
  }

  return targets;
}

function hasStaticProtoKeyCall(node: t.Node | null | undefined) {
  if (!node) {
    return false;
  }

  if (t.isStringLiteral(node)) {
    return node.value === "__proto__";
  }

  if (t.isTemplateLiteral(node) && node.expressions.length === 0) {
    const quasi = node.quasis[0];

    return (quasi?.value.cooked ?? quasi?.value.raw) === "__proto__";
  }

  return false;
}

/** 是否存在会改变全局对象 `this` 原型链的写入（可能为 `this.__x` 注入 getter）。 */
function hasGlobalPrototypeReplacement(
  programPath: NodePath<t.Program>,
  ignoredBodies: ReadonlySet<t.Node> = new Set()
) {
  let replaced = false;

  const visitAssignment = (path: NodePath<t.AssignmentExpression>) => {
    if (replaced || isInsideIgnoredBody(path, ignoredBodies)) {
      return;
    }

    for (const target of assignmentTargetNodes(path.node.left)) {
      if (isDangerousProtoWrite(target, path.scope)) {
        replaced = true;
        return;
      }
    }
  };

  programPath.traverse({
    AssignmentExpression: visitAssignment,
    CallExpression(path) {
      if (replaced || isInsideIgnoredBody(path, ignoredBodies)) {
        return;
      }

      const { callee, arguments: args } = path.node;

      if (
        !t.isMemberExpression(callee) &&
        !t.isOptionalMemberExpression(callee)
      ) {
        return;
      }

      const method = staticMemberName(callee);

      if (
        method !== "set" &&
        method !== "assign" &&
        method !== "setPrototypeOf"
      ) {
        return;
      }

      const target = args[0];

      if (!target || t.isSpreadElement(target)) {
        return;
      }

      if (!isDangerousProtoObject(target, path.scope)) {
        return;
      }

      if (method === "set") {
        if (hasStaticProtoKeyCall(args[1])) {
          replaced = true;
        }

        return;
      }

      if (method === "setPrototypeOf") {
        replaced = true;
        return;
      }

      for (const source of args.slice(1)) {
        if (t.isObjectExpression(source) && hasComputedProtoKey(source)) {
          replaced = true;
        }
      }
    },
  });

  return replaced;
}

function hasComputedProtoKey(node: t.ObjectExpression) {
  return node.properties.some(
    (property) =>
      t.isObjectProperty(property) &&
      property.computed &&
      t.isStringLiteral(property.key, { value: "__proto__" })
  );
}

function isDirectIifeFunction(functionPath: NodePath | null | undefined) {
  if (!functionPath?.node || !t.isFunctionExpression(functionPath.node)) {
    return false;
  }

  const parent = functionPath.parentPath;

  return Boolean(
    parent?.isCallExpression?.() && parent.node.callee === functionPath.node
  );
}

/** 候选与所属函数之间是否隔着类静态块（会替换 `this` 绑定）。 */
function hasStaticBlockBetween(
  path: NodePath,
  functionPath: NodePath | null | undefined
) {
  let current = path.parentPath;

  while (current?.node && current !== functionPath) {
    if (current.isStaticBlock?.()) {
      return true;
    }

    current = current.parentPath;
  }

  return false;
}

const isWithin: (
  path: NodePath | null | undefined,
  ancestor: NodePath
) => boolean = (path, ancestor) =>
  Boolean(path && (path === ancestor || isWithin(path.parentPath, ancestor)));

/* -------------------------------------------------------------------------- *
 * Removal
 * -------------------------------------------------------------------------- */

function wouldPromoteDirective(candidate: HelperCandidate) {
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

function isRemovablePosition(candidate: HelperCandidate) {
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

function applyRemoval(candidate: HelperCandidate) {
  const { path, declarationKind } = candidate;

  if (declarationKind === "function") {
    path.remove();

    return;
  }

  const declarationPath = path.parentPath;

  if (
    declarationPath?.isVariableDeclaration() &&
    declarationPath.node.declarations.length === 1
  ) {
    removeStatementOrEmpty(declarationPath);

    return;
  }

  path.remove();
}

/* -------------------------------------------------------------------------- *
 * Decisions
 * -------------------------------------------------------------------------- */

function recordCandidateDecision(
  stats: TransformStats,
  candidate: HelperCandidate,
  outcome: CandidateOutcome
) {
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
