import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { sha256, stableStringify } from "../harness/stable.js";
import { BUILTIN_CASES } from "./builtin.js";

/**
 * 加载并规范化语料。
 *
 * 来源优先级：
 * 1. `--corpus <file>`：JSON 或 ESM 模块（导出数组，或 `{ cases: [...] }`）；
 * 2. 内置语料 + （可选）sample/mssdk.min.js 集成 case。
 *
 * 返回的 corpusHash 绑定 case id、源码 hash、options hash 与能力声明；
 * 后续所有阶段和证据链都以它为锚点，防止不同语料混跑。
 *
 * @param {{ file?: string | null, cwd?: string, includeTargetBundle?: boolean, only?: string[] | null }} [options]
 */
export async function loadCorpus(options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const only = options.only ?? null;

  let source = "builtin";
  let rawCases;

  if (options.file) {
    source = path.resolve(cwd, options.file);
    rawCases = await loadCorpusFile(source, cwd);
  } else {
    rawCases = [...BUILTIN_CASES];

    if (options.includeTargetBundle !== false) {
      const targetPath = path.join(cwd, "sample", "mssdk.min.js");

      if (fs.existsSync(targetPath)) {
        rawCases.push({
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
  }

  let cases = rawCases.map((raw, index) => normalizeCase(raw, index));
  assertUniqueIds(cases);

  if (only && only.length > 0) {
    const wanted = new Set(only);

    const unknown = only.filter(
      (id) => !cases.some((testCase) => testCase.id === id)
    );

    if (unknown.length > 0) {
      throw new Error(`Unknown corpus case id(s): ${unknown.join(", ")}`);
    }

    cases = cases.filter((testCase) => wanted.has(testCase.id));
  }

  if (cases.length === 0) {
    throw new Error("Corpus is empty; V&V requires at least one case");
  }

  return {
    cases,
    source,
    corpusHash: hashCorpus(cases),
  };
}

/** 计算语料 hash；只包含影响语义验证的字段。 */
export function hashCorpus(cases) {
  const entries = cases
    .map((testCase) => ({
      id: testCase.id,
      inputHash: sha256(testCase.code),
      optionsHash: sha256(stableStringify(testCase.options ?? {})),
      capabilities: testCase.capabilities ?? {},
      expected: testCase.expected ?? null,
    }))
    .sort((left, right) => left.id.localeCompare(right.id));

  return sha256(stableStringify(entries));
}

async function loadCorpusFile(file, cwd) {
  const absolute = path.resolve(cwd, file);

  if (absolute.endsWith(".json")) {
    const parsed = JSON.parse(fs.readFileSync(absolute, "utf-8"));

    return Array.isArray(parsed) ? parsed : parsed?.cases;
  }

  const module = await import(pathToFileURL(absolute).href);

  return module.default ?? module.cases;
}

function normalizeCase(raw, index) {
  if (!raw || typeof raw !== "object") {
    throw new Error(`Corpus case #${index} must be an object`);
  }

  if (typeof raw.id !== "string" || raw.id.trim() === "") {
    throw new Error(`Corpus case #${index} is missing a non-empty id`);
  }

  if (typeof raw.code !== "string") {
    throw new Error(`Corpus case "${raw.id}" is missing a string code field`);
  }

  if (
    raw.options != null &&
    (typeof raw.options !== "object" || Array.isArray(raw.options))
  ) {
    throw new Error(`Corpus case "${raw.id}" has invalid options`);
  }

  if (
    raw.capabilities != null &&
    (typeof raw.capabilities !== "object" || Array.isArray(raw.capabilities))
  ) {
    throw new Error(`Corpus case "${raw.id}" has invalid capabilities`);
  }

  return {
    id: raw.id,
    kind: typeof raw.kind === "string" ? raw.kind : "semantic",
    code: raw.code,
    options: { ...raw.options },
    capabilities: { ...raw.capabilities },
    ...(raw.expected == null
      ? {}
      : { expected: normalizeExpected(raw.expected, raw.id) }),
  };
}

function normalizeExpected(expected, id) {
  if (typeof expected !== "object" || Array.isArray(expected)) {
    throw new Error(`Corpus case "${id}" has invalid expected block`);
  }

  if (expected.value != null && typeof expected.value !== "string") {
    throw new Error(`Corpus case "${id}" expected.value must be a string`);
  }

  return { ...expected };
}

/** 语料 id 唯一性是证据可追踪的前提，单独暴露给 CLI 做前置校验。 */
export function assertUniqueIds(cases) {
  const seen = new Set();

  for (const testCase of cases) {
    if (seen.has(testCase.id)) {
      throw new Error(`Duplicate corpus case id: ${testCase.id}`);
    }

    seen.add(testCase.id);
  }
}
