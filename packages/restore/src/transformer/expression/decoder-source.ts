import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { generate } from "@cj/core/utils/babel.js";

/**
 * 沙箱运行时防线：候选函数的静态门禁允许在局部值上做动态键访问，无法
 * 静态排除运行期借 `x[key]` 取得内置构造器（如 `[].constructor.constructor`）
 * 或经原型链改写宿主可见状态。这里在候选源码之前禁用 Function 构造器
 * 的入口并冻结标准构造器 / 原型 / 全局对象；任何尝试改写都会抛错并使
 * 候选整体失败（fail-closed），不会替换原程序。
 */
export const SANDBOX_HARDENING_SOURCE = String.raw`(function () {
  "use strict";
  var freeze = Object.freeze;
  var defineProperty = Object.defineProperty;
  defineProperty(Function.prototype, "constructor", {
    value: void 0,
    writable: false,
    enumerable: false,
    configurable: false
  });
  var names = [
    "Object",
    "Function",
    "Array",
    "String",
    "Number",
    "Boolean",
    "BigInt",
    "Symbol",
    "Date",
    "RegExp",
    "Error",
    "EvalError",
    "RangeError",
    "ReferenceError",
    "SyntaxError",
    "TypeError",
    "URIError",
    "Map",
    "Set",
    "WeakMap",
    "WeakSet",
    "WeakRef",
    "FinalizationRegistry",
    "Promise",
    "ArrayBuffer",
    "DataView",
    "Int8Array",
    "Uint8Array",
    "Uint8ClampedArray",
    "Int16Array",
    "Uint16Array",
    "Int32Array",
    "Uint32Array",
    "Float32Array",
    "Float64Array",
    "BigInt64Array",
    "BigUint64Array",
    "Math",
    "JSON",
    "Reflect",
    "Intl"
  ];
  for (var i = 0; i < names.length; i++) {
    var value = globalThis[names[i]];
    if (
      value === null ||
      value === undefined ||
      (typeof value !== "object" && typeof value !== "function")
    ) {
      continue;
    }
    freeze(value);
    if (
      typeof value === "function" &&
      value.prototype &&
      typeof value.prototype === "object"
    ) {
      freeze(value.prototype);
    }
  }
})();`;

/** 已解析、可在沙箱中重放的候选函数。 */
export interface ResolvedSandboxFunction {
  binding: Binding | null;
  functionNode: t.Function;
  functionPath: NodePath<t.Function>;
  params: readonly t.Node[];
  dependencies?: string[];
}

/**
 * 把候选函数 + 常量实参拼成独立、可在沙箱中执行的源码。
 *
 * 函数声明直接用原名调用；变量绑定的函数表达式用一个内部临时名包装；
 * 常量池 / 别名解析出的函数表达式没有绑定，同样用临时名包装。
 */
export function buildSandboxSource(
  resolved: ResolvedSandboxFunction,
  argumentNodes: readonly t.Node[]
) {
  return assembleSource(resolved, argumentNodes, []);
}

/**
 * 在候选函数之外，先声明依赖闭包（顶层纯 helper / 只读常量表）。
 *
 * 依赖顺序由 `collectDecoderDependencies` 按“依赖先于使用”给出；函数声明
 * 本身会提升，因此该顺序对函数声明并不敏感，对 `const` 数据依赖则保证
 * 初始化器不会在声明前求值。
 *
 */
export function buildBundledSandboxSource(
  resolved: ResolvedSandboxFunction,
  argumentNodes: readonly t.Node[],
  declarations: readonly string[]
) {
  return assembleSource(resolved, argumentNodes, declarations);
}

function assembleSource(
  resolved: ResolvedSandboxFunction,
  argumentNodes: readonly t.Node[],
  declarations: readonly string[]
) {
  const { binding, functionNode } = resolved;
  const args = argumentNodes.map((node) => generate(node)).join(", ");
  const prelude = declarations.length > 0 ? `${declarations.join("\n")}\n` : "";
  const header = `"use strict";\n${SANDBOX_HARDENING_SOURCE}\n`;
  const bindingPath = binding?.path;

  if (binding && bindingPath?.isFunctionDeclaration()) {
    const { name } = binding.identifier;

    return `${header}${prelude}${generate(functionNode)}\n${name}(${args});`;
  }

  if (
    bindingPath?.isVariableDeclarator() &&
    bindingPath.node.init &&
    bindingPath.node.init === functionNode
  ) {
    return `${header}${prelude}const __cj_fn = (${generate(bindingPath.node.init)});\n__cj_fn(${args});`;
  }

  if (t.isFunctionDeclaration(functionNode) && functionNode.id) {
    return `${header}${prelude}${generate(functionNode)}\n${functionNode.id.name}(${args});`;
  }

  return `${header}${prelude}const __cj_fn = (${generate(functionNode)});\n__cj_fn(${args});`;
}
