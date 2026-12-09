import { hashJson, sha256 } from "../hash.js";
import { resolveConfig } from "./config.js";
import { mulberry32 } from "./identity.js";
import { INSTALLERS } from "./installers/index.js";
import {
  BOOTSTRAP_GLOBALS,
  ENVIRONMENT_EPILOGUE,
  HELPERS_SOURCE,
} from "./prelude.js";

/**
 * 环境源码版本；任何影响观测语义的改动都应递增。
 *
 * 4：序列化器开始记录非默认属性描述符、symbol 键与非零函数 arity 日志。
 */
export const ENVIRONMENT_VERSION = 4;

const LINE_SEPARATOR = String.fromCharCode(0x20_28);
const PARAGRAPH_SEPARATOR = String.fromCharCode(0x20_29);

const SEPARATOR_PATTERN = new RegExp(
  `[${LINE_SEPARATOR}${PARAGRAPH_SEPARATOR}]`,
  "g"
);

/**
 * 构建完整的环境源码。
 *
 * 生成的 IIFE 依次完成：
 * 1. 注入配置（纯数据，使用 JS 字面量而非字符串拼接）；
 * 2. 注入 helper prelude；
 * 3. 按顺序执行 installer；
 * 4. 暴露宿主捕获函数（随后由 runtime 删除）。
 *
 * 源码只依赖传入的 `config` / `limits`，因此同一输入得到同一字节串，
 * 可以据此生成可复现的指纹。
 *
 * @param {object} config
 * @param {object} limits
 * @param {{ shims?: string[] }} [options]
 * @returns {string}
 */
export function buildEnvironmentSource(config, limits, options = {}) {
  const resolved = resolveConfig(config);
  const shimNames = options.shims ?? resolved.shims;

  const selected = shimNames.map((name) => {
    const installer = INSTALLERS[name];

    if (!installer) {
      throw new Error(`unknown shim: ${name}`);
    }

    return { name, installer };
  });

  const guestConfig = { ...resolved, limits };

  const helpers = HELPERS_SOURCE.replace(
    "__MULBERRY_SOURCE__",
    mulberry32.toString()
  );

  const installations = selected
    .map(({ name, installer }) => {
      const parts = installerParts(installer);

      const definitions = parts
        .map((part) => `var ${part.name} = (${part.toString()});`)
        .join("\n");

      // Helper 函数可能来自不同宿主模块；以对象参数传入，避免宿主打包器
      // 把跨模块引用改写成 import 绑定，导致注入源码在 guest 内失效。
      const bag = parts.map((part) => `${part.name}: ${part.name}`).join(", ");

      return `/* shim: ${name} */\n${definitions}\nvar __cj_helper_bag = { ${bag} };\n${parts[0].name}(globalThis, __cj_config, __cj_helpers, __cj_helper_bag);`;
    })
    .join("\n");

  return [
    '(function () {\n"use strict";',
    `var __cj_config = ${toJsLiteral(guestConfig)};`,
    helpers,
    installations,
    ENVIRONMENT_EPILOGUE,
    "})();",
  ].join("\n");
}

/**
 * 环境源码的稳定指纹（用于证据链与跨进程复现）。
 *
 * @param {object} config
 * @param {object} limits
 * @param {{ shims?: string[] }} [options]
 * @returns {{ version: number, sourceHash: string, configHash: string }}
 */
export function fingerprintEnvironment(config, limits, options = {}) {
  const resolved = resolveConfig(config);
  const source = buildEnvironmentSource(resolved, limits, options);

  return {
    version: ENVIRONMENT_VERSION,
    sourceHash: sha256(source),
    configHash: hashJson(resolved),
  };
}

/**
 * 必须由 runtime 在 bootstrap 结束后删除的全局名。
 *
 * @returns {string[]}
 */
export function bootstrapGlobals() {
  return [...BOOTSTRAP_GLOBALS];
}

function toJsLiteral(value) {
  const json = JSON.stringify(value);

  if (json === undefined) {
    throw new TypeError("config is not JSON-serializable");
  }

  // U+2028 / U+2029 在旧引擎中会终止字符串字面量；统一转义。
  return json.replaceAll(SEPARATOR_PATTERN, (character) =>
    character === LINE_SEPARATOR ? "\\u2028" : "\\u2029"
  );
}

function installerParts(installer) {
  if (typeof installer === "function") {
    return [installer];
  }

  if (installer && typeof installer.main === "function") {
    return [installer.main, ...(installer.helpers ?? [])];
  }

  throw new Error("invalid installer: expected function or { main, helpers }");
}
