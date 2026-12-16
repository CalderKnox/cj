import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import {
  eagerCallRefusal,
  factoryRefusal,
  staticMemberName,
} from "../factory-graph.js";
import { REQUIRE_NAME, RUNTIME_GLOBALS } from "./constants.js";

/** A statically identified standard factory invocation. */
export interface FactoryInvocation {
  readonly path: NodePath<t.CallExpression>;
  readonly style: "plain" | "call";
  readonly moduleIdentifier: string;
  readonly requireSelf: t.Identifier;
}

/** Accepted runtime validation with the matched invocation details. */
export interface RuntimeValidationResult {
  readonly ok: true;
  readonly invocation: FactoryInvocation;
  readonly invocationArgNodes: Set<t.Node>;
}

interface RuntimeHostState {
  name: string | null;
  unsafe: string | null;
  cacheKeyed: boolean;
}

/** 校验 runtime 的 require 函数形态：缓存 + 标准 factory 调用 + 返回 exports。 */
export function validateRuntime({
  requirePath,
  mapInfo,
  cacheInfo,
}: {
  readonly requirePath: NodePath<t.Function>;
  readonly mapInfo: { readonly mapName: string; readonly mapBinding: Binding };
  readonly cacheInfo: { readonly cacheBinding: Binding };
}) {
  const functionNode = requirePath.node;
  const params = functionNode.params;

  if (functionNode.async || functionNode.generator) {
    return refusal(
      "unsupported-runtime",
      "runtime-function-shape",
      "__webpack_require__ 不能是 async / generator"
    );
  }

  const requireBinding = requirePath.scope.getBinding(REQUIRE_NAME);

  if (!requireBinding) {
    return refusal(
      "unsupported-runtime",
      "require-binding",
      "__webpack_require__ 绑定无法解析"
    );
  }

  const parameter = params[0];

  if (params.length !== 1 || !parameter || !t.isIdentifier(parameter)) {
    return refusal(
      "unsupported-runtime",
      "runtime-params",
      "__webpack_require__ 必须接收一个模块 id 参数"
    );
  }

  if (!t.isBlockStatement(functionNode.body)) {
    return refusal(
      "unsupported-runtime",
      "runtime-body",
      "__webpack_require__ 必须使用块体"
    );
  }

  if ((functionNode.body.directives ?? []).length > 0) {
    return refusal(
      "directive",
      "runtime-directive",
      "__webpack_require__ 体内含 directive"
    );
  }

  const moduleIdParam = parameter.name;

  if (moduleIdParam === REQUIRE_NAME) {
    return refusal(
      "unsupported-runtime",
      "runtime-params",
      "__webpack_require__ 参数不能与函数名同名"
    );
  }
  const invocations: FactoryInvocation[] = [];
  const hostState: RuntimeHostState = {
    name: null,
    unsafe: null,
    cacheKeyed: false,
  };
  const returnedNames = new Set<string>();

  requirePath.traverse({
    CallExpression(path) {
      const match = matchFactoryInvocation(path, {
        mapName: mapInfo.mapName,
        mapBinding: mapInfo.mapBinding,
        requireName: REQUIRE_NAME,
        requireBinding,
        moduleIdParam,
      });

      if (match) {
        invocations.push({ path, ...match });
      }
    },

    MemberExpression(path) {
      if (
        t.isIdentifier(path.node.object, {
          name: cacheInfo.cacheBinding.identifier?.name,
        }) &&
        path.node.computed &&
        t.isIdentifier(path.node.property, { name: moduleIdParam }) &&
        path.scope.getBinding(path.node.object.name) === cacheInfo.cacheBinding
      ) {
        hostState.cacheKeyed = true;
      }
    },

    ReturnStatement(path) {
      const argument = path.node.argument;

      if (
        argument &&
        t.isMemberExpression(argument) &&
        staticMemberName(argument) === "exports" &&
        t.isIdentifier(argument.object)
      ) {
        returnedNames.add(argument.object.name);
      }
    },

    ThisExpression() {
      hostState.unsafe = "runtime-this";
    },

    WithStatement() {
      hostState.unsafe = "runtime-dynamic-scope";
    },

    ImportExpression() {
      hostState.unsafe = "runtime-dynamic-import";
    },

    ReferencedIdentifier(path) {
      if (!path.isIdentifier()) {
        return;
      }

      if (hostState.name) {
        return;
      }

      const { name } = path.node;

      if (path.scope.getBinding(name) || RUNTIME_GLOBALS.has(name)) {
        return;
      }

      hostState.name = name;
    },
  });

  if (hostState.unsafe) {
    return refusal(
      "unsupported-runtime",
      hostState.unsafe,
      `runtime 含不支持的 ${hostState.unsafe}`
    );
  }

  if (hostState.name) {
    return refusal(
      "host-module",
      "runtime-host-reference",
      `runtime 引用未绑定的宿主 ${hostState.name}`
    );
  }

  if (invocations.length !== 1) {
    return refusal(
      "unsupported-runtime",
      invocations.length === 0
        ? "runtime-invocation"
        : "runtime-invocation-ambiguous",
      "未找到唯一的标准 factory 调用"
    );
  }

  const invocation = invocations[0];

  if (!invocation) {
    return refusal(
      "unsupported-runtime",
      "runtime-invocation",
      "未找到唯一的标准 factory 调用"
    );
  }

  const moduleBinding = invocation.path.scope.getBinding(
    invocation.moduleIdentifier
  );

  if (
    !moduleBinding ||
    moduleBinding.kind === "param" ||
    moduleBinding.scope?.path?.node !== functionNode
  ) {
    return refusal(
      "unsupported-runtime",
      "runtime-module-binding",
      "factory 调用的 module 对象不是 require 局部绑定"
    );
  }

  if (!returnedNames.has(invocation.moduleIdentifier)) {
    return refusal(
      "unsupported-runtime",
      "runtime-return",
      "runtime 未返回被调用模块的 module.exports"
    );
  }

  const cacheIssue = validateCacheStructure({
    requirePath,
    invocation,
    moduleBinding,
    cacheBinding: cacheInfo.cacheBinding,
    moduleIdParam,
  });

  if (cacheIssue) {
    return cacheIssue;
  }

  if (!hostState.cacheKeyed) {
    return refusal(
      "unsupported-runtime",
      "runtime-cache",
      "runtime 未按模块 id 使用 module cache"
    );
  }

  const result: RuntimeValidationResult = {
    ok: true,
    invocation,
    invocationArgNodes: new Set([invocation.requireSelf]),
  };

  return result;
}

/** 匹配 `map[id](module, module.exports, require)` / `map[id].call(...)`。 */
function matchFactoryInvocation(
  path: NodePath<t.CallExpression>,
  {
    mapName,
    mapBinding,
    requireName,
    requireBinding,
    moduleIdParam,
  }: {
    readonly mapName: string;
    readonly mapBinding: Binding;
    readonly requireName: string;
    readonly requireBinding: Binding;
    readonly moduleIdParam: string;
  }
) {
  const callee = path.node.callee;

  if (!t.isMemberExpression(callee)) {
    return null;
  }

  let style: "plain" | "call" | null = null;

  if (isMapMemberBase(callee, mapName, mapBinding, path)) {
    style = "plain";
  } else if (
    t.isMemberExpression(callee.object) &&
    staticMemberName(callee) === "call" &&
    isMapMemberBase(callee.object, mapName, mapBinding, path)
  ) {
    style = "call";
  } else {
    return null;
  }

  const mapMember = style === "plain" ? callee : callee.object;

  if (
    !t.isMemberExpression(mapMember) ||
    !mapMember.computed ||
    !t.isIdentifier(mapMember.property, { name: moduleIdParam })
  ) {
    return null;
  }

  const args = path.node.arguments;

  if (args.some((argument) => t.isSpreadElement(argument))) {
    return null;
  }

  if (style === "plain") {
    if (args.length !== 3) {
      return null;
    }

    const moduleArgument = args[0];
    const exportsArgument = args[1];
    const requireArgument = args[2];

    if (
      !moduleArgument ||
      !exportsArgument ||
      !requireArgument ||
      !t.isIdentifier(moduleArgument) ||
      !t.isIdentifier(requireArgument) ||
      !isRequireBindingReference(
        requireArgument,
        path,
        requireName,
        requireBinding
      ) ||
      !isExportsMember(exportsArgument, moduleArgument.name)
    ) {
      return null;
    }

    return {
      style,
      moduleIdentifier: moduleArgument.name,
      requireSelf: requireArgument,
    };
  }

  if (args.length !== 4) {
    return null;
  }

  const exportsArgument = args[0];
  const moduleArgument = args[1];
  const moduleExportsArgument = args[2];
  const requireArgument = args[3];

  if (
    !exportsArgument ||
    !moduleArgument ||
    !moduleExportsArgument ||
    !requireArgument ||
    !t.isIdentifier(moduleArgument) ||
    !t.isIdentifier(requireArgument) ||
    !isRequireBindingReference(
      requireArgument,
      path,
      requireName,
      requireBinding
    ) ||
    !isExportsMember(exportsArgument, moduleArgument.name) ||
    !isExportsMember(moduleExportsArgument, moduleArgument.name)
  ) {
    return null;
  }

  return {
    style,
    moduleIdentifier: moduleArgument.name,
    requireSelf: requireArgument,
  };
}

interface CacheStructureInput {
  readonly requirePath: NodePath<t.Function>;
  readonly invocation: FactoryInvocation;
  readonly moduleBinding: Binding;
  readonly cacheBinding: Binding;
  readonly moduleIdParam: string;
}

/**
 * 证明 runtime 的缓存与调用形态足以支撑静态展开：
 * - factory 调用位于 require 体的立即执行路径上；
 * - cache 初始化为空对象，且 module 先被写入 cache[moduleId]；
 * - 调用前存在按 moduleId 返回缓存 exports 的分支；
 * - 调用后直接返回 module.exports。
 */
function validateCacheStructure({
  requirePath,
  invocation,
  moduleBinding,
  cacheBinding,
  moduleIdParam,
}: CacheStructureInput) {
  if (eagerCallRefusal(invocation.path, requirePath)) {
    return refusal(
      "unsupported-runtime",
      "runtime-invocation-deferred",
      "factory 调用不在 require 的立即执行路径上"
    );
  }

  const bodyPath = requirePath.get("body");

  if (!bodyPath.isBlockStatement()) {
    return refusal(
      "unsupported-runtime",
      "runtime-body",
      "__webpack_require__ 必须使用块体"
    );
  }

  const statements = bodyPath.get("body");
  const invocationStatement = invocation.path.getStatementParent();
  const invocationIndex = statements.findIndex(
    (statement) => statement.node === invocationStatement?.node
  );

  if (
    !invocationStatement ||
    invocationStatement.parentPath?.node !== bodyPath.node ||
    invocationIndex < 0
  ) {
    return refusal(
      "unsupported-runtime",
      "runtime-invocation-deferred",
      "factory 调用必须是 require 体的直接语句"
    );
  }

  if (
    !invocationStatement.isExpressionStatement() ||
    invocationStatement.node.expression !== invocation.path.node
  ) {
    return refusal(
      "unsupported-runtime",
      "runtime-invocation-deferred",
      "factory 调用必须是独立表达式语句"
    );
  }

  const cacheName = cacheBinding.identifier?.name;

  if (!cacheName || !cacheBinding.constant) {
    return refusal(
      "unsupported-runtime",
      "runtime-cache",
      "module cache 绑定必须不可变"
    );
  }

  if (!isCacheDeclaration(cacheBinding)) {
    return refusal(
      "unsupported-runtime",
      "runtime-cache",
      "module cache 必须初始化为空对象字面量"
    );
  }

  const moduleInit = validateModuleInitialization({
    moduleBinding,
    cacheBinding,
    cacheName,
    moduleIdParam,
    bodyNode: bodyPath.node,
    statements,
    invocationIndex,
  });

  if (!moduleInit.ok) {
    return moduleInit;
  }

  if (
    findCacheHitBranch(
      statements,
      moduleInit.index,
      cacheBinding,
      cacheName,
      moduleIdParam
    ) === null
  ) {
    return refusal(
      "unsupported-runtime",
      "runtime-cache",
      "runtime 缺少按模块 id 返回缓存 exports 的入口"
    );
  }

  if (invocationIndex !== moduleInit.index + 1) {
    return refusal(
      "unsupported-runtime",
      "runtime-body",
      "module 初始化后必须立即调用 factory"
    );
  }

  if (
    !returnsModuleExportsAfterInvocation(
      statements,
      invocationIndex,
      invocation.moduleIdentifier,
      moduleBinding
    )
  ) {
    return refusal(
      "unsupported-runtime",
      "runtime-return",
      "runtime 未在调用后直接返回 module.exports"
    );
  }

  return null;
}

function isCacheDeclaration(cacheBinding: Binding) {
  const path = cacheBinding.path;

  if (!path.isVariableDeclarator()) {
    return false;
  }

  const init = path.node.init;

  return Boolean(
    init &&
    t.isObjectExpression(init) &&
    init.properties.length === 0 &&
    path.parentPath?.isVariableDeclaration() &&
    path.parentPath.node.declarations.length === 1
  );
}

function validateModuleInitialization({
  moduleBinding,
  cacheBinding,
  cacheName,
  moduleIdParam,
  bodyNode,
  statements,
  invocationIndex,
}: {
  readonly moduleBinding: Binding;
  readonly cacheBinding: Binding;
  readonly cacheName: string;
  readonly moduleIdParam: string;
  readonly bodyNode: t.BlockStatement;
  readonly statements: readonly NodePath[];
  readonly invocationIndex: number;
}) {
  const declarator = moduleBinding.path;

  if (!declarator.isVariableDeclarator()) {
    return refusal(
      "unsupported-runtime",
      "runtime-cache",
      "module 必须在变量声明中初始化为 cache 槽位"
    );
  }

  const declaration = declarator.parentPath;

  if (
    !declaration?.isVariableDeclaration() ||
    declaration.parentPath?.node !== bodyNode ||
    declaration.node.declarations.length !== 1
  ) {
    return refusal(
      "unsupported-runtime",
      "runtime-cache",
      "module 声明必须是 require 体的单一 declarator 语句"
    );
  }

  const statementIndex = statements.findIndex(
    (statement) => statement.node === declaration.node
  );

  if (statementIndex < 0 || statementIndex >= invocationIndex) {
    return refusal(
      "unsupported-runtime",
      "runtime-cache",
      "module 必须在 factory 调用之前写入 cache"
    );
  }

  if (declarator.scope.getBinding(cacheName) !== cacheBinding) {
    return refusal(
      "unsupported-runtime",
      "runtime-cache",
      "module 初始化必须写入当前 runtime cache"
    );
  }

  const init = unwrapParenthesized(declarator.node.init);

  if (
    !t.isAssignmentExpression(init) ||
    init.operator !== "=" ||
    !isCacheMemberNode(init.left, cacheName, moduleIdParam) ||
    !isModuleExportsObject(init.right)
  ) {
    return refusal(
      "unsupported-runtime",
      "runtime-cache",
      "module 初始化必须写入 cache[moduleId] = { exports: {} }"
    );
  }

  return { ok: true as const, index: statementIndex };
}

function findCacheHitBranch(
  statements: readonly NodePath[],
  hitLimit: number,
  cacheBinding: Binding,
  cacheName: string,
  moduleIdParam: string
) {
  const aliases = new Set<Binding>();
  let hitIndex: number | null = null;

  for (let index = 0; index < hitLimit; index += 1) {
    const statement = statements[index];

    if (!statement || hitIndex !== null) {
      return null;
    }

    if (statement.isIfStatement()) {
      if (
        !returnsCachedExports(
          statement,
          cacheBinding,
          cacheName,
          moduleIdParam,
          aliases
        )
      ) {
        return null;
      }

      hitIndex = index;
      continue;
    }

    if (
      !collectCacheAliases(
        statement,
        cacheBinding,
        cacheName,
        moduleIdParam,
        aliases
      )
    ) {
      return null;
    }
  }

  return hitIndex;
}

function returnsCachedExports(
  path: NodePath<t.IfStatement>,
  cacheBinding: Binding,
  cacheName: string,
  moduleIdParam: string,
  aliases: ReadonlySet<Binding>
) {
  if (
    path.node.alternate ||
    !isCacheHitTest(
      path.get("test"),
      cacheBinding,
      cacheName,
      moduleIdParam,
      aliases
    )
  ) {
    return false;
  }

  const returned = singleReturnStatement(path.get("consequent"));

  if (!returned) {
    return false;
  }

  const argument = returned.node.argument;

  if (
    !t.isMemberExpression(argument) ||
    staticMemberName(argument) !== "exports"
  ) {
    return false;
  }

  const { object } = argument;

  if (isCacheMemberNode(object, cacheName, moduleIdParam)) {
    return returned.scope.getBinding(cacheName) === cacheBinding;
  }

  if (t.isIdentifier(object)) {
    const binding = returned.scope.getBinding(object.name);

    return Boolean(binding && aliases.has(binding));
  }

  return false;
}

function singleReturnStatement(path: NodePath) {
  if (path.isReturnStatement()) {
    return path;
  }

  if (!path.isBlockStatement()) {
    return null;
  }

  const [only] = path.get("body");

  return only?.isReturnStatement() ? only : null;
}

function isCacheHitTest(
  path: NodePath,
  cacheBinding: Binding,
  cacheName: string,
  moduleIdParam: string,
  aliases: ReadonlySet<Binding>
) {
  const node = unwrapParenthesized(path.node);

  if (!node) {
    return false;
  }

  if (t.isMemberExpression(node)) {
    return (
      isCacheMemberNode(node, cacheName, moduleIdParam) &&
      path.scope.getBinding(cacheName) === cacheBinding
    );
  }

  if (t.isIdentifier(node)) {
    return isAliasBinding(path, node, aliases);
  }

  if (
    t.isBinaryExpression(node) &&
    (node.operator === "!==" || node.operator === "!=")
  ) {
    const leftHit = isCacheHitOperand(
      path,
      node.left,
      cacheBinding,
      cacheName,
      moduleIdParam,
      aliases
    );
    const rightHit = isCacheHitOperand(
      path,
      node.right,
      cacheBinding,
      cacheName,
      moduleIdParam,
      aliases
    );

    return (
      (leftHit && isUndefinedReference(path, node.right)) ||
      (rightHit && isUndefinedReference(path, node.left))
    );
  }

  return false;
}

function isCacheHitOperand(
  path: NodePath,
  node: t.Node,
  cacheBinding: Binding,
  cacheName: string,
  moduleIdParam: string,
  aliases: ReadonlySet<Binding>
) {
  if (isAliasBinding(path, node, aliases)) {
    return true;
  }

  return Boolean(
    t.isMemberExpression(node) &&
    isCacheMemberNode(node, cacheName, moduleIdParam) &&
    path.scope.getBinding(cacheName) === cacheBinding
  );
}

function isAliasBinding(
  path: NodePath,
  node: t.Node,
  aliases: ReadonlySet<Binding>
) {
  if (!t.isIdentifier(node)) {
    return false;
  }

  const binding = path.scope.getBinding(node.name);

  return Boolean(binding && aliases.has(binding));
}

function isUndefinedReference(path: NodePath, node: t.Node) {
  return Boolean(
    t.isIdentifier(node, { name: "undefined" }) &&
    !path.scope.getBinding("undefined")
  );
}

function collectCacheAliases(
  statementPath: NodePath,
  cacheBinding: Binding,
  cacheName: string,
  moduleIdParam: string,
  aliases: Set<Binding>
) {
  if (
    !statementPath.isVariableDeclaration() ||
    statementPath.node.declarations.length !== 1
  ) {
    return false;
  }

  const [declarator] = statementPath.get("declarations");

  if (!declarator?.isVariableDeclarator()) {
    return false;
  }

  const { id } = declarator.node;
  const init = unwrapParenthesized(declarator.node.init);

  if (
    !t.isIdentifier(id) ||
    !init ||
    !isCacheMemberNode(init, cacheName, moduleIdParam) ||
    declarator.scope.getBinding(cacheName) !== cacheBinding
  ) {
    return false;
  }

  const binding = declarator.scope.getBinding(id.name);

  if (binding?.identifier !== id) {
    return false;
  }

  aliases.add(binding);
  return true;
}

function returnsModuleExportsAfterInvocation(
  statements: readonly NodePath[],
  invocationIndex: number,
  moduleName: string,
  moduleBinding: Binding
) {
  const tail = statements.slice(invocationIndex + 1);

  if (tail.length !== 1) {
    return false;
  }

  const statement = tail[0];

  if (!statement?.isReturnStatement()) {
    return false;
  }

  const argumentPath = statement.get("argument");

  if (
    !argumentPath?.isMemberExpression() ||
    staticMemberName(argumentPath.node) !== "exports"
  ) {
    return false;
  }

  const objectPath = argumentPath.get("object");

  return Boolean(
    objectPath.isIdentifier() &&
    objectPath.node.name === moduleName &&
    objectPath.scope.getBinding(moduleName) === moduleBinding
  );
}

function isCacheMemberNode(
  node: t.Node | null | undefined,
  cacheName: string,
  moduleIdParam: string
) {
  return Boolean(
    t.isMemberExpression(node) &&
    node.computed &&
    t.isIdentifier(node.object, { name: cacheName }) &&
    t.isIdentifier(node.property, { name: moduleIdParam })
  );
}

function isModuleExportsObject(node: t.Node | null | undefined) {
  const value = unwrapParenthesized(node);

  if (!t.isObjectExpression(value) || value.properties.length !== 1) {
    return false;
  }

  const [property] = value.properties;

  if (
    !property ||
    !t.isObjectProperty(property) ||
    property.computed ||
    !(
      t.isIdentifier(property.key, { name: "exports" }) ||
      t.isStringLiteral(property.key, { value: "exports" })
    )
  ) {
    return false;
  }

  const exportsValue = unwrapParenthesized(property.value);

  return Boolean(
    t.isObjectExpression(exportsValue) && exportsValue.properties.length === 0
  );
}

function unwrapParenthesized(node: t.Node | null | undefined) {
  if (t.isParenthesizedExpression(node)) {
    return unwrapParenthesized(node.expression);
  }

  return node ?? null;
}

function isMapMemberBase(
  node: t.Node | null | undefined,
  mapName: string,
  mapBinding: Binding,
  path: NodePath
) {
  return Boolean(
    t.isMemberExpression(node) &&
    t.isIdentifier(node.object, { name: mapName }) &&
    path.scope.getBinding(mapName) === mapBinding
  );
}

function isExportsMember(
  node: t.Node | null | undefined,
  identifierName: string
) {
  return Boolean(
    t.isMemberExpression(node) &&
    staticMemberName(node) === "exports" &&
    t.isIdentifier(node.object, { name: identifierName })
  );
}

function isRequireBindingReference(
  node: t.Node | null | undefined,
  path: NodePath,
  requireName: string,
  requireBinding: Binding
) {
  return Boolean(
    t.isIdentifier(node, { name: requireName }) &&
    path.scope.getBinding(requireName) === requireBinding
  );
}

function refusal(...args: Parameters<typeof factoryRefusal>) {
  return factoryRefusal(...args);
}
