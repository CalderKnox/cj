import traverseModule from "@babel/traverse";
import * as t from "@babel/types";

import { hashJson } from "../../engine/hash.js";

const traverse = traverseModule.default ?? traverseModule;

/**
 * 结构契约：重建前后必须逐项保持的静态不变量。
 *
 * 这些不变量覆盖“结构删除不应触碰”的部分：
 * - **directives**：Program 的指令序言（strict / custom directives）；
 * - **moduleLinkage**：import / export 的源、说明符与声明名字；
 * - **programBindings**：脚本顶层 / 模块顶层的绑定名字集合。
 *
 * 语义等价本身由守卫 + 差分执行保证；这里拒绝的是“证明之外”的结构漂移。
 *
 * 默认调用（不传 `options`）的返回形状与哈希保持不变，只包含上述三项。
 * 传入 `options.internalBindings` 时，额外附带 `internalBindingFacts`
 * （声明种类、静态观测面、调用方声明的权限），供扩展校验使用。这些字段
 * 只属于显式启用的新路径，不会改变默认 `inputContractHash`。
 *
 * @param {import("@babel/types").File} ast
 * @param {{
 *   internalBindings?:
 *     | string[]
 *     | {
 *         names?: string[],
 *         internal?: string[],
 *         added?: string[],
 *         removed?: string[],
 *       },
 * }} [options]
 */
export function buildContract(ast, options = {}) {
  return buildContractCore(
    ast,
    normalizeInternalBindingPlan(options?.internalBindings)
  );
}

/**
 * 对比输入 / 输出契约。
 *
 * 默认行为（第三、四个参数未传或 `options.internalBindings` 为空）与旧版
 * 完全一致：逐项比较 directives / moduleLinkage / programBindings。
 *
 * 显式启用内部绑定契约后（`options.internalBindings` 非空，或输入契约由
 * `buildContract(ast, { internalBindings })` 生成）：
 * - directives / moduleLinkage 仍必须逐项相等；
 * - `programBindings` 只对“非内部绑定”要求名字集合完全相等；
 * - 每个声明的内部绑定必须通过 `internalBindings` 守卫（见
 *   {@link checkInternalBindings}）。
 *
 * @param {ReturnType<typeof buildContract>} input
 * @param {import("@babel/types").File | null} outputAst
 * @param {string | null} [forcedFailure] 仅用于故障注入测试
 * @param {{
 *   internalBindings?:
 *     | string[]
 *     | {
 *         names?: string[],
 *         internal?: string[],
 *         added?: string[],
 *         removed?: string[],
 *       },
 * }} [options]
 * @returns {{
 *   ok: boolean,
 *   checks: Record<string, "pass" | "fail">,
 *   failure: null | {
 *     check: string,
 *     code: string,
 *     reason?: string,
 *     message: string,
 *   },
 * }}
 */
export function checkContract(
  input,
  outputAst,
  forcedFailure = null,
  options = {}
) {
  if (forcedFailure) {
    return failure(forcedFailure, "forced failure for fault-injection test");
  }

  const providedPlan = normalizeInternalBindingPlan(options?.internalBindings);
  const candidatePlan =
    providedPlan ?? permissionsToPlan(input?.internalBindingFacts?.permissions);
  const plan = candidatePlan && candidatePlan.size > 0 ? candidatePlan : null;

  if (!outputAst) {
    return plan
      ? extendedFailure("parse", "重建结果无法解析", { parse: "fail" })
      : failure("parse", "重建结果无法解析");
  }

  const output = buildContractCore(outputAst, plan);

  if (!plan) {
    for (const check of ["directives", "moduleLinkage", "programBindings"]) {
      if (hashJson(input[check]) !== hashJson(output[check])) {
        return failure(check, `重建改变了 ${check} 契约`);
      }
    }

    return {
      ok: true,
      checks: {
        parse: "pass",
        directives: "pass",
        moduleLinkage: "pass",
        programBindings: "pass",
      },
      failure: null,
    };
  }

  if (hashJson(input.directives) !== hashJson(output.directives)) {
    return extendedFailure("directives", "重建改变了 directives 契约", {
      directives: "fail",
    });
  }

  if (hashJson(input.moduleLinkage) !== hashJson(output.moduleLinkage)) {
    return extendedFailure("moduleLinkage", "重建改变了 moduleLinkage 契约", {
      moduleLinkage: "fail",
    });
  }

  const result = evaluateInternalBindingPolicy(input, output, outputAst, plan);

  if (!result.ok) {
    return extendedFailure(
      "internalBindings",
      result.message,
      { programBindings: "fail", internalBindings: "fail" },
      result.reason
    );
  }

  return {
    ok: true,
    checks: extendedChecks(),
    failure: null,
  };
}

/**
 * 独立的内部绑定契约校验，供无法把 plan 传入 `checkContract` 的调用方使用。
 *
 * P3-J 接线有两种方式：
 * 1. 直接扩展路径（推荐）：`buildContract(inputAst, { internalBindings })` +
 *    `checkContract(inputContract, outputAst, forcedFailure, { internalBindings })`；
 * 2. 独立路径：先按现有方式比较 programBindings（或由重构 pass 自行豁免），
 *    再调用 `checkInternalBindings(inputContract, outputAst, { internalBindings })`。
 *
 * 独立路径要求 `inputContract` 由 `buildContract(inputAst, { internalBindings })`
 * 生成，否则删除/种类变化会以 `internal-binding-metadata-missing` 拒绝。
 *
 * @param {ReturnType<typeof buildContract>} inputContract
 * @param {import("@babel/types").File | null} outputAst
 * @param {{
 *   internalBindings?:
 *     | string[]
 *     | {
 *         names?: string[],
 *         internal?: string[],
 *         added?: string[],
 *         removed?: string[],
 *       },
 * } | string[] | {
 *   names?: string[],
 *   internal?: string[],
 *   added?: string[],
 *   removed?: string[],
 * }} [plan]
 * @returns {{
 *   ok: boolean,
 *   checks: { internalBindings: "pass" | "fail" },
 *   failure: null | {
 *     check: string,
 *     code: string,
 *     reason: string,
 *     message: string,
 *   },
 * }}
 */
export function checkInternalBindings(inputContract, outputAst, plan = {}) {
  const rawPlan =
    plan &&
    typeof plan === "object" &&
    !Array.isArray(plan) &&
    Object.prototype.hasOwnProperty.call(plan, "internalBindings")
      ? plan.internalBindings
      : plan;

  const normalized = normalizeInternalBindingPlan(rawPlan);

  if (!normalized || normalized.size === 0) {
    return {
      ok: true,
      checks: { internalBindings: "pass" },
      failure: null,
    };
  }

  if (!outputAst) {
    return {
      ok: false,
      checks: { internalBindings: "fail" },
      failure: {
        check: "internalBindings",
        code: "contract-violation",
        reason: "parse",
        message: "重建结果无法解析",
      },
    };
  }

  const output = buildContractCore(outputAst, normalized);
  const result = evaluateInternalBindingPolicy(
    inputContract,
    output,
    outputAst,
    normalized
  );

  if (!result.ok) {
    return {
      ok: false,
      checks: { internalBindings: "fail" },
      failure: {
        check: "internalBindings",
        code: "contract-violation",
        reason: result.reason,
        message: result.message,
      },
    };
  }

  return {
    ok: true,
    checks: { internalBindings: "pass" },
    failure: null,
  };
}

function buildContractCore(ast, plan) {
  const contract = {
    directives: ast.program.directives.map(
      (directive) => directive.value.value
    ),
    moduleLinkage: collectModuleLinkage(ast.program.body),
    programBindings: collectProgramBindings(ast.program.body),
  };

  if (plan && plan.size > 0) {
    const names = [...plan.keys()];

    contract.internalBindingFacts = {
      sourceType: ast.program.sourceType,
      kinds: collectBindingKinds(ast.program.body),
      safety: collectInternalBindingSafety(ast, names),
      permissions: planToPermissions(plan),
    };
  }

  return contract;
}

function failure(check, message) {
  return {
    ok: false,
    checks: {
      parse: check === "parse" ? "fail" : "pass",
      directives: check === "directives" ? "fail" : "pass",
      moduleLinkage: check === "moduleLinkage" ? "fail" : "pass",
      programBindings: check === "programBindings" ? "fail" : "pass",
    },
    failure: { check, code: "contract-violation", message },
  };
}

function extendedChecks(overrides = {}) {
  return {
    parse: "pass",
    directives: "pass",
    moduleLinkage: "pass",
    programBindings: "pass",
    internalBindings: "pass",
    ...overrides,
  };
}

function extendedFailure(check, message, overrides = {}, reason = null) {
  return {
    ok: false,
    checks: extendedChecks(overrides),
    failure: {
      check,
      code: "contract-violation",
      ...(reason ? { reason } : {}),
      message,
    },
  };
}

const BLOCK_SCOPED_KINDS = new Set(["let", "const"]);
const GLOBAL_PROPERTY_KINDS = new Set(["var", "function"]);
const GLOBAL_OBJECT_NAMES = new Set(["globalThis", "window", "self", "global"]);
const PLAN_KEYS = new Set(["names", "internal", "added", "removed"]);

/**
 * 归一化调用方声明的内部绑定计划。
 *
 * - 数组：每个名字都允许新增或删除（方向仍由实际差异决定）；
 * - 对象：`names` / `internal` 允许双向；`added` 只允许新增；`removed`
 *   只允许删除。显式 `removed` 是删除的必要条件，但不是充分条件——
 *   输入契约里若有声明种类与静态观测面，仍会继续校验。
 * - `undefined` / `null`：不启用扩展路径，返回 `null`。
 *
 * @param {unknown} value
 * @returns {Map<string, { added: boolean, removed: boolean }> | null}
 */
function normalizeInternalBindingPlan(value) {
  if (value == null) {
    return null;
  }

  if (Array.isArray(value)) {
    const permissions = new Map();

    addPlanNames(permissions, value, true, true);

    return permissions;
  }

  if (typeof value !== "object") {
    throw new TypeError(
      "internalBindings must be an array of names or a plan object"
    );
  }

  for (const key of Object.keys(value)) {
    if (!PLAN_KEYS.has(key)) {
      throw new TypeError(
        `unknown internalBindings plan key: ${key} (expected ${[
          ...PLAN_KEYS,
        ].join(", ")})`
      );
    }
  }

  const permissions = new Map();

  addPlanNames(permissions, value.names ?? value.internal ?? [], true, true);
  addPlanNames(permissions, value.added ?? [], true, false);
  addPlanNames(permissions, value.removed ?? [], false, true);

  return permissions;
}

function addPlanNames(permissions, names, added, removed) {
  if (!Array.isArray(names)) {
    throw new TypeError("internalBindings name lists must be arrays");
  }

  for (const name of names) {
    if (typeof name !== "string" || name.length === 0) {
      throw new TypeError("internalBindings names must be non-empty strings");
    }

    const current = permissions.get(name) ?? {
      added: false,
      removed: false,
    };

    permissions.set(name, {
      added: current.added || added,
      removed: current.removed || removed,
    });
  }
}

function planToPermissions(plan) {
  const permissions = {};

  for (const [name, entry] of plan) {
    permissions[name] = { added: entry.added, removed: entry.removed };
  }

  return permissions;
}

function permissionsToPlan(permissions) {
  if (!permissions || typeof permissions !== "object") {
    return null;
  }

  const plan = new Map();

  for (const [name, entry] of Object.entries(permissions)) {
    plan.set(name, {
      added: Boolean(entry?.added),
      removed: Boolean(entry?.removed),
    });
  }

  return plan.size > 0 ? plan : null;
}

/**
 * 评估内部绑定差异。
 *
 * 名字集合规则：
 * - 未声明的顶层名字增删仍然拒绝；
 * - 声明的名字按方向与权限分别校验。
 *
 * 声明种类规则（fail-closed）：
 * - 新增内部绑定只能是顶层 `let` / `const`；`var` / `function` 会创建
 *   全局自有可枚举属性，快照可观测，一律拒绝；
 * - 删除内部绑定时，输入侧的 `var` / `function` 同样拒绝；
 * - 同名绑定在输入/输出间从“全局属性面”切换到“块级”或反向，也拒绝。
 *
 * 静态观测面规则：内部绑定不得被 export、不得被 `eval` / `with` /
 * 动态属性读取，也不得通过全局对象成员观察。删除后输出中不得残留
 * 未绑定引用。
 *
 * @param {object} input
 * @param {object} output
 * @param {import("@babel/types").File} outputAst
 * @param {Map<string, { added: boolean, removed: boolean }>} plan
 * @returns {{ ok: true } | { ok: false, reason: string, message: string }}
 */
function evaluateInternalBindingPolicy(input, output, outputAst, plan) {
  const context = {
    inputNames: new Set(input.programBindings ?? []),
    outputNames: new Set(output.programBindings ?? []),
    inputFacts: input.internalBindingFacts ?? null,
    outputFacts: output.internalBindingFacts ?? null,
    inputKinds: input.internalBindingFacts?.kinds ?? {},
    outputKinds: output.internalBindingFacts?.kinds ?? {},
    inputSafety: input.internalBindingFacts?.safety ?? {},
    outputSafety: output.internalBindingFacts?.safety ?? {},
    outputAst,
  };

  const undeclared = firstUndeclaredDifference(context, plan);

  if (undeclared) {
    return undeclared;
  }

  for (const [name, permissions] of plan) {
    const result = evaluateOneInternalBinding(context, name, permissions);

    if (!result.ok) {
      return result;
    }
  }

  return { ok: true };
}

function firstUndeclaredDifference(context, plan) {
  for (const name of context.inputNames) {
    if (!context.outputNames.has(name) && !plan.has(name)) {
      return violation(
        "internal-binding-undeclared-removal",
        `顶层绑定 ${name} 被删除但未声明为内部绑定`
      );
    }
  }

  for (const name of context.outputNames) {
    if (!context.inputNames.has(name) && !plan.has(name)) {
      return violation(
        "internal-binding-undeclared-addition",
        `顶层绑定 ${name} 被新增但未声明为内部绑定`
      );
    }
  }

  return null;
}

function evaluateOneInternalBinding(context, name, permissions) {
  const inInput = context.inputNames.has(name);
  const inOutput = context.outputNames.has(name);

  if (inInput && inOutput) {
    return evaluateBindingKindTransition(context, name);
  }

  if (inInput) {
    return evaluateBindingRemoval(context, name, permissions);
  }

  if (inOutput) {
    return evaluateBindingAddition(context, name, permissions);
  }

  // 声明但输入 / 输出都不存在：没有可校验的差异。
  return { ok: true };
}

function evaluateBindingKindTransition(context, name) {
  if (!context.inputFacts || !context.outputFacts) {
    return { ok: true };
  }

  const before = kindsHaveGlobalProperty(context.inputKinds[name]);
  const after = kindsHaveGlobalProperty(context.outputKinds[name]);

  if (before === after) {
    return { ok: true };
  }

  return violation(
    "internal-binding-global-property",
    `内部绑定 ${name} 的声明种类变化会新增/删除全局自有可枚举属性`
  );
}

function evaluateBindingRemoval(context, name, permissions) {
  if (!permissions.removed) {
    return violation(
      "internal-binding-removal-not-declared",
      `内部绑定 ${name} 的删除未被声明为 removed`
    );
  }

  if (!context.inputFacts) {
    return metadataMissing(name);
  }

  const kinds = context.inputKinds[name] ?? [];

  if (kinds.length === 0) {
    return metadataMissing(name);
  }

  if (kindsHaveGlobalProperty(kinds)) {
    return violation(
      "internal-binding-global-property",
      `顶层 ${kinds.join("/")} 绑定 ${name} 的删除会改变全局自有可枚举属性`
    );
  }

  const unsafe = safetyViolation(context.inputSafety[name]);

  if (unsafe) {
    return violation(unsafe.reason, unsafe.message(name));
  }

  if (hasDanglingReference(context.outputAst, name)) {
    return violation(
      "internal-binding-removed-still-referenced",
      `内部绑定 ${name} 已删除但输出仍存在未绑定引用`
    );
  }

  return { ok: true };
}

function evaluateBindingAddition(context, name, permissions) {
  if (!permissions.added) {
    return violation(
      "internal-binding-addition-not-declared",
      `内部绑定 ${name} 的新增未被声明为 added`
    );
  }

  if (!context.outputFacts) {
    return metadataMissing(name);
  }

  const kinds = context.outputKinds[name] ?? [];

  if (kinds.length === 0) {
    return metadataMissing(name);
  }

  if (!kinds.every((kind) => BLOCK_SCOPED_KINDS.has(kind))) {
    return violation(
      "internal-binding-global-property",
      `新增内部绑定 ${name} 只能是顶层 let/const（实际 ${kinds.join("/")}）`
    );
  }

  const unsafe = safetyViolation(context.outputSafety[name]);

  if (unsafe) {
    return violation(unsafe.reason, unsafe.message(name));
  }

  return { ok: true };
}

function violation(reason, message) {
  return { ok: false, reason, message };
}

function metadataMissing(name) {
  return violation(
    "internal-binding-metadata-missing",
    `内部绑定 ${name} 缺少输入/输出声明种类元数据；请用 buildContract(ast, { internalBindings }) 构建输入契约`
  );
}

function safetyViolation(safety) {
  if (!safety) {
    return {
      reason: "internal-binding-metadata-missing",
      message: (name) => `内部绑定 ${name} 缺少静态观测面元数据`,
    };
  }

  if (safety.exported) {
    return {
      reason: "internal-binding-exported",
      message: (name) => `内部绑定 ${name} 被 export，宿主可观察`,
    };
  }

  if (safety.dynamicRead) {
    return {
      reason: "internal-binding-dynamic-read",
      message: (name) => `内部绑定 ${name} 可能被 eval / with / 动态属性读取`,
    };
  }

  if (safety.hostObserved) {
    return {
      reason: "internal-binding-host-observed",
      message: (name) => `内部绑定 ${name} 被全局对象成员访问观察`,
    };
  }

  return null;
}

function kindsHaveGlobalProperty(kinds) {
  return (kinds ?? []).some((kind) => GLOBAL_PROPERTY_KINDS.has(kind));
}

/**
 * 收集顶层声明的名字 -> 声明种类。与 `collectProgramBindings` 扫描同一组
 * Program.body 直接声明，保证两个视图一致。
 */
function collectBindingKinds(body) {
  const kinds = {};

  const add = (name, kind) => {
    const list = kinds[name] ?? [];

    if (!list.includes(kind)) {
      list.push(kind);
    }

    kinds[name] = list;
  };

  const addDeclaration = (declaration) => {
    if (t.isVariableDeclaration(declaration)) {
      for (const name of Object.keys(t.getBindingIdentifiers(declaration))) {
        add(name, declaration.kind);
      }

      return;
    }

    if (
      t.isFunctionDeclaration(declaration) ||
      t.isClassDeclaration(declaration)
    ) {
      if (declaration.id) {
        add(
          declaration.id.name,
          t.isFunctionDeclaration(declaration) ? "function" : "class"
        );
      }
    }
  };

  for (const node of body) {
    if (t.isVariableDeclaration(node)) {
      addDeclaration(node);
      continue;
    }

    if (t.isFunctionDeclaration(node) || t.isClassDeclaration(node)) {
      addDeclaration(node);
      continue;
    }

    if (t.isImportDeclaration(node)) {
      for (const specifier of node.specifiers) {
        add(specifier.local.name, "import");
      }

      continue;
    }

    if (t.isExportNamedDeclaration(node) && node.declaration) {
      addDeclaration(node.declaration);
      continue;
    }

    if (t.isExportDefaultDeclaration(node)) {
      addDeclaration(node.declaration);
    }
  }

  for (const name of Object.keys(kinds)) {
    kinds[name].sort();
  }

  return kinds;
}

/**
 * 静态观测面扫描：记录每个声明的内部绑定是否被 export、动态读取或通过
 * 全局对象观察。全部为保守近似；命中即拒绝，不做「可能安全」的推断。
 */
function collectInternalBindingSafety(ast, names) {
  const nameSet = new Set(names);
  const safety = {};

  for (const name of names) {
    safety[name] = { exported: false, dynamicRead: false, hostObserved: false };
  }

  if (nameSet.size === 0) {
    return safety;
  }

  const programBindings = new Map();

  const programBinding = (scope, name) => {
    if (!programBindings.has(name)) {
      programBindings.set(name, scope.getProgramParent().getBinding(name));
    }

    return programBindings.get(name);
  };

  const isInternalReference = (path, name) => {
    const binding = path.scope.getBinding(name);

    if (!binding) {
      return true;
    }

    return binding === programBinding(path.scope, name);
  };

  const mark = (name, flag) => {
    if (safety[name]) {
      safety[name][flag] = true;
    }
  };

  const markAll = (flag) => {
    for (const name of names) {
      safety[name][flag] = true;
    }
  };

  const markReferences = (nodePath, flag) => {
    if (!nodePath?.node) {
      return;
    }

    if (nodePath.isIdentifier()) {
      if (
        nameSet.has(nodePath.node.name) &&
        isInternalReference(nodePath, nodePath.node.name)
      ) {
        mark(nodePath.node.name, flag);
      }

      return;
    }

    nodePath.traverse({
      ReferencedIdentifier(path) {
        const { name } = path.node;

        if (nameSet.has(name) && isInternalReference(path, name)) {
          mark(name, flag);
        }
      },
    });
  };

  const markReferencesExported = (nodePath) =>
    markReferences(nodePath, "exported");

  traverse(ast, {
    WithStatement() {
      markAll("dynamicRead");
    },
    CallExpression(path) {
      const { callee } = path.node;

      if (
        isUnboundIdentifier(callee, path, "eval") ||
        isUnboundIdentifier(callee, path, "Function")
      ) {
        markAll("dynamicRead");
      }

      if (isExportsDefineProperty(path)) {
        markReferencesExported(path.get("arguments")[2]);
      }
    },
    NewExpression(path) {
      if (isUnboundIdentifier(path.node.callee, path, "Function")) {
        markAll("dynamicRead");
      }
    },
    ReferencedIdentifier(path) {
      const { name } = path.node;

      if (
        (name === "eval" || name === "Function") &&
        !path.scope.getBinding(name)
      ) {
        markAll("dynamicRead");
      }
    },
    MemberExpression(path) {
      if (!isGlobalObject(path.node.object, path)) {
        return;
      }

      const property = staticMemberName(path.node);

      if (property === null) {
        markAll("dynamicRead");
        return;
      }

      if (property === "eval" || property === "Function") {
        markAll("dynamicRead");
        return;
      }

      if (nameSet.has(property)) {
        mark(property, "hostObserved");
      }
    },
    ExportNamedDeclaration(path) {
      for (const specifier of path.node.specifiers) {
        const local = specifier.local?.name;

        if (local && nameSet.has(local)) {
          mark(local, "exported");
        }
      }

      if (path.node.declaration) {
        for (const name of declarationNames(path.node.declaration)) {
          if (nameSet.has(name)) {
            mark(name, "exported");
          }
        }
      }
    },
    ExportDefaultDeclaration(path) {
      markReferencesExported(path.get("declaration"));
    },
    AssignmentExpression(path) {
      if (isCjsExportTarget(path.node.left)) {
        markReferencesExported(path.get("right"));
      }

      // `globalThis.f = () => helper`：闭包把内部绑定暴露给宿主。
      if (isGlobalMemberTarget(path.node.left, path)) {
        markReferences(path.get("right"), "hostObserved");
      }
    },
  });

  return safety;
}

function isUnboundIdentifier(node, path, name) {
  return t.isIdentifier(node, { name }) && !path.scope.getBinding(name);
}

function isGlobalObject(node, path) {
  if (t.isIdentifier(node)) {
    return (
      GLOBAL_OBJECT_NAMES.has(node.name) && !path.scope.getBinding(node.name)
    );
  }

  if (t.isThisExpression(node)) {
    return path.getFunctionParent() == null;
  }

  return false;
}

/** `a.b.c` 的根对象是否为全局对象（`globalThis` / `window` / 顶层 `this`）。 */
function isGlobalMemberTarget(node, path) {
  if (!t.isMemberExpression(node)) {
    return false;
  }

  let root = node.object;

  while (t.isMemberExpression(root)) {
    root = root.object;
  }

  return isGlobalObject(root, path);
}

function staticMemberName(node) {
  if (!t.isMemberExpression(node)) {
    return null;
  }

  if (!node.computed && t.isIdentifier(node.property)) {
    return node.property.name;
  }

  if (node.computed && t.isStringLiteral(node.property)) {
    return node.property.value;
  }

  if (
    node.computed &&
    t.isTemplateLiteral(node.property) &&
    node.property.expressions.length === 0
  ) {
    return node.property.quasis[0]?.value?.cooked ?? null;
  }

  return null;
}

function isModuleExports(node) {
  return (
    t.isMemberExpression(node) &&
    !node.computed &&
    t.isIdentifier(node.object, { name: "module" }) &&
    t.isIdentifier(node.property, { name: "exports" })
  );
}

function isCjsExportTarget(node) {
  if (!t.isMemberExpression(node)) {
    return false;
  }

  if (
    isModuleExports(node) ||
    isModuleExports(node.object) ||
    t.isIdentifier(node.object, { name: "exports" })
  ) {
    return true;
  }

  return false;
}

function isExportsDefineProperty(path) {
  const { callee } = path.node;

  if (
    !t.isMemberExpression(callee) ||
    staticMemberName(callee) !== "defineProperty"
  ) {
    return false;
  }

  if (
    !t.isIdentifier(callee.object, { name: "Object" }) ||
    path.scope.getBinding("Object")
  ) {
    return false;
  }

  const target = path.node.arguments[0];

  return isCjsExportTarget(target);
}

/**
 * 删除内部绑定后，输出中不得再有无法解析的引用。嵌套作用域内的同名绑定
 * 是独立绑定，不视为悬挂引用。
 */
function hasDanglingReference(ast, name) {
  let dangling = false;

  traverse(ast, {
    ReferencedIdentifier(path) {
      if (dangling || path.node.name !== name) {
        return;
      }

      if (path.scope.getBinding(name)) {
        return;
      }

      dangling = true;
      path.stop();
    },
  });

  return dangling;
}

function collectModuleLinkage(body) {
  const entries = [];

  for (const node of body) {
    if (t.isImportDeclaration(node)) {
      entries.push({
        type: "import",
        source: node.source.value,
        importKind: node.importKind ?? "value",
        specifiers: node.specifiers.map(describeSpecifier),
      });
      continue;
    }

    if (t.isExportNamedDeclaration(node)) {
      entries.push({
        type: "export-named",
        source: node.source ? node.source.value : null,
        exportKind: node.exportKind ?? "value",
        declaration: node.declaration
          ? declarationNames(node.declaration)
          : null,
        specifiers: node.specifiers.map((specifier) => ({
          kind: specifier.type,
          local: specifier.local?.name ?? null,
          exported:
            specifier.exported?.name ?? specifier.exported?.value ?? null,
        })),
      });
      continue;
    }

    if (t.isExportDefaultDeclaration(node)) {
      entries.push({
        type: "export-default",
        declarationType: node.declaration.type,
        name: node.declaration.id?.name ?? null,
      });
      continue;
    }

    if (t.isExportAllDeclaration(node)) {
      entries.push({
        type: "export-all",
        source: node.source.value,
        exported: node.exported?.name ?? node.exported?.value ?? null,
      });
    }
  }

  return entries;
}

function describeSpecifier(specifier) {
  if (t.isImportDefaultSpecifier(specifier)) {
    return {
      kind: "default",
      local: specifier.local.name,
      imported: "default",
    };
  }

  if (t.isImportNamespaceSpecifier(specifier)) {
    return { kind: "namespace", local: specifier.local.name, imported: "*" };
  }

  return {
    kind: "named",
    local: specifier.local.name,
    imported: specifier.imported?.name ?? specifier.imported?.value ?? null,
    importKind: specifier.importKind ?? "value",
  };
}

function collectProgramBindings(body) {
  const names = new Set();

  for (const node of body) {
    if (t.isVariableDeclaration(node)) {
      for (const name of Object.keys(t.getBindingIdentifiers(node))) {
        names.add(name);
      }

      continue;
    }

    if (t.isFunctionDeclaration(node) || t.isClassDeclaration(node)) {
      if (node.id) {
        names.add(node.id.name);
      }

      continue;
    }

    if (t.isImportDeclaration(node)) {
      for (const specifier of node.specifiers) {
        names.add(specifier.local.name);
      }

      continue;
    }

    if (t.isExportNamedDeclaration(node) && node.declaration) {
      for (const name of declarationNames(node.declaration)) {
        names.add(name);
      }

      continue;
    }

    if (t.isExportDefaultDeclaration(node)) {
      const { declaration } = node;

      if (
        (t.isFunctionDeclaration(declaration) ||
          t.isClassDeclaration(declaration)) &&
        declaration.id
      ) {
        names.add(declaration.id.name);
      }
    }
  }

  return [...names].sort();
}

function declarationNames(declaration) {
  if (t.isVariableDeclaration(declaration)) {
    return Object.keys(t.getBindingIdentifiers(declaration)).sort();
  }

  if (declaration.id) {
    return [declaration.id.name];
  }

  return [];
}
