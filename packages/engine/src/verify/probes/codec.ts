import { isRecord } from "./types.js";
import type { Probe, ProbeValue } from "./types.js";

/**
 * 基础 codec 探针：base64 / URL / TextEncoder / JSON。
 */
export const codecProbes = [
  {
    id: "codec.base64",
    category: "codec",
    description: "btoa / atob 编解码与非法输入",
    code: '(function () { var threw = false; try { btoa("\\u0100"); } catch (error) { threw = true; } return { enc: btoa("hello"), dec: atob("aGVsbG8="), threw: threw }; })()',
    check(value: ProbeValue) {
      return (
        isRecord(value) &&
        value.enc === "aGVsbG8=" &&
        value.dec === "hello" &&
        value.threw === true
      );
    },
  },
  {
    id: "codec.url",
    category: "codec",
    description: "URL 解析与 URLSearchParams",
    code: '(function () { var url = new URL("/x?y=1&z=2", "https://e.com/base"); var params = url.searchParams; params.set("y", "3"); return { href: url.href, domain: url.hostname, origin: url.origin, query: params.toString(), get: params.get("y") }; })()',
    check(value: ProbeValue) {
      return (
        isRecord(value) &&
        value.href === "https://e.com/x?y=1&z=2" &&
        value.domain === "e.com" &&
        value.origin === "https://e.com" &&
        value.query === "y=3&z=2" &&
        value.get === "3"
      );
    },
  },
  {
    id: "codec.text",
    category: "codec",
    description: "TextEncoder / TextDecoder UTF-8 往返",
    code: '(function () { var text = "h\\u00e9\\u4e16"; var bytes = new TextEncoder().encode(text); return { text: new TextDecoder().decode(bytes), length: bytes.length, isView: ArrayBuffer.isView(bytes) }; })()',
    check(value: ProbeValue) {
      return (
        isRecord(value) &&
        value.text === "hé世" &&
        value.length === 6 &&
        value.isView === true
      );
    },
  },
  {
    id: "codec.json",
    category: "codec",
    description: "JSON 标准行为",
    code: '(function () { var parsed = JSON.parse("{\\"a\\":1}"); return { value: parsed.a, text: JSON.stringify(parsed) }; })()',
    check(value: ProbeValue) {
      return isRecord(value) && value.value === 1 && value.text === '{"a":1}';
    },
  },
  {
    id: "codec.sha256",
    category: "codec",
    description: "crypto.subtle.digest SHA-256 与标准向量一致",
    steps: [
      {
        code: 'globalThis.__digest = null; crypto.subtle.digest("SHA-256", new TextEncoder().encode("abc")).then(function (buffer) { globalThis.__digest = Array.from(new Uint8Array(buffer)).map(function (byte) { return byte.toString(16).padStart(2, "0"); }).join(""); });',
      },
      { code: "__digest" },
    ],
    check(value: ProbeValue) {
      return (
        value ===
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
      );
    },
  },
] satisfies readonly Probe[];
