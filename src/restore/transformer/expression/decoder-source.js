import * as t from "@babel/types";

import { generate } from "../../../utils/babel.js";

/**
 * 把候选函数 + 常量实参拼成独立、可在沙箱中执行的源码。
 *
 * 函数声明直接用原名调用；变量绑定的函数表达式用一个内部临时名包装；
 * 常量池 / 别名解析出的函数表达式没有绑定，同样用临时名包装。
 */
export function buildSandboxSource(resolved, argumentNodes) {
  const { binding, functionNode } = resolved;
  const args = argumentNodes.map((node) => generate(node)).join(", ");

  if (binding?.path?.isFunctionDeclaration()) {
    const name = binding.identifier.name;
    return `"use strict";\n${generate(functionNode)}\n${name}(${args});`;
  }

  if (
    binding?.path?.isVariableDeclarator() &&
    binding.path.node.init &&
    binding.path.node.init === functionNode
  ) {
    return `"use strict";\nconst __cj_fn = (${generate(binding.path.node.init)});\n__cj_fn(${args});`;
  }

  if (t.isFunctionDeclaration(functionNode) && functionNode.id) {
    return `"use strict";\n${generate(functionNode)}\n${functionNode.id.name}(${args});`;
  }

  return `"use strict";\nconst __cj_fn = (${generate(functionNode)});\n__cj_fn(${args});`;
}
