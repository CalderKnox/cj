import { Buffer } from "node:buffer";
import { TextDecoder } from "node:util";

const NAMED_ENTITIES = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", String.fromCharCode(0x00_a0)],
  ["copy", String.fromCharCode(0x00_a9)],
  ["reg", String.fromCharCode(0x00_ae)],
  ["trade", String.fromCharCode(0x21_22)],
  ["hellip", String.fromCharCode(0x20_26)],
  ["mdash", String.fromCharCode(0x20_14)],
  ["ndash", String.fromCharCode(0x20_13)],
  ["laquo", String.fromCharCode(0x00_ab)],
  ["raquo", String.fromCharCode(0x00_bb)],
  ["times", String.fromCharCode(0x00_d7)],
  ["divide", String.fromCharCode(0x00_f7)],
]);

/**
 * 尝试把字符串按 URL / HTML Entity / Base64 解码。
 *
 * 只在结果明显更像明文时返回新值，否则返回 null。该函数是启发式的，
 * 因此对应的 pass 默认关闭，需要显式开启。
 */
export function decodeEncodedString(value: string) {
  if (typeof value !== "string" || value.length === 0) {
    return null;
  }

  return decodeUrl(value) ?? decodeHtmlEntities(value) ?? decodeBase64(value);
}

function decodeUrl(value: string) {
  if (!/%[0-9A-Fa-f]{2}/.test(value)) {
    return null;
  }

  try {
    const decoded = decodeURIComponent(value);

    return decoded === value ? null : decoded;
  } catch {
    return null;
  }
}

function decodeHtmlEntities(value: string) {
  if (!/&#(?:[xX][0-9A-Fa-f]+|\d+);|&[A-Za-z][A-Za-z0-9]+;/.test(value)) {
    return null;
  }

  for (const match of value.matchAll(/&#([^;]*);/g)) {
    if (!/^(?:\d+|[xX][0-9A-Fa-f]+)$/.test(match[1] ?? "")) {
      return null;
    }
  }

  let failed = false;

  const decoded = value.replaceAll(
    /&(?:#(?:[xX]([0-9A-Fa-f]+)|(\d+))|([A-Za-z][A-Za-z0-9]+));/g,
    (
      match: string,
      hexDigits: string | undefined,
      decimalDigits: string | undefined,
      name: string | undefined
    ) => {
      if (name) {
        const entity = NAMED_ENTITIES.get(name);

        if (entity === undefined) {
          failed = true;

          return match;
        }

        return entity;
      }

      const codePoint = Number.parseInt(
        hexDigits ?? decimalDigits ?? "",
        hexDigits ? 16 : 10
      );

      if (codePoint >= 0xd800 && codePoint <= 0xdfff) {
        failed = true;

        return match;
      }

      try {
        return String.fromCodePoint(codePoint);
      } catch {
        failed = true;

        return match;
      }
    }
  );

  return failed || decoded === value ? null : decoded;
}

function decodeBase64(value: string) {
  if (value.length < 8 || value.length % 4 === 1) {
    return null;
  }

  const base64url = /^[A-Za-z0-9_-]+={0,2}$/.test(value) && /[-_]/.test(value);

  if (!base64url && !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    return null;
  }

  const encoding = base64url ? "base64url" : "base64";

  let buffer: Buffer;

  try {
    buffer = Buffer.from(value, encoding);
  } catch {
    return null;
  }

  // 只接受 canonical 编码，避免误伤普通字符串
  if (
    buffer.toString(encoding).replace(/=+$/, "") !== value.replace(/=+$/, "")
  ) {
    return null;
  }

  let decoded;

  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    return null;
  }

  if (!decoded || decoded === value) {
    return null;
  }

  return isPrintableText(decoded) ? decoded : null;
}

function isPrintableText(value: string) {
  for (const character of value) {
    const codePoint = character.codePointAt(0);

    if (codePoint == null) {
      return false;
    }

    if (codePoint === 9 || codePoint === 10 || codePoint === 13) {
      continue;
    }

    if (codePoint < 0x20 || codePoint === 0x7f) {
      return false;
    }
  }

  return true;
}
