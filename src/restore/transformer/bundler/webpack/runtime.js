import * as t from "@babel/types";

import { factoryRefusal, staticMemberName } from "../factory-graph.js";
import { REQUIRE_NAME, RUNTIME_GLOBALS } from "./constants.js";

/** 校验 runtime 的 require 函数形态：缓存 + 标准 factory 调用 + 返回 exports。 */
export function validateRuntime({ requirePath, mapInfo, cacheInfo }) {
  const functionNode = requirePath.node;
  const params = functionNode.params;

  if (params.length !== 1 || !t.isIdentifier(params[0])) {
    return factoryRefusal(
      "unsupported-runtime",
      "runtime-params",
      "__webpack_require__ 必须接收一个模块 id 参数"
    );
  }

  if (!t.isBlockStatement(functionNode.body)) {
    return factoryRefusal(
      "unsupported-runtime",
      "runtime-body",
      "__webpack_require__ 必须使用块体"
    );
  }

  if ((functionNode.body.directives ?? []).length > 0) {
    return factoryRefusal(
      "directive",
      "runtime-directive",
      "__webpack_require__ 体内含 directive"
    );
  }

  const moduleIdParam = params[0].name;
  const invocations = [];
  const hostState = { name: null, unsafe: null, cacheKeyed: false };
  const returnedNames = new Set();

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
    return factoryRefusal(
      "unsupported-runtime",
      hostState.unsafe,
      `runtime 含不支持的 ${hostState.unsafe}`
    );
  }

  if (hostState.name) {
    return factoryRefusal(
      "host-module",
      "runtime-host-reference",
      `runtime 引用未绑定的宿主 ${hostState.name}`
    );
  }

  if (invocations.length !== 1) {
    return factoryRefusal(
      "unsupported-runtime",
      invocations.length === 0
        ? "runtime-invocation"
        : "runtime-invocation-ambiguous",
      "未找到唯一的标准 factory 调用"
    );
  }

  const invocation = invocations[0];
  const moduleBinding = invocation.path.scope.getBinding(
    invocation.moduleIdentifier
  );

  if (
    !moduleBinding ||
    moduleBinding.kind === "param" ||
    moduleBinding.scope?.path?.node !== functionNode
  ) {
    return factoryRefusal(
      "unsupported-runtime",
      "runtime-module-binding",
      "factory 调用的 module 对象不是 require 局部绑定"
    );
  }

  if (!returnedNames.has(invocation.moduleIdentifier)) {
    return factoryRefusal(
      "unsupported-runtime",
      "runtime-return",
      "runtime 未返回被调用模块的 module.exports"
    );
  }

  if (!hostState.cacheKeyed) {
    return factoryRefusal(
      "unsupported-runtime",
      "runtime-cache",
      "runtime 未按模块 id 使用 module cache"
    );
  }

  return {
    ok: true,
    invocation,
    invocationArgNodes: new Set([invocation.requireSelf]),
  };
}

/** 匹配 `map[id](module, module.exports, require)` / `map[id].call(...)`。 */
function matchFactoryInvocation(
  path,
  { mapName, mapBinding, requireName, moduleIdParam }
) {
  const callee = path.node.callee;

  if (!t.isMemberExpression(callee)) {
    return null;
  }

  let style = null;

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

    if (
      !t.isIdentifier(args[0]) ||
      !t.isIdentifier(args[2], { name: requireName }) ||
      !isExportsMember(args[1], args[0].name)
    ) {
      return null;
    }

    return {
      style,
      moduleIdentifier: args[0].name,
      requireSelf: args[2],
    };
  }

  if (args.length !== 4) {
    return null;
  }

  if (
    !t.isIdentifier(args[1]) ||
    !t.isIdentifier(args[3], { name: requireName }) ||
    !isExportsMember(args[0], args[1].name) ||
    !isExportsMember(args[2], args[1].name)
  ) {
    return null;
  }

  return {
    style,
    moduleIdentifier: args[1].name,
    requireSelf: args[3],
  };
}

function isMapMemberBase(node, mapName, mapBinding, path) {
  return Boolean(
    t.isMemberExpression(node) &&
    t.isIdentifier(node.object, { name: mapName }) &&
    path.scope.getBinding(mapName) === mapBinding
  );
}

function isExportsMember(node, identifierName) {
  return Boolean(
    t.isMemberExpression(node) &&
    staticMemberName(node) === "exports" &&
    t.isIdentifier(node.object, { name: identifierName })
  );
}
