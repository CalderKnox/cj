import { transformSync as babelTransformSync } from "@babel/core";
import type { FileResult, InputOptions } from "@babel/core";
import generateModule from "@babel/generator";
import type { GeneratorOptions } from "@babel/generator";
import type { Node } from "@babel/types";

/**
 * 统一的 Babel transform 封装。
 *
 * 禁止加载项目里的 babel.config / .babelrc，确保去混淆结果可复现；其余
 * 选项原样透传。
 */
export function transformSync(code: string, options: InputOptions = {}) {
  const result: FileResult | null = babelTransformSync(code, {
    configFile: false,
    babelrc: false,
    ...options,
  });

  return result;
}

/** 统一的 Babel 代码生成封装。 */
export function generate(node: Node, options: GeneratorOptions = {}) {
  const result: string = generateModule(node, options).code;

  return result;
}
