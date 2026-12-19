import { parseProbeCheckTokens } from "./normalize-parser.js";
import { collapseViteImports, tokenize } from "./normalize-tokens.js";

/**
 * 规范化探针检查函数源码，仅消除转译器可变的格式差异。
 *
 * @param {string} source
 * @returns {string}
 */
export function normalizeProbeCheckSource(source: string) {
  let tokens;

  try {
    tokens = collapseViteImports(tokenize(source));
  } catch {
    return JSON.stringify({ unparsed: source });
  }

  try {
    return JSON.stringify(parseProbeCheckTokens(tokens));
  } catch {
    return JSON.stringify(tokens.map((token) => token.value));
  }
}
