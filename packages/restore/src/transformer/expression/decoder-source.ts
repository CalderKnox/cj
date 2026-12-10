import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { generate } from "@cj/core/utils/babel.js";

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
  const bindingPath = binding?.path;

  if (binding && bindingPath?.isFunctionDeclaration()) {
    const { name } = binding.identifier;

    return `"use strict";\n${prelude}${generate(functionNode)}\n${name}(${args});`;
  }

  if (
    bindingPath?.isVariableDeclarator() &&
    bindingPath.node.init &&
    bindingPath.node.init === functionNode
  ) {
    return `"use strict";\n${prelude}const __cj_fn = (${generate(bindingPath.node.init)});\n__cj_fn(${args});`;
  }

  if (t.isFunctionDeclaration(functionNode) && functionNode.id) {
    return `"use strict";\n${prelude}${generate(functionNode)}\n${functionNode.id.name}(${args});`;
  }

  return `"use strict";\n${prelude}const __cj_fn = (${generate(functionNode)});\n__cj_fn(${args});`;
}
