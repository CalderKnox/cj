import { createHash } from "node:crypto";

/**
 * 稳定的 JSON 序列化：对象 key 递归排序、丢弃 undefined。
 *
 * 证据链要求同一语义输入在任何进程 / 时序下都得到同一字节串，因此这里
 * 不复用 `JSON.stringify` 的自然插入顺序。
 *
 * @param {unknown} value
 * @returns {string}
 */
export function stableStringify(value) {
  return JSON.stringify(sortDeep(value));
}

/**
 * 计算 UTF-8 文本的 SHA-256。
 *
 * @param {string} text
 * @returns {string}
 */
export function sha256(text) {
  return createHash("sha256").update(String(text), "utf-8").digest("hex");
}

/**
 * 计算任意 JSON-safe 数据的规范化 SHA-256。
 *
 * @param {unknown} value
 * @returns {string}
 */
export function hashJson(value) {
  return sha256(stableStringify(value));
}

function sortDeep(value) {
  if (Array.isArray(value)) {
    return value.map(sortDeep);
  }

  if (value && typeof value === "object") {
    const result = {};

    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) {
        continue;
      }

      result[key] = sortDeep(value[key]);
    }

    return result;
  }

  return value;
}
