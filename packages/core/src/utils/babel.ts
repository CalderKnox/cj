import { transformSync as babelTransformSync } from "@babel/core";
import type { FileResult, InputOptions, PluginItem } from "@babel/core";
import generateModule from "@babel/generator";
import type { GeneratorOptions } from "@babel/generator";
import type { Node } from "@babel/types";

const SOURCE_TYPE_OPTIONS = [
  "script",
  "module",
  "unambiguous",
  "commonjs",
] as const;

type SourceTypeOption = (typeof SOURCE_TYPE_OPTIONS)[number];

const PLUGIN_LIFECYCLE_KEYS = [
  "pre",
  "post",
  "manipulateOptions",
  "parserOverride",
  "generatorOverride",
  "inherits",
] as const;

// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- runtime option guards inspect arbitrary caller records before Babel sees them
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- runtime option guard validates arbitrary caller values
function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isSourceTypeOption(value: string): value is SourceTypeOption {
  return SOURCE_TYPE_OPTIONS.some((option) => option === value);
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- runtime option guard validates arbitrary caller values
function validateSourceType(value: unknown, field: string) {
  if (value === undefined) {
    return null;
  }

  if (typeof value === "string" && isSourceTypeOption(value)) {
    const sourceType: SourceTypeOption = value;

    return sourceType;
  }

  throw new Error(
    `${field} must be "script", "module", "unambiguous", or "commonjs"`
  );
}

// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- checks a plugin object before Babel consumes it
function validatePluginObject(plugin: Record<string, unknown>, field: string) {
  const hasVisitor = plugin.visitor !== undefined;

  if (plugin.name !== undefined && !isNonEmptyString(plugin.name)) {
    throw new Error(`${field}.name must be a non-empty string`);
  }

  if (
    hasVisitor &&
    typeof plugin.visitor !== "function" &&
    !isRecord(plugin.visitor)
  ) {
    throw new Error(`${field}.visitor must be an object or function`);
  }

  let hasLifecycle = false;

  for (const key of PLUGIN_LIFECYCLE_KEYS) {
    const handler = plugin[key];

    if (handler === undefined) {
      continue;
    }

    if (typeof handler !== "function") {
      throw new Error(`${field}.${key} must be a function`);
    }

    hasLifecycle = true;
  }

  if (!hasVisitor && !hasLifecycle) {
    throw new Error(`${field} must define a visitor or lifecycle hook`);
  }
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- validates caller-provided plugin targets
function validatePluginTarget(value: unknown, field: string, depth = 0) {
  if (isNonEmptyString(value) || typeof value === "function") {
    return;
  }

  if (isRecord(value)) {
    if (Object.hasOwn(value, "default") && value.default !== undefined) {
      if (depth > 0) {
        throw new Error(`${field}.default is nested too deeply`);
      }

      validatePluginTarget(value.default, `${field}.default`, depth + 1);

      return;
    }

    validatePluginObject(value, field);

    return;
  }

  throw new Error(
    `${field} must be a Babel plugin name, function, or plugin object`
  );
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- validates caller-provided plugin entries
function validatePluginEntry(entry: unknown, field: string) {
  if (Array.isArray(entry)) {
    if (entry.length !== 2 && entry.length !== 3) {
      throw new Error(
        `${field} tuple must be [plugin, options] or [plugin, options, name]`
      );
    }

    const [target, options, name] = entry;

    validatePluginTarget(target, `${field}[0]`);

    if (!isRecord(options)) {
      throw new Error(`${field}[1] must be an options object`);
    }

    if (entry.length === 3 && !isNonEmptyString(name)) {
      throw new Error(`${field}[2] must be a non-empty string`);
    }

    // SAFETY: every position of the tuple was validated above against Babel's PluginItem shape.
    return entry as PluginItem;
  }

  validatePluginTarget(entry, field);

  // SAFETY: validatePluginTarget accepted a Babel plugin name, function, or plugin object.
  return entry as PluginItem;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- validates caller-provided plugin lists
function validatePlugins(value: unknown, field: string) {
  if (value === undefined) {
    return null;
  }

  if (!Array.isArray(value)) {
    throw new Error(`${field} must be an array`);
  }

  return Array.from(value, (entry, index) =>
    validatePluginEntry(entry, `${field}[${index}]`)
  );
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- validates caller-provided parser plugin entries
function validateParserPlugin(entry: unknown, field: string) {
  if (isNonEmptyString(entry)) {
    return;
  }

  if (Array.isArray(entry)) {
    if (entry.length !== 2) {
      throw new Error(`${field} parser plugin tuple must be [name, options]`);
    }

    const [name, options] = entry;

    if (!isNonEmptyString(name)) {
      throw new Error(`${field}[0] must be a non-empty parser plugin name`);
    }

    if (!isRecord(options)) {
      throw new Error(`${field}[1] must be an options object`);
    }

    return;
  }

  throw new Error(
    `${field} must be a parser plugin name or [name, options] tuple`
  );
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- runtime option guard normalizes arbitrary parserOpts
function normalizeParserOpts(value: unknown) {
  if (value === undefined) {
    return {
      options: undefined,
      sourceType: null,
    };
  }

  if (!isRecord(value)) {
    throw new Error("parserOpts must be an object");
  }

  const snapshot = { ...value };
  const sourceType = validateSourceType(
    snapshot.sourceType,
    "parserOpts.sourceType"
  );

  if (snapshot.plugins !== undefined) {
    if (!Array.isArray(snapshot.plugins)) {
      throw new Error("parserOpts.plugins must be an array");
    }

    snapshot.plugins = Array.from(snapshot.plugins, (entry, index) => {
      const field = `parserOpts.plugins[${index}]`;

      validateParserPlugin(entry, field);

      return entry;
    });
  }

  if (sourceType !== null) {
    snapshot.sourceType = sourceType;
  }

  return {
    // SAFETY: parserOpts was validated as a record with a valid sourceType and parser plugins.
    options: snapshot as NonNullable<InputOptions["parserOpts"]>,
    sourceType,
  };
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- runtime option guard normalizes arbitrary InputOptions
function normalizeOptions(options: unknown) {
  const source = options === undefined || options === null ? {} : options;

  if (!isRecord(source)) {
    throw new Error("transformSync options must be an object");
  }

  const snapshot = { ...source };
  const sourceType = validateSourceType(snapshot.sourceType, "sourceType");
  const parser = normalizeParserOpts(snapshot.parserOpts);

  if (
    sourceType !== null &&
    parser.sourceType !== null &&
    sourceType !== parser.sourceType
  ) {
    throw new Error(
      `Babel sourceType conflict: sourceType "${sourceType}" contradicts parserOpts.sourceType "${parser.sourceType}"`
    );
  }

  const resolvedSourceType = sourceType ?? parser.sourceType ?? undefined;
  const plugins = validatePlugins(snapshot.plugins, "plugins");

  if (parser.options !== undefined && resolvedSourceType !== undefined) {
    parser.options.sourceType = resolvedSourceType;
  }

  // SAFETY: sourceType, parserOpts, and plugins were validated/normalized above;
  // config isolation fields are forced after the spread.
  return {
    ...snapshot,
    configFile: false,
    babelrc: false,
    ...(resolvedSourceType === undefined
      ? {}
      : { sourceType: resolvedSourceType }),
    ...(parser.options === undefined ? {} : { parserOpts: parser.options }),
    ...(plugins === null ? {} : { plugins }),
  } as InputOptions;
}

/**
 * 统一的 Babel transform 封装。
 *
 * 禁止加载项目里的 babel.config / .babelrc，确保去混淆结果可复现；其余
 * 选项经过校验后透传，拒绝互相矛盾的 sourceType 与畸形插件条目。
 */
export function transformSync(code: string, options: InputOptions = {}) {
  if (typeof code !== "string") {
    throw new Error("transformSync code must be a string");
  }

  const result: FileResult | null = babelTransformSync(
    code,
    normalizeOptions(options)
  );

  return result;
}

/** 统一的 Babel 代码生成封装。 */
export function generate(node: Node, options: GeneratorOptions = {}) {
  const result: string = generateModule(node, options).code;

  return result;
}
