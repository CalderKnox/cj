import traverseModule from "@babel/traverse";
import type { Binding, NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";
import type { File } from "@babel/types";
import { hashJson } from "@cj/engine/hash.js";

import type {
  BuildContractOptions,
  Contract,
  ContractCheck,
  ContractInternalBindingFacts,
  InternalBindingCheck,
  InternalBindingContext,
  InternalBindingEvaluation,
  InternalBindingPermission,
  InternalBindingPlan,
  InternalBindingSafety,
  InternalBindings,
  InternalBindingsPlanLike,
  ModuleLinkageEntry,
} from "./contract-types.js";

export type {
  BuildContractOptions,
  Contract,
  ContractCheck,
  ContractFailure,
  ContractInternalBindingFacts,
  ImportSpecifierDescription,
  InternalBindingCheck,
  InternalBindingPermission,
  InternalBindingPlan,
  InternalBindingSafety,
  InternalBindings,
  ModuleLinkageEntry,
} from "./contract-types.js";

const traverse = traverseModule;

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
 */
export function buildContract(ast: File, options: BuildContractOptions = {}) {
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
 */
export function checkContract(
  input: Contract,
  outputAst: File | null,
  forcedFailure: string | null = null,
  options: BuildContractOptions = {}
) {
  const providedPlan = normalizeInternalBindingPlan(options?.internalBindings);
  const candidatePlan =
    providedPlan ?? permissionsToPlan(input?.internalBindingFacts?.permissions);
  const plan = candidatePlan && candidatePlan.size > 0 ? candidatePlan : null;
  const extended = plan !== null;

  if (forcedFailure) {
    return failure(
      forcedFailure,
      "forced failure for fault-injection test",
      extended
    );
  }

  if (!outputAst) {
    return failure("parse", "重建结果无法解析", extended);
  }

  const output = buildContractCore(outputAst, plan);
  for (const check of ["directives", "moduleLinkage"] as const) {
    if (hashJson(input[check]) !== hashJson(output[check])) {
      return failure(check, `重建改变了 ${check} 契约`, extended);
    }
  }

  if (plan) {
    const policy = evaluateInternalBindingPolicy(
      input,
      output,
      outputAst,
      plan
    );
    if (!policy.ok) {
      return failure("internalBindings", policy.message, true, policy.reason);
    }
  } else if (
    hashJson(input.programBindings) !== hashJson(output.programBindings)
  ) {
    return failure("programBindings", "重建改变了 programBindings 契约");
  }

  const result: ContractCheck = {
    ok: true,
    checks: contractChecks(extended),
    failure: null,
  };
  return result;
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
 */
export function checkInternalBindings(
  inputContract: Contract,
  outputAst: File | null,
  plan: InternalBindings | BuildContractOptions = {}
) {
  const rawPlan = isBuildContractOptions(plan) ? plan.internalBindings : plan;

  const normalized = normalizeInternalBindingPlan(rawPlan);

  let policy: InternalBindingEvaluation = { ok: true };
  if (normalized?.size) {
    policy = outputAst
      ? evaluateInternalBindingPolicy(
          inputContract,
          buildContractCore(outputAst, normalized),
          outputAst,
          normalized
        )
      : violation("parse", "重建结果无法解析");
  }

  const result: InternalBindingCheck = {
    ok: policy.ok,
    checks: { internalBindings: policy.ok ? "pass" : "fail" },
    failure: policy.ok
      ? null
      : {
          check: "internalBindings",
          code: "contract-violation",
          reason: policy.reason,
          message: policy.message,
        },
  };
  return result;
}

function buildContractCore(
  ast: File,
  plan: Map<string, InternalBindingPermission> | null
) {
  const kinds = plan?.size ? new Map<string, string[]>() : null;
  const contract: Contract = {
    directives: ast.program.directives.map(
      (directive) => directive.value.value
    ),
    moduleLinkage: collectModuleLinkage(ast.program.body),
    programBindings: collectProgramBindings(ast.program.body, kinds),
  };

  if (plan && kinds) {
    const names = [...plan.keys()];

    contract.internalBindingFacts = {
      sourceType: ast.program.sourceType,
      kinds: Object.fromEntries(kinds),
      safety: collectInternalBindingSafety(ast, names),
      permissions: Object.fromEntries(plan),
    };
  }

  return contract;
}

function contractChecks(extended: boolean, failed?: string) {
  const checks: ContractCheck["checks"] = {
    parse: "pass",
    directives: "pass",
    moduleLinkage: "pass",
    programBindings: "pass",
  };
  if (extended) checks.internalBindings = "pass";
  if (failed && Object.hasOwn(checks, failed)) {
    checks[failed] = "fail";
    if (failed === "internalBindings") checks.programBindings = "fail";
  }
  return checks;
}

function failure(
  check: string,
  message: string,
  extended = false,
  reason?: string
) {
  const result: ContractCheck = {
    ok: false,
    checks: contractChecks(extended, check),
    failure: {
      check,
      code: "contract-violation",
      ...(reason ? { reason } : {}),
      message,
    },
  };
  return result;
}

const BLOCK_SCOPED_KINDS = new Set(["let", "const"]);
const GLOBAL_PROPERTY_KINDS = new Set(["var", "function"]);
const GLOBAL_OBJECT_NAMES = new Set(["globalThis", "window", "self", "global"]);
const PLAN_KEYS = new Set(["names", "internal", "added", "removed"]);

/** 归一化调用方声明的内部绑定计划。 */
function normalizeInternalBindingPlan(
  value: InternalBindings | null | undefined
) {
  if (value == null) {
    return null;
  }

  if (Array.isArray(value)) {
    const permissions = new Map<string, InternalBindingPermission>();

    addPlanNames(permissions, value, true, true);

    return permissions;
  }

  if (typeof value !== "object" || !isInternalBindingPlan(value)) {
    throw new TypeError(
      "internalBindings must be an array of names or a plan object"
    );
  }

  const prototype = Object.getPrototypeOf(value);

  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(
      "internalBindings must be an array of names or a plain plan object"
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

  const permissions = new Map<string, InternalBindingPermission>();
  const own = (key: keyof InternalBindingPlan) =>
    Object.hasOwn(value, key) ? value[key] : undefined;

  addPlanNames(permissions, own("names") ?? own("internal") ?? [], true, true);
  addPlanNames(permissions, own("added") ?? [], true, false);
  addPlanNames(permissions, own("removed") ?? [], false, true);

  return permissions;
}

function isInternalBindingPlan(
  value: InternalBindings
): value is InternalBindingPlan {
  return !Array.isArray(value);
}

function addPlanNames(
  permissions: Map<string, InternalBindingPermission>,
  names: readonly string[] | undefined,
  added: boolean,
  removed: boolean
) {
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

function permissionsToPlan(
  permissions: Record<string, InternalBindingPermission> | null | undefined
) {
  if (!permissions || typeof permissions !== "object") {
    return null;
  }

  const plan = new Map<string, InternalBindingPermission>();

  for (const [name, entry] of Object.entries(permissions)) {
    plan.set(name, {
      added: Boolean(entry?.added),
      removed: Boolean(entry?.removed),
    });
  }

  return plan.size > 0 ? plan : null;
}

type BindingPolicyContext = Pick<
  InternalBindingContext,
  "inputNames" | "outputNames" | "inputFacts" | "outputFacts" | "outputAst"
>;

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
 */
function evaluateInternalBindingPolicy(
  input: Contract,
  output: Contract,
  outputAst: File,
  plan: Map<string, InternalBindingPermission>
) {
  const context: BindingPolicyContext = {
    inputNames: new Set(input.programBindings ?? []),
    outputNames: new Set(output.programBindings ?? []),
    inputFacts: input.internalBindingFacts ?? null,
    outputFacts: output.internalBindingFacts ?? null,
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

  const accepted: InternalBindingEvaluation = { ok: true };

  return accepted;
}

function firstUndeclaredDifference(
  context: BindingPolicyContext,
  plan: Map<string, InternalBindingPermission>
) {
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

function evaluateOneInternalBinding(
  context: BindingPolicyContext,
  name: string,
  permissions: InternalBindingPermission
) {
  const inInput = context.inputNames.has(name);
  const inOutput = context.outputNames.has(name);

  if (inInput && inOutput) {
    return evaluateBindingKindTransition(context, name);
  }

  if (!inInput && !inOutput) return { ok: true } as const;

  if (inInput && !permissions.removed) {
    return violation(
      "internal-binding-removal-not-declared",
      `内部绑定 ${name} 的删除未被声明为 removed`
    );
  }
  if (inOutput && !permissions.added) {
    return violation(
      "internal-binding-addition-not-declared",
      `内部绑定 ${name} 的新增未被声明为 added`
    );
  }

  // 删除检查输入侧，新增检查输出侧。
  const facts = inInput ? context.inputFacts : context.outputFacts;
  const kinds = bindingKinds(facts, name);
  if (!facts || !kinds || kinds.length === 0) return metadataMissing(name);

  if (inInput && kindsHaveGlobalProperty(kinds)) {
    return violation(
      "internal-binding-global-property",
      `顶层 ${kinds.join("/")} 绑定 ${name} 的删除会改变全局自有可枚举属性`
    );
  }
  if (inOutput && !kinds.every((kind) => BLOCK_SCOPED_KINDS.has(kind))) {
    return violation(
      "internal-binding-global-property",
      `新增内部绑定 ${name} 只能是顶层 let/const（实际 ${kinds.join("/")}）`
    );
  }

  const unsafe = safetyViolation(bindingSafety(facts, name) ?? undefined);
  if (unsafe) return violation(unsafe.reason, unsafe.message(name));

  if (inInput && hasDanglingReference(context.outputAst, name)) {
    return violation(
      "internal-binding-removed-still-referenced",
      `内部绑定 ${name} 已删除但输出仍存在未绑定引用`
    );
  }
  return { ok: true } as const;
}

function evaluateBindingKindTransition(
  context: BindingPolicyContext,
  name: string
) {
  const inputKinds = bindingKinds(context.inputFacts, name);
  const outputKinds = bindingKinds(context.outputFacts, name);

  if (
    !context.inputFacts ||
    !context.outputFacts ||
    !inputKinds ||
    inputKinds.length === 0 ||
    !outputKinds ||
    outputKinds.length === 0
  ) {
    return metadataMissing(name);
  }

  if (
    kindsHaveGlobalProperty(inputKinds) !== kindsHaveGlobalProperty(outputKinds)
  ) {
    return violation(
      "internal-binding-global-property",
      `内部绑定 ${name} 的声明种类变化会新增/删除全局自有可枚举属性`
    );
  }

  const inputSafety = safetyViolation(
    bindingSafety(context.inputFacts, name) ?? undefined
  );
  if (inputSafety) {
    return violation(inputSafety.reason, inputSafety.message(name));
  }

  const outputSafety = safetyViolation(
    bindingSafety(context.outputFacts, name) ?? undefined
  );
  if (outputSafety) {
    return violation(outputSafety.reason, outputSafety.message(name));
  }

  return { ok: true } as const;
}

function bindingKinds(
  facts: ContractInternalBindingFacts | null,
  name: string
) {
  const entry = ownMetadata(facts?.kinds, name);

  if (
    !Array.isArray(entry) ||
    !entry.every((kind) => typeof kind === "string")
  ) {
    return null;
  }

  return entry;
}

function bindingSafety(
  facts: ContractInternalBindingFacts | null,
  name: string
) {
  const entry = ownMetadata(facts?.safety, name);

  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return null;
  }

  if (
    typeof entry.exported !== "boolean" ||
    typeof entry.dynamicRead !== "boolean" ||
    typeof entry.hostObserved !== "boolean"
  ) {
    return null;
  }

  return entry;
}

function ownMetadata<T>(
  record: Record<string, T> | null | undefined,
  name: string
) {
  return record && typeof record === "object" && Object.hasOwn(record, name)
    ? record[name]
    : undefined;
}

function violation(reason: string, message: string) {
  const result: InternalBindingEvaluation = { ok: false, reason, message };

  return result;
}

function metadataMissing(name: string) {
  return violation(
    "internal-binding-metadata-missing",
    `内部绑定 ${name} 缺少输入/输出声明种类元数据；请用 buildContract(ast, { internalBindings }) 构建输入契约`
  );
}

function safetyViolation(safety: InternalBindingSafety | undefined) {
  if (!safety) {
    return {
      reason: "internal-binding-metadata-missing",
      message: (name: string) => `内部绑定 ${name} 缺少静态观测面元数据`,
    };
  }

  if (safety.exported) {
    return {
      reason: "internal-binding-exported",
      message: (name: string) => `内部绑定 ${name} 被 export，宿主可观察`,
    };
  }

  if (safety.dynamicRead) {
    return {
      reason: "internal-binding-dynamic-read",
      message: (name: string) =>
        `内部绑定 ${name} 可能被 eval / with / 动态属性读取`,
    };
  }

  if (safety.hostObserved) {
    return {
      reason: "internal-binding-host-observed",
      message: (name: string) => `内部绑定 ${name} 被全局对象成员访问观察`,
    };
  }

  return null;
}

function kindsHaveGlobalProperty(kinds: readonly string[] | null | undefined) {
  return (kinds ?? []).some((kind) => GLOBAL_PROPERTY_KINDS.has(kind));
}

/**
 * 静态观测面扫描：记录每个声明的内部绑定是否被 export、动态读取或通过
 * 全局对象观察。全部为保守近似；命中即拒绝，不做「可能安全」的推断。
 */
function collectInternalBindingSafety(ast: File, names: readonly string[]) {
  const nameSet = new Set(names);
  const safety: Record<string, InternalBindingSafety> = Object.fromEntries(
    names.map((name) => [
      name,
      { exported: false, dynamicRead: false, hostObserved: false },
    ])
  );

  const programBindings = new Map<string, Binding | null | undefined>();

  const programBinding = (scope: Scope, name: string) => {
    if (!programBindings.has(name)) {
      programBindings.set(name, scope.getProgramParent().getBinding(name));
    }

    return programBindings.get(name);
  };

  const isInternalReference = (path: NodePath, name: string) => {
    const binding = path.scope.getBinding(name);

    if (!binding) {
      return true;
    }

    return binding === programBinding(path.scope, name);
  };

  const mark = (name: string, flag: keyof InternalBindingSafety) => {
    const entry = safety[name];

    if (entry) {
      entry[flag] = true;
    }
  };

  const markAll = (flag: keyof InternalBindingSafety) => {
    for (const name of names) {
      mark(name, flag);
    }
  };

  const markReferences = (
    nodePath: NodePath | null | undefined,
    flag: keyof InternalBindingSafety
  ) => {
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

  const markReferencesExported = (nodePath: NodePath | null | undefined) =>
    markReferences(nodePath, "exported");

  const checkGlobalMember = (
    path: NodePath<t.MemberExpression | t.OptionalMemberExpression>
  ) => {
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
  };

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
    MemberExpression: checkGlobalMember,
    OptionalMemberExpression: checkGlobalMember,
    ExportNamedDeclaration(path) {
      for (const specifier of path.node.specifiers) {
        const local =
          "local" in specifier && t.isIdentifier(specifier.local)
            ? specifier.local.name
            : undefined;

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
      const declaration = path.node.declaration;

      if (
        t.isFunctionDeclaration(declaration) ||
        t.isClassDeclaration(declaration)
      ) {
        for (const name of declarationNames(declaration)) {
          if (nameSet.has(name)) {
            mark(name, "exported");
          }
        }
      }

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

function isUnboundIdentifier(
  node: t.Node | null | undefined,
  path: NodePath,
  name: string
) {
  return t.isIdentifier(node, { name }) && !path.scope.getBinding(name);
}

function isGlobalObject(node: t.Node, path: NodePath) {
  if (t.isIdentifier(node)) {
    return (
      GLOBAL_OBJECT_NAMES.has(node.name) && !path.scope.getBinding(node.name)
    );
  }

  if (t.isThisExpression(node)) {
    let current = path.getFunctionParent();

    while (current?.isArrowFunctionExpression()) {
      current = current.parentPath?.getFunctionParent() ?? null;
    }

    return current == null;
  }

  return false;
}

/** `a.b.c` 的根对象是否为全局对象（`globalThis` / `window` / 顶层 `this`）。 */
function isGlobalMemberTarget(node: t.Node, path: NodePath) {
  if (!t.isMemberExpression(node)) {
    return false;
  }

  let root = node.object;

  while (t.isMemberExpression(root)) {
    root = root.object;
  }

  return isGlobalObject(root, path);
}

function staticMemberName(node: t.Node | null | undefined) {
  if (!t.isMemberExpression(node) && !t.isOptionalMemberExpression(node)) {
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

function isModuleExports(node: t.Node | null | undefined) {
  return (
    (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) &&
    staticMemberName(node) === "exports" &&
    t.isIdentifier(node.object, { name: "module" })
  );
}

function isCjsExportTarget(node: t.Node | null | undefined) {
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

function isExportsDefineProperty(path: NodePath<t.CallExpression>) {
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
function hasDanglingReference(ast: File, name: string) {
  let dangling = false;

  const markIfDangling = (path: NodePath) => {
    if (dangling || path.scope.getBinding(name)) {
      return;
    }

    dangling = true;
    path.stop();
  };

  const checkTarget = (path: NodePath, target: t.Node | null | undefined) => {
    if (!target || t.isVariableDeclaration(target)) {
      return;
    }

    for (const identifier of targetIdentifiers(target)) {
      if (identifier.name === name) {
        markIfDangling(path);
        return;
      }
    }
  };

  traverse(ast, {
    ReferencedIdentifier(path) {
      if (path.node.name === name) {
        markIfDangling(path);
      }
    },
    AssignmentExpression(path) {
      checkTarget(path, path.node.left);
    },
    ForInStatement(path) {
      checkTarget(path, path.node.left);
    },
    ForOfStatement(path) {
      checkTarget(path, path.node.left);
    },
  });

  return dangling;
}

function targetIdentifiers(node: t.Node, out: t.Identifier[] = []) {
  if (t.isIdentifier(node)) {
    out.push(node);
    return out;
  }

  if (t.isAssignmentPattern(node)) {
    return targetIdentifiers(node.left, out);
  }

  if (t.isRestElement(node)) {
    return targetIdentifiers(node.argument, out);
  }

  if (t.isArrayPattern(node)) {
    for (const element of node.elements) {
      if (element) targetIdentifiers(element, out);
    }

    return out;
  }

  if (t.isObjectPattern(node)) {
    for (const property of node.properties) {
      if (t.isRestElement(property)) {
        targetIdentifiers(property.argument, out);
      } else if (t.isObjectProperty(property)) {
        targetIdentifiers(property.value, out);
      }
    }
  }

  return out;
}

function collectModuleLinkage(body: t.Statement[]) {
  const entries: ModuleLinkageEntry[] = [];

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
        specifiers: node.specifiers.map((specifier) => {
          const exportKind =
            "exportKind" in specifier ? specifier.exportKind : null;

          return {
            kind: specifier.type,
            local:
              "local" in specifier
                ? exportedName(specifier.local ?? null)
                : null,
            exported: exportedName(specifier.exported),
            ...(exportKind && exportKind !== "value" ? { exportKind } : {}),
          };
        }),
      });
      continue;
    }

    if (t.isExportDefaultDeclaration(node)) {
      entries.push({
        type: "export-default",
        declarationType: node.declaration.type,
        name: declarationName(node.declaration),
      });
      continue;
    }

    if (t.isExportAllDeclaration(node)) {
      const exportKind = "exportKind" in node ? node.exportKind : null;

      entries.push({
        type: "export-all",
        source: node.source.value,
        exported: null,
        ...(exportKind && exportKind !== "value" ? { exportKind } : {}),
      });
    }
  }

  return entries;
}

/** export 说明符的规范名字（Identifier.name 或 StringLiteral.value）。 */
function exportedName(node: t.Node | null) {
  if (t.isIdentifier(node)) {
    return node.name;
  }

  if (t.isStringLiteral(node)) {
    return node.value;
  }

  return null;
}

function describeSpecifier(
  specifier:
    | t.ImportSpecifier
    | t.ImportDefaultSpecifier
    | t.ImportNamespaceSpecifier
) {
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
    imported: t.isIdentifier(specifier.imported)
      ? specifier.imported.name
      : (specifier.imported?.value ?? null),
    importKind: specifier.importKind ?? "value",
  };
}

/** 同一次顶层扫描收集契约名字和可选的声明种类。 */
function collectProgramBindings(
  body: t.Statement[],
  kinds: Map<string, string[]> | null
) {
  const names = new Set<string>();
  function add(name: string, kind: string) {
    names.add(name);
    if (!kinds) return;
    const list = kinds.get(name) ?? [];
    if (!list.includes(kind)) list.push(kind);
    kinds.set(name, list);
  }

  for (const node of body) {
    if (t.isImportDeclaration(node)) {
      for (const specifier of node.specifiers)
        add(specifier.local.name, "import");
      continue;
    }

    const named = t.isExportNamedDeclaration(node);
    const declaration =
      named || t.isExportDefaultDeclaration(node) ? node.declaration : node;
    if (t.isVariableDeclaration(declaration)) {
      for (const name of Object.keys(t.getBindingIdentifiers(declaration))) {
        add(name, declaration.kind);
      }
    } else if (
      t.isFunctionDeclaration(declaration) ||
      t.isClassDeclaration(declaration)
    ) {
      if (declaration.id)
        add(
          declaration.id.name,
          t.isFunctionDeclaration(declaration) ? "function" : "class"
        );
    } else if (named && node.declaration) {
      // 类型等其他具名导出仅参与名字契约。
      for (const name of declarationNames(node.declaration)) names.add(name);
    }
  }

  if (kinds) {
    for (const list of kinds.values()) list.sort();
  }
  return [...names].sort();
}

function declarationNames(declaration: t.Declaration | t.Expression) {
  if (t.isVariableDeclaration(declaration)) {
    return Object.keys(t.getBindingIdentifiers(declaration)).sort();
  }

  const name = declarationName(declaration);

  return name === null ? [] : [name];
}

/** 声明节点的稳定名字；无标识符时返回 null。 */
function declarationName(declaration: t.Node) {
  if (!("id" in declaration)) {
    return null;
  }

  const { id } = declaration;

  return t.isIdentifier(id) ? id.name : null;
}

/** 判断 `checkInternalBindings()` 的第三参数是否是可分离的 options 对象。 */
function isBuildContractOptions(
  value: InternalBindingsPlanLike | undefined
): value is BuildContractOptions {
  return Boolean(
    value != null &&
    !Array.isArray(value) &&
    Object.prototype.hasOwnProperty.call(value, "internalBindings")
  );
}
