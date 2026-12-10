import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import { factoryRefusal, staticMemberName } from "../factory-graph.js";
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
    moduleIdParam,
  }: {
    readonly mapName: string;
    readonly mapBinding: Binding;
    readonly requireName: string;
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
      !t.isIdentifier(requireArgument, { name: requireName }) ||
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
    !t.isIdentifier(requireArgument, { name: requireName }) ||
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

function refusal(...args: Parameters<typeof factoryRefusal>) {
  return factoryRefusal(...args);
}
