import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
  PROTOTYPE_WILDCARD,
} from "@cj/core/utils/globals.js";
import { isAlive } from "@cj/core/utils/path.js";

import { isInitializedBeforeRead } from "../../inline/binding-initialization.js";
import { collectInlineDynamicScope } from "../../inline/program-facts.js";
import type { InlineDynamicScope } from "../../inline/program-facts.js";
import {
  CODE_ANALYSIS_THREW,
  CODE_APPLY_THREW,
  GUARD_ANALYSIS,
  KIND_DESTRUCTURE,
  applySafely,
  candidateFromPath,
  fail,
  isProgramBindingGlobalAliasRisk,
  recordVerdict,
  staticMemberName,
} from "./shared.js";
import type { Es6Context } from "./shared.js";

interface DestructureInfo {
  id: t.Identifier;
  init: t.MemberExpression;
  sourceName: string;
  key: string | null;
  index: number | null;
}

/**
 * (d) 解构。
 *
 * 同一不可变、静态字面量源的多声明符成员读取 → 数组 / 对象解构。数组要求
 * 连续索引、无空洞 / spread、iterator 未被改写；对象要求全为普通数据属性。
 */
export function runDestructuring(context: Es6Context) {
  const candidates: NodePath<t.VariableDeclaration>[] = [];
  const memberWrites = collectGlobalMemberWrites(context.programPath);
  // 动态代码（eval / Function）可以间接改写 iterator；数组解构依赖该协议，
  // 因此与直接写入一样保守拒绝。
  const taint = collectGlobalTaint(context.programPath);
  const dynamicScope = collectInlineDynamicScope(context.programPath);
  const iteratorTampered =
    dynamicScope.hasDynamicCode ||
    dynamicScope.hasDirectEval ||
    dynamicScope.hasWith ||
    hasPrototypeIteratorTamper(taint.prototypeTainted) ||
    hasIteratorTamper(context.programPath);

  context.programPath.traverse({
    VariableDeclaration(path) {
      if (isDestructuringCandidate(path)) {
        candidates.push(path);
      }
    },
  });

  for (const path of candidates) {
    if (!isAlive(path)) {
      continue;
    }

    const candidate = candidateFromPath(path);
    let result: ReturnType<typeof analyzeDestructuring>;

    try {
      result = analyzeDestructuring(
        path,
        iteratorTampered,
        context.programPath,
        memberWrites,
        dynamicScope
      );
    } catch {
      result = fail(GUARD_ANALYSIS, CODE_ANALYSIS_THREW);
    }

    if (!result.ok) {
      recordVerdict(context, candidate, {
        kind: KIND_DESTRUCTURE,
        verdict: "reject",
        check: result.check,
        code: result.code,
      });
      continue;
    }

    const replacement = t.variableDeclarator(
      result.pattern,
      t.identifier(result.sourceName)
    );

    if (
      !applySafely(() => {
        path.node.declarations = [replacement];
      })
    ) {
      recordVerdict(context, candidate, {
        kind: KIND_DESTRUCTURE,
        verdict: "reject",
        check: GUARD_ANALYSIS,
        code: CODE_APPLY_THREW,
      });
      continue;
    }

    recordVerdict(context, candidate, {
      kind: KIND_DESTRUCTURE,
      verdict: "accept",
      check: "static-data-source",
      code: result.sourceKind,
      evidence: { count: result.count },
    });
  }
}

function isDestructuringCandidate(path: NodePath<t.VariableDeclaration>) {
  const declarations = path.node.declarations;

  if (!Array.isArray(declarations) || declarations.length < 2) {
    return false;
  }

  return declarations.every(
    (declarator) =>
      t.isIdentifier(declarator.id) &&
      t.isMemberExpression(declarator.init) &&
      t.isIdentifier(declarator.init.object)
  );
}

function analyzeDestructuring(
  path: NodePath<t.VariableDeclaration>,
  iteratorTampered: boolean,
  programPath: NodePath<t.Program>,
  memberWrites: ReadonlySet<string>,
  dynamicScope?: InlineDynamicScope
) {
  const declarations = path.node.declarations;
  const infos: DestructureInfo[] = [];

  for (const declarator of declarations) {
    const { id, init } = declarator;

    if (
      !t.isIdentifier(id) ||
      !t.isMemberExpression(init) ||
      !t.isIdentifier(init.object)
    ) {
      return fail("supported-shape", "non-static-key");
    }

    infos.push({
      id,
      init,
      sourceName: init.object.name,
      key: staticMemberKey(init),
      index: staticArrayIndex(init),
    });
  }

  if (infos.some((info) => info.key === null)) {
    return fail("supported-shape", "non-static-key");
  }

  const sourceNames = new Set(infos.map((info) => info.sourceName));

  if (sourceNames.size !== 1) {
    return fail("static-data-source", "mixed-source");
  }

  const targetNames = infos.map((info) => info.id.name);

  if (new Set(targetNames).size !== targetNames.length) {
    return fail("unique-target", "duplicate-target");
  }

  // 解构模式不允许同一键出现两次；重复键无法用单个模式表达。
  const keys = infos.map((info) => info.key);

  if (new Set(keys).size !== keys.length) {
    return fail("unique-target", "duplicate-key");
  }

  const sourceName = [...sourceNames][0];

  if (sourceName === undefined) {
    return fail("static-data-source", "non-static-source");
  }

  const binding = path.scope.getBinding(sourceName);

  if (!binding) {
    return fail("static-data-source", "non-static-source");
  }

  if (!binding.constant) {
    return fail("static-data-source", "mutable-source");
  }

  if (
    isProgramBindingGlobalAliasRisk(
      programPath,
      binding,
      memberWrites,
      dynamicScope
    )
  ) {
    return fail("static-data-source", "global-alias");
  }

  if (!isInitializedBeforeRead(binding, path)) {
    return fail("initialization-order", "source-not-initialized");
  }

  const declarator = binding.path;

  if (
    !declarator?.isVariableDeclarator() ||
    !t.isIdentifier(declarator.node.id) ||
    declarator.node.id.name !== sourceName
  ) {
    return fail("static-data-source", "non-static-source");
  }

  const initPath = declarator.get("init");

  if (!initPath?.node) {
    return fail("static-data-source", "non-static-source");
  }

  if (initPath.isArrayExpression()) {
    return analyzeArrayDestructuring(
      infos,
      sourceName,
      binding,
      initPath,
      iteratorTampered
    );
  }

  if (initPath.isObjectExpression()) {
    return analyzeObjectDestructuring(infos, sourceName, initPath);
  }

  return fail("static-data-source", "non-static-source");
}

function analyzeArrayDestructuring(
  infos: DestructureInfo[],
  sourceName: string,
  sourceBinding: Binding,
  initPath: NodePath<t.ArrayExpression>,
  iteratorTampered: boolean
) {
  if (iteratorTampered) {
    return fail("iterator-protocol", "iterator-tampered");
  }

  const elements = initPath.node.elements;

  if (elements.some((element) => element == null)) {
    return fail("array-shape", "array-hole");
  }

  if (elements.some((element) => t.isSpreadElement(element))) {
    return fail("array-shape", "array-spread");
  }

  if (elements.length < infos.length) {
    return fail("array-shape", "array-short");
  }

  for (let index = 0; index < infos.length; index++) {
    if (infos[index]?.index !== index) {
      return fail("array-shape", "non-contiguous-index");
    }
  }

  // 源数组一旦被其它引用暴露，就可能被改写 `length` / 原型 / iterator；
  // 只允许候选读取本身引用源绑定。
  if (!sourceBindingConfinedToCandidate(sourceBinding, infos)) {
    return fail("iterator-protocol", "source-escapes");
  }

  return {
    ok: true as const,
    sourceKind: "array",
    sourceName,
    count: infos.length,
    pattern: t.arrayPattern(infos.map((info) => t.identifier(info.id.name))),
  };
}

function sourceBindingConfinedToCandidate(
  binding: Binding,
  infos: readonly DestructureInfo[]
) {
  const allowed = new Set<t.Node>();

  for (const info of infos) {
    allowed.add(info.init.object);
  }

  for (const reference of binding.referencePaths) {
    if (!isAlive(reference)) {
      continue;
    }

    if (!allowed.has(reference.node)) {
      return false;
    }
  }

  return true;
}

function analyzeObjectDestructuring(
  infos: DestructureInfo[],
  sourceName: string,
  initPath: NodePath<t.ObjectExpression>
) {
  const properties = initPath.node.properties;
  const dataKeys = new Map<string, t.ObjectProperty>();

  for (const property of properties) {
    if (t.isSpreadElement(property)) {
      return fail("static-data-source", "object-spread");
    }

    if (t.isObjectMethod(property)) {
      return fail(
        "descriptor-difference",
        property.kind === "get" || property.kind === "set"
          ? "accessor-source"
          : "method-source"
      );
    }

    if (!t.isObjectProperty(property)) {
      return fail("static-data-source", "non-data-source");
    }

    if (property.computed) {
      return fail("descriptor-difference", "symbol-key");
    }

    const key = staticPropertyKey(property.key);

    if (key === null) {
      return fail("static-data-source", "non-static-key");
    }

    if (key === "__proto__") {
      return fail("descriptor-difference", "proto-key");
    }

    // 对象字面量重复键是合法的（last wins）；两个读取点看到同一个值。
    dataKeys.set(key, property);
  }

  for (const info of infos) {
    if (!dataKeys.has(info.key ?? "")) {
      return fail("static-data-source", "missing-source-property");
    }
  }

  return {
    ok: true as const,
    sourceKind: "object",
    sourceName,
    count: infos.length,
    pattern: t.objectPattern(
      infos.map((info) =>
        t.objectProperty(
          keyNodeFor(info.init.property, info.init.computed),
          t.identifier(info.id.name),
          false,
          true
        )
      )
    ),
  };
}

function staticMemberKey(member: t.MemberExpression | null | undefined) {
  if (!member) {
    return null;
  }

  if (!member.computed) {
    return t.isIdentifier(member.property) ? member.property.name : null;
  }

  if (t.isStringLiteral(member.property)) {
    return member.property.value;
  }

  if (t.isNumericLiteral(member.property)) {
    return String(member.property.value);
  }

  return null;
}

function staticArrayIndex(member: t.MemberExpression | null | undefined) {
  if (!member?.computed) {
    return null;
  }

  if (t.isNumericLiteral(member.property)) {
    return member.property.value;
  }

  if (
    t.isStringLiteral(member.property) &&
    /^(?:0|[1-9]\d*)$/.test(member.property.value)
  ) {
    return Number(member.property.value);
  }

  return null;
}

function staticPropertyKey(node: t.Node) {
  if (t.isIdentifier(node)) {
    return node.name;
  }

  if (t.isStringLiteral(node)) {
    return node.value;
  }

  if (t.isNumericLiteral(node)) {
    return String(node.value);
  }

  return null;
}

function keyNodeFor(property: t.Node, computed: boolean) {
  if (!computed && t.isIdentifier(property)) {
    return t.identifier(property.name);
  }

  if (t.isStringLiteral(property)) {
    return t.stringLiteral(property.value);
  }

  if (t.isNumericLiteral(property)) {
    return t.numericLiteral(property.value);
  }

  return t.identifier("__unsupported_key__");
}

/**
 * 静态检测可能改写 `Array.prototype[Symbol.iterator]` 的写入。
 *
 * 数组解构依赖 iterator 协议；只接受能证明未被改写的情形。任何对
 * `Array.prototype` 命名空间的写入、`Symbol.iterator` 写入或
 * `defineProperty` / `Reflect.set` 相关调用都保守拒绝。
 */
function hasIteratorTamper(programPath: NodePath<t.Program>) {
  let tampered = false;

  programPath.traverse({
    AssignmentExpression(path) {
      if (isIteratorWriteTarget(path.node.left)) {
        tampered = true;
      }
    },
    UpdateExpression(path) {
      if (isIteratorWriteTarget(path.node.argument)) {
        tampered = true;
      }
    },
    UnaryExpression(path) {
      if (
        path.node.operator === "delete" &&
        isIteratorWriteTarget(path.node.argument)
      ) {
        tampered = true;
      }
    },
    CallExpression(path) {
      if (isIteratorDefinitionCall(path.node)) {
        tampered = true;
      }
    },
  });

  return tampered;
}

/** 原型通配写入、数组索引键或迭代器协议方法被改写时，数组解构的协议不再可信。 */
function hasPrototypeIteratorTamper(prototypeTainted: ReadonlySet<string>) {
  if (prototypeTainted.has(PROTOTYPE_WILDCARD)) {
    return true;
  }

  for (const name of prototypeTainted) {
    if (
      ITERATOR_PROTOCOL_METHOD_NAMES.has(name) ||
      ARRAY_INDEX_KEY.test(name)
    ) {
      return true;
    }
  }

  return false;
}

const ITERATOR_PROTOCOL_METHOD_NAMES: ReadonlySet<string> = new Set([
  "next",
  "return",
  "throw",
]);

const ARRAY_INDEX_KEY = /^(?:0|[1-9]\d*)$/;

function isIteratorWriteTarget(node: t.Node | null | undefined) {
  if (!t.isMemberExpression(node) && !t.isOptionalMemberExpression(node)) {
    return false;
  }

  if (isSymbolIterator(node.property, node.computed)) {
    return true;
  }

  return isArrayPrototype(node.object);
}

function isSymbolIterator(node: t.Node, computed: boolean) {
  return computed && isSymbolIteratorReference(node);
}

/** `Symbol.iterator` / `Symbol["iterator"]` 引用。 */
function isSymbolIteratorReference(node: t.Node | null | undefined) {
  if (!t.isMemberExpression(node)) {
    return false;
  }

  if (!t.isIdentifier(node.object, { name: "Symbol" })) {
    return false;
  }

  if (!node.computed) {
    return t.isIdentifier(node.property, { name: "iterator" });
  }

  return (
    t.isIdentifier(node.property, { name: "iterator" }) ||
    t.isStringLiteral(node.property, { value: "iterator" })
  );
}

function isArrayPrototype(node: t.Node | null | undefined) {
  return (
    t.isMemberExpression(node) &&
    t.isIdentifier(node.object, { name: "Array" }) &&
    !node.computed &&
    t.isIdentifier(node.property, { name: "prototype" })
  );
}

function isIteratorDefinitionCall(node: t.Node | null | undefined) {
  if (!t.isCallExpression(node) || !t.isMemberExpression(node.callee)) {
    return false;
  }

  if (!t.isIdentifier(node.callee.object)) {
    return false;
  }

  const receiver = node.callee.object.name;
  const method = staticMemberName(node.callee);

  if (
    (receiver !== "Object" && receiver !== "Reflect") ||
    (method !== "defineProperty" &&
      method !== "defineProperties" &&
      method !== "set")
  ) {
    return false;
  }

  return node.arguments.some(
    (argument) =>
      isArrayPrototype(argument) || isSymbolIteratorReference(argument)
  );
}
