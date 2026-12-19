import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { DeobfuscateOptions } from "@cj/restore/deobfuscate.js";

import { compareText, sha256, stableStringify } from "../harness/stable.js";
import { BUILTIN_CASES } from "./builtin.js";

/** 语料文件中的 JSON 值；与证据 / 阶段模型使用同一 JSON 形态。 */
export type CorpusJsonValue =
  | string
  | number
  | boolean
  | null
  | CorpusJsonValue[]
  | { [key: string]: CorpusJsonValue };

/** case 声明的能力集合；`differential === false` 表示声明式跳过差分。 */
export type CorpusCapabilities = Record<string, CorpusJsonValue | undefined>;

/** case 声明的预期行为模型（validate / simulation 使用）。 */
export type CorpusExpected = Record<string, CorpusJsonValue | undefined>;

/** 规范化后的语料 case。 */
export interface CorpusCase {
  id: string;
  kind: string;
  code: string;
  options: DeobfuscateOptions;
  capabilities: CorpusCapabilities;
  expected?: CorpusExpected;
}

/** `loadCorpus` 的选项。 */
export interface LoadCorpusOptions {
  file?: string | null;
  cwd?: string;
  includeTargetBundle?: boolean;
  only?: readonly string[] | null;
}

/** 加载结果：cases 与绑定它们的 corpusHash。 */
export interface LoadedCorpus {
  cases: CorpusCase[];
  source: string;
  corpusHash: string;
}

/**
 * 加载并规范化语料。
 *
 * 来源优先级：
 * 1. `--corpus <file>`：JSON 或 ESM 模块（导出数组，或 `{ cases: [...] }`）；
 * 2. 内置语料 + （可选）sample/mssdk.min.js 集成 case。
 *
 * 返回的 corpusHash 绑定 case id、源码 hash、options hash 与能力声明；
 * 后续所有阶段和证据链都以它为锚点，防止不同语料混跑。
 */
export async function loadCorpus(options: LoadCorpusOptions = {}) {
  const cwd = options.cwd ?? process.cwd();
  const only = options.only ?? null;

  let source = "builtin";
  let rawCases: readonly unknown[];

  if (options.file) {
    source = path.resolve(cwd, options.file);
    const loaded = await loadCorpusFile(source, cwd);

    if (loaded === null) {
      throw new Error(
        `Corpus file must export an array or { cases: [...] }: ${source}`
      );
    }

    rawCases = loaded;
  } else {
    const builtin: unknown[] = [...BUILTIN_CASES];

    if (options.includeTargetBundle !== false) {
      const targetPath = path.join(cwd, "sample", "mssdk.min.js");

      if (fs.existsSync(targetPath)) {
        builtin.push({
          id: "integration/target-bundle",
          kind: "integration",
          code: fs.readFileSync(targetPath, "utf-8"),
          options: { filename: "target.js" },
          capabilities: {
            differential: false,
            differentialReason: "bundle-requires-host-environment",
          },
        });
      }
    }

    rawCases = builtin;
  }

  let cases = rawCases.map((raw, index) => normalizeCase(raw, index));
  assertUniqueIds(cases);

  if (only && only.length > 0) {
    const wanted = new Set(only);

    const unknownIds = only.filter(
      (id) => !cases.some((testCase) => testCase.id === id)
    );

    if (unknownIds.length > 0) {
      throw new Error(`Unknown corpus case id(s): ${unknownIds.join(", ")}`);
    }

    cases = cases.filter((testCase) => wanted.has(testCase.id));
  }

  if (cases.length === 0) {
    throw new Error("Corpus is empty; V&V requires at least one case");
  }

  const corpus: LoadedCorpus = {
    cases,
    source,
    corpusHash: hashCorpus(cases),
  };

  return corpus;
}

/** 计算语料 hash；只包含影响语义验证的字段。 */
export function hashCorpus(cases: readonly CorpusCase[]) {
  const entries = cases
    .map((testCase) => ({
      id: testCase.id,
      inputHash: sha256(testCase.code),
      optionsHash: sha256(stableStringify(testCase.options ?? {})),
      capabilities: testCase.capabilities ?? {},
      expected: testCase.expected ?? null,
    }))
    .sort((left, right) => compareText(left.id, right.id));

  return sha256(stableStringify(entries));
}

async function loadCorpusFile(file: string, cwd: string) {
  const absolute = path.resolve(cwd, file);

  if (absolute.endsWith(".json")) {
    const parsed: unknown = JSON.parse(fs.readFileSync(absolute, "utf-8"));

    return extractCases(parsed);
  }

  const moduleImport: unknown = await import(pathToFileURL(absolute).href);
  const candidate = isRecord(moduleImport)
    ? (moduleImport.default ?? moduleImport.cases)
    : null;

  return extractCases(candidate);
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- corpus files are unparsed JSON / ESM values by definition
function extractCases(value: unknown) {
  if (Array.isArray(value)) {
    const list: unknown[] = value;

    return list;
  }

  if (isRecord(value)) {
    const cases = value.cases;

    if (Array.isArray(cases)) {
      const list: unknown[] = cases;

      return list;
    }
  }

  return null;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- corpus files are unparsed JSON / ESM values by definition
function normalizeCase(raw: unknown, index: number) {
  if (!isRecord(raw)) {
    throw new Error(`Corpus case #${index} must be an object`);
  }

  if (typeof raw.id !== "string" || raw.id.trim() === "") {
    throw new Error(`Corpus case #${index} is missing a non-empty id`);
  }

  const id = raw.id;

  if (typeof raw.code !== "string") {
    throw new Error(`Corpus case "${id}" is missing a string code field`);
  }

  const corpusCase: CorpusCase = {
    id,
    kind: typeof raw.kind === "string" ? raw.kind : "semantic",
    code: raw.code,
    options: normalizeOptions(raw.options, id),
    capabilities: normalizeCapabilities(raw.capabilities, id),
    ...(raw.expected == null
      ? {}
      : { expected: normalizeExpected(raw.expected, id) }),
  };

  return corpusCase;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- corpus files are unparsed JSON / ESM values by definition
function normalizeOptions(value: unknown, id: string) {
  if (value == null) {
    const empty: DeobfuscateOptions = {};

    return empty;
  }

  if (!isRecord(value)) {
    throw new Error(`Corpus case "${id}" has invalid options`);
  }

  assertOptionFields(value, id);

  // The object shape was validated above; corpus options are an opaque JSON bag
  // forwarded verbatim to the deobfuscation API (which ignores unknown keys) and
  // hashed verbatim for corpus binding. Every field of DeobfuscateOptions is
  // optional, so the spread is a valid options value.
  return { ...value };
}

function assertOptionFields(
  value: Record<string, CorpusJsonValue | undefined>,
  id: string
) {
  const sourceType = Object.hasOwn(value, "sourceType")
    ? Reflect.get(value, "sourceType")
    : undefined;

  if (
    sourceType !== undefined &&
    sourceType !== "script" &&
    sourceType !== "module" &&
    sourceType !== "unambiguous"
  ) {
    throw new Error(`Corpus case "${id}" has invalid options.sourceType`);
  }

  const filename = Object.hasOwn(value, "filename")
    ? Reflect.get(value, "filename")
    : undefined;

  if (filename !== undefined && typeof filename !== "string") {
    throw new Error(`Corpus case "${id}" has invalid options.filename`);
  }

  const parserPlugins = Object.hasOwn(value, "parserPlugins")
    ? Reflect.get(value, "parserPlugins")
    : undefined;

  if (
    parserPlugins !== undefined &&
    (!Array.isArray(parserPlugins) ||
      !parserPlugins.every((plugin) => typeof plugin === "string"))
  ) {
    throw new Error(`Corpus case "${id}" has invalid options.parserPlugins`);
  }

  const sandbox = Object.hasOwn(value, "sandbox")
    ? Reflect.get(value, "sandbox")
    : undefined;

  if (sandbox !== undefined && typeof sandbox !== "boolean") {
    throw new Error(`Corpus case "${id}" has invalid options.sandbox`);
  }

  const sandboxOptions = Object.hasOwn(value, "sandboxOptions")
    ? Reflect.get(value, "sandboxOptions")
    : undefined;

  if (
    sandboxOptions !== undefined &&
    (typeof sandboxOptions !== "object" ||
      sandboxOptions === null ||
      Array.isArray(sandboxOptions))
  ) {
    throw new Error(`Corpus case "${id}" has invalid options.sandboxOptions`);
  }
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- corpus files are unparsed JSON / ESM values by definition
function normalizeCapabilities(value: unknown, id: string) {
  if (value == null) {
    const empty: CorpusCapabilities = {};

    return empty;
  }

  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Corpus case "${id}" has invalid capabilities`);
  }

  if (Object.hasOwn(value, "differential")) {
    const differential: unknown = Reflect.get(value, "differential");

    if (differential !== undefined && typeof differential !== "boolean") {
      throw new Error(
        `Corpus case "${id}" capabilities.differential must be a boolean`
      );
    }
  }

  if (Object.hasOwn(value, "differentialReason")) {
    const reason: unknown = Reflect.get(value, "differentialReason");

    if (reason !== undefined && typeof reason !== "string") {
      throw new Error(
        `Corpus case "${id}" capabilities.differentialReason must be a string`
      );
    }
  }

  if (Object.hasOwn(value, "expectedDivergence")) {
    const expectedDivergence: unknown = Reflect.get(
      value,
      "expectedDivergence"
    );

    if (
      expectedDivergence !== undefined &&
      typeof expectedDivergence !== "boolean"
    ) {
      throw new Error(
        `Corpus case "${id}" capabilities.expectedDivergence must be a boolean`
      );
    }
  }

  return { ...value };
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- corpus files are unparsed JSON / ESM values by definition
function normalizeExpected(value: unknown, id: string) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Corpus case "${id}" has invalid expected block`);
  }

  const expectedValue: unknown = Object.hasOwn(value, "value")
    ? Reflect.get(value, "value")
    : undefined;

  if (typeof expectedValue !== "string") {
    throw new Error(`Corpus case "${id}" expected.value must be a string`);
  }

  return { ...value };
}

/** 语料 id 唯一性是证据可追踪的前提，单独暴露给 CLI 做前置校验。 */
export function assertUniqueIds(cases: readonly CorpusCase[]) {
  const seen = new Set<string>();

  for (const testCase of cases) {
    if (seen.has(testCase.id)) {
      throw new Error(`Duplicate corpus case id: ${testCase.id}`);
    }

    seen.add(testCase.id);
  }
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- corpus files are unparsed JSON / ESM values by definition
function isRecord(
  value: unknown
): value is Record<string, CorpusJsonValue | undefined> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
