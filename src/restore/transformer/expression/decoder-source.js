import * as t from "@babel/types";

import { generate } from "../../../utils/babel.js";

/**
 * 把候选函数 + 常量实参拼成独立、可在沙箱中执行的源码。
 *
 * 函数声明直接用原名调用；变量绑定的函数表达式用一个内部临时名包装；
 * 常量池 / 别名解析出的函数表达式没有绑定，同样用临时名包装。
 */
export function buildSandboxSource(resolved, argumentNodes) {
  return assembleSource(resolved, argumentNodes, []);
}

/**
 * 在候选函数之外，先声明依赖闭包（顶层纯 helper / 只读常量表）。
 *
 * 依赖顺序由 `collectDecoderDependencies` 按“依赖先于使用”给出；函数声明
 * 本身会提升，因此该顺序对函数声明并不敏感，对 `const` 数据依赖则保证
 * 初始化器不会在声明前求值。
 *
 * @param {{ binding: object | null, functionNode: object, functionPath: object, params: object[] }} resolved
 * @param {object[]} argumentNodes
 * @param {string[]} declarations
 */
export function buildBundledSandboxSource(
  resolved,
  argumentNodes,
  declarations
) {
  return assembleSource(resolved, argumentNodes, declarations);
}

function assembleSource(resolved, argumentNodes, declarations) {
  const { binding, functionNode } = resolved;
  const args = argumentNodes.map((node) => generate(node)).join(", ");
  const prelude = declarations.length > 0 ? `${declarations.join("\n")}\n` : "";

  if (binding?.path?.isFunctionDeclaration()) {
    const { name } = binding.identifier;

    return `"use strict";\n${prelude}${generate(functionNode)}\n${name}(${args});`;
  }

  if (
    binding?.path?.isVariableDeclarator() &&
    binding.path.node.init &&
    binding.path.node.init === functionNode
  ) {
    return `"use strict";\n${prelude}const __cj_fn = (${generate(binding.path.node.init)});\n__cj_fn(${args});`;
  }

  if (t.isFunctionDeclaration(functionNode) && functionNode.id) {
    return `"use strict";\n${prelude}${generate(functionNode)}\n${functionNode.id.name}(${args});`;
  }

  return `"use strict";\n${prelude}const __cj_fn = (${generate(functionNode)});\n__cj_fn(${args});`;
}
