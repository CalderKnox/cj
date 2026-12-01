import { transformSync as babelTransformSync } from "@babel/core";
import generateModule from "@babel/generator";

/**
 * 统一的 Babel transform 封装。
 *
 * 所有对 `@babel/core` 的调用都应经过这里，避免各业务模块各自处理
 * Babel 配置默认值：
 *
 * - 禁止加载项目里的 babel.config / .babelrc，保证去混淆结果可复现；
 * - 其余 options 原样透传（parserOpts / generatorOpts / plugins 等）。
 *
 * @param {string} code
 * @param {import("@babel/core").TransformOptions} [options]
 * @returns {import("@babel/core").TransformResult | null}
 */
export function transformSync(code, options = {}) {
  return babelTransformSync(code, {
    configFile: false,
    babelrc: false,
    ...options,
  });
}

/**
 * 统一的 Babel 代码生成封装。用于把 AST 片段转成可独立执行的源码
 * （例如沙箱模块）。
 */
export function generate(node, options = {}) {
  return generateModule(node, options).code;
}
