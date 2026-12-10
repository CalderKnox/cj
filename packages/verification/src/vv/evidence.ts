import fs from "node:fs";
import path from "node:path";

import { hashJson, sha256 } from "./harness/stable.js";
import { STAGE_META, STAGE_ORDER, stageFile } from "./stage-order.js";

export const EVIDENCE_SCHEMA_VERSION = 1;
const MANIFEST_FILE = "run-manifest.json";
const SUMMARY_FILE = "summary.md";

/** 证据链起点：绑定配置与语料，防止把两次不同运行的产物拼在一起。 */
export function genesisHash({ configHash, corpusHash }) {
  return sha256(`cj-vv/v1:${configHash}:${corpusHash}`);
}

/** 计算阶段产物的 payload hash（排除 evidence 自身，避免自引用）。 */
export function computePayloadHash(result) {
  if (!result || typeof result !== "object") {
    return hashJson(result ?? null);
  }

  const { evidence: _evidence, ...payload } = result;

  return hashJson(payload);
}

/**
 * 按阶段顺序重算链式哈希。
 *
 * chainHash = sha256(previousChain + ":" + payloadHash)
 * 任何字段被篡改、阶段缺失或顺序变化都会导致重算结果与记录值不一致。
 */
export function computeChain(artifacts, { genesis, order = STAGE_ORDER }) {
  let chain = genesis;
  const steps = [];

  for (const stage of order) {
    const artifact = artifacts[stage];

    if (!artifact) {
      continue;
    }

    const payloadHash = computePayloadHash(artifact);
    chain = sha256(`${chain}:${payloadHash}`);
    steps.push({ stage, payloadHash, chainHash: chain });
  }

  return { genesis, chainHash: chain, steps };
}

/**
 * 证据写入器。每次只追加当前阶段，并把链式哈希写入 artifact.evidence。
 *
 * @param {{ outDir: string, configHash: string, corpusHash: string }} options
 */
export function createEvidenceWriter({ outDir, configHash, corpusHash }) {
  fs.mkdirSync(outDir, { recursive: true });

  let chain = genesisHash({ configHash, corpusHash });
  const artifacts = [];

  return {
    outDir,

    get chainHash() {
      return chain;
    },

    get artifacts() {
      return [...artifacts];
    },

    writeManifest(manifest) {
      manifest.writtenAt = new Date().toISOString();
      writeJsonFile(path.join(outDir, MANIFEST_FILE), manifest);
    },

    writeStage(stage, result) {
      const payloadHash = computePayloadHash(result);
      chain = sha256(`${chain}:${payloadHash}`);
      artifacts.push(stage);

      const finalResult = {
        ...result,
        evidence: {
          schemaVersion: EVIDENCE_SCHEMA_VERSION,
          stage,
          payloadHash,
          chainHash: chain,
          artifact: stageFile(stage),
          writtenAt: new Date().toISOString(),
        },
      };

      writeJsonFile(path.join(outDir, stageFile(stage)), finalResult);

      return { result: finalResult, chainHash: chain };
    },

    writeSummary(markdown) {
      fs.writeFileSync(path.join(outDir, SUMMARY_FILE), markdown, "utf-8");

      return path.join(outDir, SUMMARY_FILE);
    },

    writeText(name, contents) {
      fs.writeFileSync(path.join(outDir, name), contents, "utf-8");

      return path.join(outDir, name);
    },
  };
}

/** 从证据目录加载所有已知阶段产物（缺失的阶段不出现在结果里）。 */
export function loadArtifacts(outDir) {
  const artifacts = {};

  for (const stage of STAGE_ORDER) {
    const file = path.join(outDir, stageFile(stage));

    if (!fs.existsSync(file)) {
      continue;
    }

    artifacts[stage] = readJsonFile(file);
  }

  return artifacts;
}

export function loadManifest(outDir) {
  const file = path.join(outDir, MANIFEST_FILE);

  if (!fs.existsSync(file)) {
    return null;
  }

  return readJsonFile(file);
}

/** 在 .vv/reports 下寻找最近一次完整运行目录。 */
export function findLatestReportDir(cwd) {
  const root = path.join(cwd, ".vv", "reports");

  if (!fs.existsSync(root)) {
    return null;
  }

  const candidates = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .reverse();

  for (const name of candidates) {
    const directory = path.join(root, name);

    if (fs.existsSync(path.join(directory, MANIFEST_FILE))) {
      return directory;
    }
  }

  return null;
}

/** 生成文件系统安全的运行 id，例如 2026-11-30T23-25-10-123Z。 */
export function createRunId(date = new Date()) {
  return date.toISOString().replaceAll(/[:.]/g, "-");
}

/** 阶段产物只使用 STAGE_META 中登记的文件名。 */
export function artifactFileName(stage) {
  return STAGE_META[stage]?.file ?? stageFile(stage);
}

function writeJsonFile(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf-8");
  fs.renameSync(temporary, file);
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch (error) {
    throw new Error(`Cannot read evidence ${file}: ${error.message}`, {
      cause: error,
    });
  }
}
