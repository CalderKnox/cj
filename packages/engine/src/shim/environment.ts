import { hashJson, sha256 } from "../hash.js";
import type { JsonObject, JsonSerializable } from "../hash.js";
import type { RuntimeLimits } from "../runtime/limits.js";
import { resolveConfig } from "./config.js";
import { mulberry32 } from "./identity.js";
import { INSTALLERS } from "./installers/index.js";
import {
  BOOTSTRAP_GLOBALS,
  ENVIRONMENT_EPILOGUE,
  HELPERS_SOURCE,
} from "./prelude.js";

/** 环境源码版本；影响观测语义时递增。 */
export const ENVIRONMENT_VERSION = 4;

const LINE_SEPARATOR = String.fromCharCode(0x20_28);
const PARAGRAPH_SEPARATOR = String.fromCharCode(0x20_29);
const SEPARATOR_PATTERN = new RegExp(
  `[${LINE_SEPARATOR}${PARAGRAPH_SEPARATOR}]`,
  "g"
);

type InstallerFunction = (...args: never[]) => void;

interface InstallerSpec {
  main: InstallerFunction;
  helpers?: readonly InstallerFunction[];
}

type Installer = InstallerFunction | InstallerSpec;

/** 构建环境源码时可选的 shim 过滤。 */
export interface EnvironmentOptions {
  shims?: readonly string[];
}

/** 环境源码的稳定指纹。 */
export interface EnvironmentFingerprint {
  version: number;
  sourceHash: string;
  configHash: string;
}

/** 构建完整的环境源码。 */
export function buildEnvironmentSource(
  config: JsonObject,
  limits: RuntimeLimits,
  options: EnvironmentOptions = {}
) {
  // SAFETY: resolveConfig() returns a cloned plain JSON configuration.
  const resolved = resolveConfig(config) as JsonObject;
  let shimNames: string[];

  if (options.shims === undefined) {
    shimNames = requireStringArray(resolved.shims);
  } else {
    const provided: readonly string[] = options.shims;

    if (
      !Array.isArray(provided) ||
      provided.length === 0 ||
      !provided.every((name) => typeof name === "string")
    ) {
      throw new Error("config.shims must be a non-empty array");
    }

    shimNames = [...provided];
  }

  const selected = shimNames.map((name) => {
    if (!Object.hasOwn(INSTALLERS, name)) {
      throw new Error(`unknown shim: ${name}`);
    }

    // SAFETY: Object.hasOwn() established that the key exists.
    const installer = INSTALLERS[name as keyof typeof INSTALLERS] as Installer;

    return { name, installer };
  });

  const guestConfig: JsonObject = { ...resolved, limits: { ...limits } };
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
      const bag = parts.map((part) => `${part.name}: ${part.name}`).join(", ");
      const main = parts[0];

      if (!main) {
        throw new Error(`invalid installer: ${name}`);
      }

      return `/* shim: ${name} */\n${definitions}\nvar __cj_helper_bag = { ${bag} };\n${main.name}(globalThis, __cj_config, __cj_helpers, __cj_helper_bag);`;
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

/** 环境源码的稳定指纹。 */
export function fingerprintEnvironment(
  config: JsonObject,
  limits: RuntimeLimits,
  options: EnvironmentOptions = {}
) {
  // SAFETY: resolveConfig() returns a cloned plain JSON configuration.
  const resolved = resolveConfig(config) as JsonObject;
  const source = buildEnvironmentSource(resolved, limits, options);
  const fingerprint: EnvironmentFingerprint = {
    version: ENVIRONMENT_VERSION,
    sourceHash: sha256(source),
    configHash: hashJson(resolved),
  };

  return fingerprint;
}

/** 必须由 runtime 在 bootstrap 结束后删除的全局名。 */
export function bootstrapGlobals() {
  return [...BOOTSTRAP_GLOBALS];
}

function toJsLiteral(value: JsonObject) {
  const json = JSON.stringify(value);

  if (json === undefined) {
    throw new TypeError("config is not JSON-serializable");
  }

  return json.replaceAll(SEPARATOR_PATTERN, (character) =>
    character === LINE_SEPARATOR ? "\\u2028" : "\\u2029"
  );
}

function installerParts(installer: Installer) {
  if (typeof installer === "function") {
    return [installer];
  }

  if (installer && typeof installer.main === "function") {
    return [installer.main, ...(installer.helpers ?? [])];
  }

  throw new Error("invalid installer: expected function or { main, helpers }");
}

const requireStringArray: (value: JsonSerializable | undefined) => string[] = (
  value
) => {
  if (
    !Array.isArray(value) ||
    !value.every((item) => typeof item === "string")
  ) {
    throw new Error("config.shims must be a string array");
  }

  return value;
};

/** 两个运行时在启动后删除同一组临时全局变量。 */
export const CLEANUP_SOURCE = bootstrapGlobals()
  .map((name) => `delete globalThis.${name};`)
  .join("\n");

const FALLBACK_SCRIPT_URL = "https://example.com/";

function isHttpUrl(value: string) {
  try {
    const protocol = new URL(value).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/** 用户代码的脚本 URL：与配置页面一致，而不是宿主文件名。 */
export function browserScriptUrl(config: JsonObject) {
  try {
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      return FALLBACK_SCRIPT_URL;
    }

    const location = readOwnDataField(config, "location");

    if (location && typeof location === "object" && !Array.isArray(location)) {
      const href = readOwnDataField(location, "href");

      if (typeof href === "string" && isHttpUrl(href)) {
        return href;
      }
    }
  } catch {
    return FALLBACK_SCRIPT_URL;
  }

  return FALLBACK_SCRIPT_URL;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- host boundary inspects arbitrary profile objects without invoking getters
function readOwnDataField(target: unknown, key: string) {
  let value: unknown;

  try {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);

    if (descriptor && "value" in descriptor) {
      value = descriptor.value;
    }
  } catch (error) {
    void error;
  }

  return value;
}
