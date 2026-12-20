import traverseModule from "@babel/traverse";
import type { Binding, NodePath, Scope } from "@babel/traverse";
import * as t from "@babel/types";
import type { File } from "@babel/types";
import { hashJson } from "@cj/engine/hash.js";

import {
  createExportCallClassifier,
  createReflectionReadClassifier,
  hasDanglingReference,
  isCjsExportTarget,
  isGlobalObject,
  isGlobalReceiver,
  isGlobalTarget,
  staticMemberName,
  violationValuePath,
} from "./contract-targets.js";
import type { ContractExportCallTarget } from "./contract-targets.js";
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
import {
  addedInternalBindingNames,
  isLocalAddedAlias,
  markAssignmentSafety,
  markExportCallSides,
  markResolvedExportCalls,
  markWriteTargets,
  wrappedCallArguments,
} from "./contract-writes.js";
import type { ExportCallMarks } from "./contract-writes.js";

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
const CONTRACT_BINDING_KINDS = new WeakMap<Contract, Map<string, string[]>>();
/** 构建结构契约（directives / moduleLinkage / programBindings）。 */
export function buildContract(ast: File, options: BuildContractOptions = {}) {
  const details = buildContractDetails(
    ast,
    normalizeInternalBindingPlan(options?.internalBindings)
  );
  CONTRACT_BINDING_KINDS.set(details.contract, details.kinds);
  return details.contract;
}
/** 对比输入 / 输出契约，fail-closed 拒绝结构、声明种类或观测面漂移。 */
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
  const outputDetails = buildContractDetails(outputAst, plan);
  const output = outputDetails.contract;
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
    hashJson(input.programBindings) !== hashJson(output.programBindings) ||
    !programBindingKindsMatch(
      contractBindingKinds(input),
      outputDetails.kinds,
      input.programBindings
    )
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
/** 独立的内部绑定契约校验，供无法把 plan 传入 `checkContract` 的调用方使用。 */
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
  return buildContractDetails(ast, plan).contract;
}
function buildContractDetails(
  ast: File,
  plan: Map<string, InternalBindingPermission> | null
) {
  const kinds = new Map<string, string[]>();
  const contract: Contract = {
    directives: ast.program.directives.map(
      (directive) => directive.value.value
    ),
    moduleLinkage: collectModuleLinkage(ast.program.body),
    programBindings: collectProgramBindings(ast, kinds),
  };
  if (plan?.size) {
    const names = [...plan.keys()];
    contract.internalBindingFacts = {
      sourceType: ast.program.sourceType,
      kinds: Object.fromEntries(kinds),
      safety: collectInternalBindingSafety(ast, names, plan),
      permissions: Object.fromEntries(plan),
    };
  }
  return { contract, kinds };
}
function contractBindingKinds(input: Contract | null | undefined) {
  return input && typeof input === "object"
    ? (CONTRACT_BINDING_KINDS.get(input) ?? null)
    : null;
}
function programBindingKindsMatch(
  inputKinds: Map<string, string[]> | null,
  outputKinds: Map<string, string[]> | null,
  names: readonly string[]
) {
  if (!inputKinds || !outputKinds) {
    return false;
  }
  for (const name of names) {
    const input = inputKinds.get(name);
    const output = outputKinds.get(name);
    if (
      !input ||
      !output ||
      kindsSignature(input) !== kindsSignature(output) ||
      kindsHaveGlobalProperty(input) !== kindsHaveGlobalProperty(output)
    ) {
      return false;
    }
  }
  return true;
}
function kindsSignature(kinds: readonly string[]) {
  return [...kinds].sort().join("\u0000");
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
const PLAN_KEYS = new Set(["names", "internal", "added", "removed"]);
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
  const kindMismatch = firstProgramBindingKindMismatch(
    context,
    plan,
    contractBindingKinds(input)
  );
  if (kindMismatch) {
    return kindMismatch;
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
function firstProgramBindingKindMismatch(
  context: BindingPolicyContext,
  plan: Map<string, InternalBindingPermission>,
  fallbackInputKinds: Map<string, string[]> | null
) {
  for (const name of context.inputNames) {
    if (!context.outputNames.has(name) || plan.has(name)) {
      continue;
    }
    const inputKinds =
      bindingKinds(context.inputFacts, name) ??
      fallbackInputKinds?.get(name) ??
      null;
    const outputKinds = bindingKinds(context.outputFacts, name);
    if (!inputKinds || !outputKinds) {
      return metadataMissing(name);
    }
    if (
      kindsHaveGlobalProperty(inputKinds) !==
        kindsHaveGlobalProperty(outputKinds) ||
      kindsSignature(inputKinds) !== kindsSignature(outputKinds)
    ) {
      return violation(
        "internal-binding-declaration-kind",
        `顶层绑定 ${name} 的声明种类或全局属性面发生变化`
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
  if (kindsSignature(inputKinds) !== kindsSignature(outputKinds)) {
    return violation(
      "internal-binding-declaration-kind",
      `内部绑定 ${name} 的声明种类发生变化`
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
function collectAliasNames(
  binding: Binding | null | undefined,
  nameSet: ReadonlySet<string>,
  programBinding: (scope: Scope, name: string) => Binding | null | undefined,
  seen: Set<Binding>
) {
  if (!binding || seen.has(binding)) {
    return [];
  }
  seen.add(binding);
  const identifierName = binding.identifier?.name;
  if (
    identifierName &&
    nameSet.has(identifierName) &&
    binding === programBinding(binding.scope, identifierName)
  ) {
    return [identifierName];
  }
  const found = new Set<string>();
  const collect = (nodePath: NodePath | null | undefined) => {
    if (!nodePath?.node) {
      return;
    }
    if (nodePath.isIdentifier()) {
      const target = nodePath.scope.getBinding(nodePath.node.name);
      if (target) {
        for (const name of collectAliasNames(
          target,
          nameSet,
          programBinding,
          seen
        )) {
          found.add(name);
        }
      } else if (nameSet.has(nodePath.node.name)) {
        found.add(nodePath.node.name);
      }
    } else if (nodePath.isParenthesizedExpression()) {
      collect(nodePath.get("expression"));
    }
  };
  if (binding.path.isVariableDeclarator()) {
    collect(declaratorInitPath(binding.path));
  }
  for (const violation of binding.constantViolations) {
    const valuePath = violationValuePath(violation, binding);
    if (valuePath) {
      collect(valuePath);
    }
  }
  return [...found];
}

function collectInternalBindingSafety(
  ast: File,
  names: readonly string[],
  plan: Map<string, InternalBindingPermission> | null
) {
  const nameSet = new Set(names);
  const addedNames = addedInternalBindingNames(plan);
  const classifyReflection = createReflectionReadClassifier(ast);
  const classifyExportCall = createExportCallClassifier(ast);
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
  const aliasNamesFor = (binding: Binding | null | undefined) =>
    collectAliasNames(binding, nameSet, programBinding, new Set<Binding>());
  const markIdentifier = (
    nodePath: NodePath<t.Identifier>,
    flag: keyof InternalBindingSafety
  ) => {
    const { name } = nodePath.node;
    if (nameSet.has(name) && isInternalReference(nodePath, name)) {
      mark(name, flag);
      return;
    }
    const binding = nodePath.scope.getBinding(name);
    if (!binding) {
      return;
    }
    const aliasNames = aliasNamesFor(binding);
    if (!isLocalAddedAlias(binding, aliasNames, addedNames)) {
      for (const aliasName of aliasNames) {
        mark(aliasName, flag);
      }
      expandBinding(binding, flag);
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
      markIdentifier(nodePath, flag);
      return;
    }
    nodePath.traverse({
      ReferencedIdentifier(path) {
        if (path.isIdentifier()) {
          markIdentifier(path, flag);
        }
      },
    });
  };
  const expandBinding = createBindingExpander(markReferences);
  const markReferencesExported = (nodePath: NodePath | null | undefined) =>
    markReferences(nodePath, "exported");
  const markExportedExpression = (
    nodePath: NodePath | null | undefined,
    seen = new Set<Binding>(),
    depth = 0
  ) => {
    if (!nodePath?.node || depth > 16) {
      return;
    }
    markReferencesExported(nodePath);
    if (!nodePath.isIdentifier()) {
      return;
    }
    const binding = nodePath.scope.getBinding(nodePath.node.name);
    if (!binding || seen.has(binding) || !binding.scope.path.isProgram()) {
      return;
    }
    seen.add(binding);
    const bindingPath = binding.path;
    if (bindingPath.isVariableDeclarator()) {
      markExportedExpression(declaratorInitPath(bindingPath), seen, depth + 1);
    } else if (
      bindingPath.isFunctionDeclaration() ||
      bindingPath.isClassDeclaration()
    ) {
      markReferencesExported(bindingPath);
    }
    for (const violation of binding.constantViolations) {
      const valuePath = violationValuePath(violation, binding);
      if (valuePath) {
        markExportedExpression(valuePath, seen, depth + 1);
      }
    }
  };
  const handleReflectionRead = (
    path: NodePath<t.CallExpression | t.OptionalCallExpression>
  ) => {
    const read = classifyReflection(path);
    if (!read) {
      return;
    }
    if (read.key === null || read.key === "eval" || read.key === "Function") {
      markAll("dynamicRead");
      return;
    }
    if (nameSet.has(read.key)) {
      mark(read.key, "hostObserved");
    }
  };
  const exportCallMarks: ExportCallMarks = {
    markExportedExpression,
    markReferencesExported,
    markReferences,
  };
  traverse(ast, {
    WithStatement() {
      markAll("dynamicRead");
    },
    CallExpression(path) {
      const { callee } = path.node;
      if (
        isUnboundIdentifier(callee, path, "eval") ||
        isUnboundIdentifier(callee, path, "Function") ||
        isGlobalReceiver(callee, path.scope, "eval") ||
        isGlobalReceiver(callee, path.scope, "Function")
      ) {
        markAll("dynamicRead");
      }
      handleReflectionRead(path);
      markExportCallSafety(path, exportCallMarks, classifyExportCall);
    },
    OptionalCallExpression(path) {
      const { callee } = path.node;
      if (
        isGlobalReceiver(callee, path.scope, "eval") ||
        isGlobalReceiver(callee, path.scope, "Function")
      ) {
        markAll("dynamicRead");
      }
      handleReflectionRead(path);
      markExportCallSafety(path, exportCallMarks, classifyExportCall);
    },
    NewExpression(path) {
      if (
        isUnboundIdentifier(path.node.callee, path, "Function") ||
        isGlobalReceiver(path.node.callee, path.scope, "Function")
      ) {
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
      markGlobalMemberRead(path, nameSet, mark, markAll);
    },
    OptionalMemberExpression(path) {
      markGlobalMemberRead(path, nameSet, mark, markAll);
    },
    ExportNamedDeclaration(path) {
      markExportNamedSafety(path, nameSet, mark, markReferencesExported);
    },
    ExportDefaultDeclaration(path) {
      markExportDefaultSafety(path, nameSet, mark, markReferencesExported);
    },
    AssignmentExpression(path) {
      markAssignmentSafety(path, exportCallMarks);
    },
    UpdateExpression(path) {
      markWriteTargets(path.get("argument"), [], path, exportCallMarks);
    },
    UnaryExpression(path) {
      if (path.node.operator === "delete") {
        markWriteTargets(path.get("argument"), [], path, exportCallMarks);
      }
    },
    ForInStatement(path) {
      markWriteTargets(
        path.get("left"),
        [path.get("right")],
        path,
        exportCallMarks
      );
    },
    ForOfStatement(path) {
      markWriteTargets(
        path.get("left"),
        [path.get("right")],
        path,
        exportCallMarks
      );
    },
  });
  return safety;
}

type SafetyMark = (name: string, flag: keyof InternalBindingSafety) => void;
type SafetyMarkAll = (flag: keyof InternalBindingSafety) => void;
type SafetyMarkReferences = (
  nodePath: NodePath | null | undefined,
  flag: keyof InternalBindingSafety
) => void;
type SafetyMarkExported = (nodePath: NodePath | null | undefined) => void;

function markExportCallSafety(
  path: NodePath<t.CallExpression | t.OptionalCallExpression>,
  marks: ExportCallMarks,
  classifyExportCall: (
    path: NodePath<t.CallExpression | t.OptionalCallExpression>
  ) => readonly ContractExportCallTarget[]
) {
  const { callee } = path.node;
  const calleePath = path.get("callee");
  const args = path.get("arguments");
  const target = path.node.arguments[0];
  const cjsTarget = isCjsExportTarget(target, path.scope);
  const globalTarget = isGlobalTarget(target, path);
  if (
    !calleePath.isMemberExpression() &&
    !calleePath.isOptionalMemberExpression()
  ) {
    if (cjsTarget || globalTarget) {
      markResolvedExportCalls(
        classifyExportCall(path),
        args,
        cjsTarget,
        globalTarget,
        marks
      );
    }
    return;
  }
  const receiver = calleePath.node.object;
  const method = staticMemberName(callee);
  if (method === "call" || method === "apply") {
    const resolved = classifyExportCall(path);
    if (resolved.length > 0) {
      const effective = wrappedCallArguments(method, args);
      const effectiveTarget = effective?.[0]?.node;
      const effectiveCjs = isCjsExportTarget(effectiveTarget, path.scope);
      const effectiveGlobal = isGlobalTarget(effectiveTarget, path);
      if (effective && (effectiveCjs || effectiveGlobal)) {
        markResolvedExportCalls(
          resolved,
          effective,
          effectiveCjs,
          effectiveGlobal,
          marks
        );
      } else if (!effective) {
        markExportCallSides(args, [], true, true, marks);
      }
      return;
    }
  }
  if (!method) {
    const globalReceiver =
      isGlobalReceiver(receiver, path.scope, "Object") ||
      isGlobalReceiver(receiver, path.scope, "Reflect");
    if (globalReceiver) {
      markExportCallSides(args, [], cjsTarget, globalTarget, marks);
      return;
    }
    const cjsExport = isCjsExportTarget(receiver, path.scope);
    const hostWrites = isGlobalTarget(receiver, path);
    if (cjsExport || hostWrites) {
      markExportCallSides(args, [], cjsExport, hostWrites, marks);
    }
    return;
  }
  if (
    (method === "defineProperty" || method === "defineProperties") &&
    isGlobalReceiver(receiver, path.scope, "Object") &&
    (cjsTarget || globalTarget)
  ) {
    const descriptor = args[method === "defineProperty" ? 2 : 1];
    markExportCallSides(
      [descriptor],
      [args[1]],
      cjsTarget,
      globalTarget,
      marks
    );
    return;
  }
  if (
    method === "assign" &&
    isGlobalReceiver(receiver, path.scope, "Object") &&
    (cjsTarget || globalTarget)
  ) {
    markExportCallSides(args.slice(1), [], cjsTarget, globalTarget, marks);
    return;
  }
  if (
    (method === "set" || method === "defineProperty") &&
    isGlobalReceiver(receiver, path.scope, "Reflect") &&
    (cjsTarget || globalTarget)
  ) {
    markExportCallSides([args[2]], [args[1]], cjsTarget, globalTarget, marks);
    return;
  }
  if (
    (method === "__defineGetter__" || method === "__defineSetter__") &&
    (isCjsExportTarget(receiver, path.scope) || isGlobalTarget(receiver, path))
  ) {
    markExportCallSides(
      [args[1]],
      [args[0]],
      isCjsExportTarget(receiver, path.scope),
      isGlobalTarget(receiver, path),
      marks
    );
  }
}

/** 沿绑定定义、函数 / 类体与重赋值 RHS 传递标记，防止内部绑定经引用逃逸。 */
function createBindingExpander(markReferences: SafetyMarkReferences) {
  const expandedBindings = new Map<Binding, Set<keyof InternalBindingSafety>>();

  return (binding: Binding, flag: keyof InternalBindingSafety) => {
    let flags = expandedBindings.get(binding);
    if (!flags) {
      flags = new Set();
      expandedBindings.set(binding, flags);
    }
    if (flags.has(flag)) {
      return;
    }
    flags.add(flag);
    const bindingPath = binding.path;
    if (bindingPath.isVariableDeclarator()) {
      markReferences(declaratorInitPath(bindingPath), flag);
    } else if (
      bindingPath.isFunctionDeclaration() ||
      bindingPath.isFunctionExpression() ||
      bindingPath.isClassDeclaration() ||
      bindingPath.isClassExpression()
    ) {
      markReferences(bindingPath, flag);
    }
    for (const violation of binding.constantViolations) {
      const valuePath = violationValuePath(violation, binding);
      if (valuePath) {
        markReferences(valuePath, flag);
      }
    }
  };
}

function markGlobalMemberRead(
  path: NodePath<t.MemberExpression | t.OptionalMemberExpression>,
  nameSet: ReadonlySet<string>,
  mark: SafetyMark,
  markAll: SafetyMarkAll
) {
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
}

function markExportNamedSafety(
  path: NodePath<t.ExportNamedDeclaration>,
  nameSet: ReadonlySet<string>,
  mark: SafetyMark,
  markReferencesExported: SafetyMarkExported
) {
  for (const specifier of path.node.specifiers) {
    const local =
      "local" in specifier && t.isIdentifier(specifier.local)
        ? specifier.local.name
        : undefined;
    if (local && nameSet.has(local)) {
      mark(local, "exported");
    }
  }
  if (!path.node.source) {
    for (const specifierPath of path.get("specifiers")) {
      if (specifierPath.isExportSpecifier()) {
        markReferencesExported(specifierPath.get("local"));
      }
    }
  }
  if (path.node.declaration) {
    for (const name of declarationNames(path.node.declaration)) {
      if (nameSet.has(name)) {
        mark(name, "exported");
      }
    }
    // SAFETY: the declaration guard above guarantees this child path exists.
    markReferencesExported(path.get("declaration") as NodePath);
  }
}

function markExportDefaultSafety(
  path: NodePath<t.ExportDefaultDeclaration>,
  nameSet: ReadonlySet<string>,
  mark: SafetyMark,
  markReferencesExported: SafetyMarkExported
) {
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
}

// SAFETY: VariableDeclarator.init is always a child NodePath.
const declaratorInitPath = (path: NodePath) =>
  path.isVariableDeclarator() ? (path.get("init") as NodePath) : null;
function isUnboundIdentifier(
  node: t.Node | null | undefined,
  path: NodePath,
  name: string
) {
  return t.isIdentifier(node, { name }) && !path.scope.getBinding(name);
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
function collectProgramBindings(ast: File, kinds: Map<string, string[]>) {
  const names = new Set<string>();
  const add = (name: string, kind: string) => {
    names.add(name);
    const list = kinds.get(name) ?? [];
    if (!list.includes(kind)) {
      list.push(kind);
    }
    kinds.set(name, list);
  };
  traverse(ast, {
    Program(path) {
      for (const [name, binding] of Object.entries(path.scope.bindings)) {
        add(name, bindingDeclarationKind(binding));
      }
      path.traverse({
        FunctionDeclaration(functionPath) {
          if (
            !functionPath.node.id ||
            functionPath.getFunctionParent() ||
            functionPath.findParent(
              (parent) => parent.isClass() || parent.isStaticBlock()
            )
          ) {
            return;
          }
          add(functionPath.node.id.name, "function");
        },
      });
      for (const node of path.node.body) {
        if (
          t.isExportNamedDeclaration(node) &&
          node.declaration &&
          !t.isVariableDeclaration(node.declaration) &&
          !t.isFunctionDeclaration(node.declaration) &&
          !t.isClassDeclaration(node.declaration)
        ) {
          for (const name of declarationNames(node.declaration)) {
            add(name, "export");
          }
        }
      }
      path.stop();
    },
  });
  for (const list of kinds.values()) {
    list.sort();
  }
  return [...names].sort();
}
function bindingDeclarationKind(binding: Binding) {
  const path = binding.path;
  if (path.isClassDeclaration() || path.isClassExpression()) {
    return "class";
  }
  if (path.isFunctionDeclaration()) {
    return "function";
  }
  if (
    path.isImportSpecifier() ||
    path.isImportDefaultSpecifier() ||
    path.isImportNamespaceSpecifier()
  ) {
    return "import";
  }
  if (binding.kind === "hoisted") {
    return "function";
  }
  return binding.kind === "module" ? "import" : binding.kind;
}
function declarationNames(declaration: t.Declaration | t.Expression) {
  if (t.isVariableDeclaration(declaration)) {
    return Object.keys(t.getBindingIdentifiers(declaration)).sort();
  }
  const name = declarationName(declaration);
  return name === null ? [] : [name];
}
function declarationName(declaration: t.Node) {
  if (!("id" in declaration)) {
    return null;
  }
  const { id } = declaration;
  return t.isIdentifier(id) ? id.name : null;
}
function isBuildContractOptions(
  value: InternalBindingsPlanLike | undefined
): value is BuildContractOptions {
  return Boolean(
    value != null &&
    !Array.isArray(value) &&
    Object.prototype.hasOwnProperty.call(value, "internalBindings")
  );
}
