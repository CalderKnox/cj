import { closeSync, openSync, readSync, statSync } from "node:fs";

import { CjError } from "@cj/core/errors.js";
import { assertDocumentSchemaVersion } from "@cj/core/schema-versions.js";

import type { JsonObject } from "./model.js";

const MAX_EVIDENCE_JSON_BYTES = 1_048_576;
const MAX_EVIDENCE_JSON_DEPTH = 64;
const MAX_EVIDENCE_JSON_NODES = 100_000;
const FORBIDDEN_JSON_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

type IsJsonObject = (value: unknown) => value is JsonObject;

// SAFETY: JSON.parse output is accepted only after object/array rejection.
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- JSON.parse output is parsed at this boundary
export const isJsonObject = ((value: unknown) =>
  Boolean(value) &&
  typeof value === "object" &&
  !Array.isArray(value)) as IsJsonObject;

interface JsonTreeState {
  nodes: number;
}

function readBoundedEvidenceText(filePath: string) {
  const info = statSync(filePath);

  if (!info.isFile()) {
    throw new Error(`${filePath} is not a regular file`);
  }

  if (info.size > MAX_EVIDENCE_JSON_BYTES) {
    throw new CjError(
      "CJ_CLI_EVIDENCE_INVALID",
      `JSON input exceeds ${MAX_EVIDENCE_JSON_BYTES} bytes`
    );
  }

  const handle = openSync(filePath, "r");
  const buffer = Buffer.alloc(MAX_EVIDENCE_JSON_BYTES + 1);
  let total = 0;
  try {
    for (;;) {
      const read = readSync(handle, buffer, total, buffer.length - total, null);

      if (read === 0) {
        break;
      }

      total += read;

      if (total > MAX_EVIDENCE_JSON_BYTES) {
        throw new CjError(
          "CJ_CLI_EVIDENCE_INVALID",
          `JSON input exceeds ${MAX_EVIDENCE_JSON_BYTES} bytes`
        );
      }
    }
  } finally {
    closeSync(handle);
  }

  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      buffer.subarray(0, total)
    );
  } catch (error) {
    throw new CjError("CJ_CLI_EVIDENCE_INVALID", "not valid UTF-8", {
      cause: error,
    });
  }
}

/** 有界读取并校验 CLI 证据 JSON 文件，返回带 schema 版本检查的对象。 */
export function parseEvidenceObject(
  filePath: string,
  rootMessage: string,
  schemaKind: string
) {
  const raw = readBoundedEvidenceText(filePath);
  const parsed: unknown = JSON.parse(raw);
  if (!isJsonObject(parsed)) {
    throw new CjError("CJ_CLI_EVIDENCE_INVALID", rootMessage);
  }

  validateJsonTree(parsed, 0, { nodes: 0 });
  assertDocumentSchemaVersion(schemaKind, parsed);

  return parsed;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- recursive JSON input boundary validation
function validateJsonTree(value: unknown, depth: number, state: JsonTreeState) {
  if (depth > MAX_EVIDENCE_JSON_DEPTH) {
    throw new CjError(
      "CJ_CLI_EVIDENCE_INVALID",
      `JSON input exceeds maximum depth ${MAX_EVIDENCE_JSON_DEPTH}`
    );
  }

  state.nodes += 1;

  if (state.nodes > MAX_EVIDENCE_JSON_NODES) {
    throw new CjError(
      "CJ_CLI_EVIDENCE_INVALID",
      `JSON input exceeds maximum node count ${MAX_EVIDENCE_JSON_NODES}`
    );
  }
  if (value === null || typeof value !== "object") {
    return;
  }

  if (Array.isArray(value)) {
    for (const entry of value) {
      validateJsonTree(entry, depth + 1, state);
    }

    return;
  }

  for (const key of Object.keys(value)) {
    if (FORBIDDEN_JSON_KEYS.has(key)) {
      throw new CjError(
        "CJ_CLI_EVIDENCE_INVALID",
        `forbidden JSON key: ${key}`
      );
    }

    validateJsonTree(Reflect.get(value, key), depth + 1, state);
  }
}
