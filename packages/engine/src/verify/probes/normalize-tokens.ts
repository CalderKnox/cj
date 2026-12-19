/**
 * 探针检查函数源码的词法分析辅助：作为 normalize.ts 的轻量分词层。
 */

/** 词法 token 种类。 */
export type TokenKind =
  | "identifier"
  | "number"
  | "string"
  | "template"
  | "regex"
  | "punctuation";

/** 规范化后的词法 token。 */
export interface Token {
  readonly kind: TokenKind;
  readonly value: string;
}

/** 数组空洞占位 token。 */
export const HOLE_TOKEN = "<hole>";

const IDENTIFIER_START = /[\p{ID_Start}$_]/u;
const IDENTIFIER_PART = /[\p{ID_Continue}$\u200C\u200D]/u;

const PUNCTUATION = [
  ">>>=",
  "&&=",
  "||=",
  "??=",
  "===",
  "!==",
  "**=",
  "<<=",
  ">>=",
  ">>>",
  "...",
  "?.",
  "??",
  "=>",
  "==",
  "!=",
  "<=",
  ">=",
  "&&",
  "||",
  "++",
  "--",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "&=",
  "|=",
  "^=",
  "<<",
  ">>",
  "**",
];

const REGEX_PREFIX_KEYWORDS = new Set([
  "await",
  "case",
  "delete",
  "do",
  "else",
  "extends",
  "in",
  "instanceof",
  "new",
  "of",
  "return",
  "throw",
  "typeof",
  "void",
  "yield",
]);

function isRegexAllowed(previous: Token | undefined) {
  if (!previous) {
    return true;
  }

  if (previous.kind === "identifier") {
    return REGEX_PREFIX_KEYWORDS.has(previous.value);
  }

  if (previous.kind !== "punctuation") {
    return false;
  }

  return (
    previous.value !== ")" &&
    previous.value !== "]" &&
    previous.value !== "}" &&
    previous.value !== "++" &&
    previous.value !== "--"
  );
}

function decodeStringLiteral(source: string, start: number) {
  const quote = source.charAt(start);
  let index = start + 1;
  let value = "";

  while (index < source.length) {
    const current = source.charAt(index);

    if (current === quote) {
      index++;
      break;
    }

    if (current !== "\\") {
      value += current;
      index++;
      continue;
    }

    index++;
    const escaped = source.charAt(index);

    if (escaped === "") {
      break;
    }

    if (escaped === "\r") {
      index++;
      if (source.charAt(index) === "\n") {
        index++;
      }
      continue;
    }

    if (escaped === "\n" || escaped === "\u2028" || escaped === "\u2029") {
      index++;
      continue;
    }

    if (escaped === "x") {
      const hex = source.slice(index + 1, index + 3);

      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        value += String.fromCharCode(Number.parseInt(hex, 16));
        index += 3;
      } else {
        value += "x";
        index++;
      }
      continue;
    }

    if (escaped === "u") {
      if (source.charAt(index + 1) === "{") {
        const close = source.indexOf("}", index + 2);
        const hex = close === -1 ? "" : source.slice(index + 2, close);
        const codePoint = /^[0-9a-fA-F]+$/.test(hex)
          ? Number.parseInt(hex, 16)
          : Number.NaN;

        if (close !== -1 && codePoint <= 0x10ffff) {
          value += String.fromCodePoint(codePoint);
          index = close + 1;
          continue;
        }
      } else {
        const hex = source.slice(index + 1, index + 5);

        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          value += String.fromCharCode(Number.parseInt(hex, 16));
          index += 5;
          continue;
        }
      }

      value += "u";
      index++;
      continue;
    }

    if (escaped === "0" && !/[0-9]/.test(source.charAt(index + 1))) {
      value += "\0";
      index++;
      continue;
    }

    const simple = new Map<string, string>([
      ["b", "\b"],
      ["f", "\f"],
      ["n", "\n"],
      ["r", "\r"],
      ["t", "\t"],
      ["v", "\v"],
    ]);

    value += simple.get(escaped) ?? escaped;
    index++;
  }

  return { value, next: index };
}

function scanTemplateExpression(source: string, start: number) {
  let index = start;
  let depth = 1;

  while (index < source.length) {
    const current = source.charAt(index);

    if (current === "\\") {
      index += 2;
      continue;
    }

    if (current === "`") {
      index = readTemplateLiteral(source, index).next;
      continue;
    }

    if (current === '"' || current === "'") {
      index = decodeStringLiteral(source, index).next;
      continue;
    }

    if (current === "{") {
      depth++;
      index++;
      continue;
    }

    if (current === "}") {
      depth--;
      index++;

      if (depth === 0) {
        return index;
      }

      continue;
    }

    index++;
  }

  return index;
}

function readTemplateLiteral(source: string, start: number) {
  let index = start + 1;

  while (index < source.length) {
    const current = source.charAt(index);

    if (current === "\\") {
      index += 2;
      continue;
    }

    if (current === "`") {
      index++;
      return { value: source.slice(start, index), next: index };
    }

    if (current === "$" && source.charAt(index + 1) === "{") {
      index = scanTemplateExpression(source, index + 2);
      continue;
    }

    index++;
  }

  return { value: source.slice(start, index), next: index };
}

function readRegexLiteral(source: string, start: number) {
  let index = start + 1;
  let inCharacterClass = false;

  while (index < source.length) {
    const current = source.charAt(index);

    if (current === "\\") {
      index += 2;
      continue;
    }

    if (
      current === "\n" ||
      current === "\r" ||
      current === "\u2028" ||
      current === "\u2029"
    ) {
      break;
    }

    if (current === "[") {
      inCharacterClass = true;
    } else if (current === "]") {
      inCharacterClass = false;
    } else if (current === "/" && !inCharacterClass) {
      index++;
      break;
    }

    index++;
  }

  while (index < source.length && /[a-z]/i.test(source.charAt(index))) {
    index++;
  }

  return { value: source.slice(start, index), next: index };
}

function readNumberLiteral(source: string, start: number) {
  let index = start;

  if (
    source.charAt(index) === "0" &&
    /[xXoObB]/.test(source.charAt(index + 1))
  ) {
    const prefix = source.charAt(index + 1).toLowerCase();
    const digits =
      prefix === "x" ? /[0-9a-fA-F_]/ : prefix === "o" ? /[0-7_]/ : /[01_]/;

    index += 2;

    while (index < source.length && digits.test(source.charAt(index))) {
      index++;
    }
  } else {
    while (index < source.length && /[0-9_]/.test(source.charAt(index))) {
      index++;
    }

    if (source.charAt(index) === ".") {
      index++;

      while (index < source.length && /[0-9_]/.test(source.charAt(index))) {
        index++;
      }
    }

    if (/[eE]/.test(source.charAt(index))) {
      let exponent = index + 1;

      if (/[+-]/.test(source.charAt(exponent))) {
        exponent++;
      }

      if (/[0-9]/.test(source.charAt(exponent))) {
        index = exponent;

        while (index < source.length && /[0-9_]/.test(source.charAt(index))) {
          index++;
        }
      }
    }
  }

  const bigint = source.charAt(index) === "n";

  if (bigint) {
    index++;
  }

  const raw = source
    .slice(start, bigint ? index - 1 : index)
    .replaceAll("_", "");
  let value: string;

  if (bigint) {
    value = `${BigInt(raw).toString()}n`;
  } else {
    const number = Number(raw);

    value = Number.isFinite(number) ? String(number) : raw;
  }

  return { value: `#${value}`, next: index };
}

interface TokenScan {
  readonly kind: TokenKind;
  readonly value: string;
  readonly next: number;
}

function scanToken(kind: TokenKind, value: string, next: number) {
  const token: TokenScan = { kind, value, next };

  return token;
}

function isLineBreak(char: string) {
  return (
    char === "\n" || char === "\r" || char === "\u2028" || char === "\u2029"
  );
}

function skipLineComment(source: string, start: number) {
  let index = start + 2;

  while (index < source.length && !isLineBreak(source.charAt(index))) {
    index++;
  }

  return index;
}

function skipBlockComment(source: string, start: number) {
  let index = start + 2;

  while (
    index < source.length &&
    !(source.charAt(index) === "*" && source.charAt(index + 1) === "/")
  ) {
    index++;
  }

  return index + 2;
}

function skipComment(source: string, start: number) {
  const next = source.charAt(start + 1);

  if (next === "/") {
    return skipLineComment(source, start);
  }

  if (next === "*") {
    return skipBlockComment(source, start);
  }

  return null;
}

function startsNumber(source: string, start: number, current: string) {
  return (
    /[0-9]/.test(current) ||
    (current === "." && /[0-9]/.test(source.charAt(start + 1)))
  );
}

function readStringToken(source: string, start: number) {
  const literal = decodeStringLiteral(source, start);

  return scanToken("string", JSON.stringify(literal.value), literal.next);
}

function readTemplateToken(source: string, start: number) {
  const literal = readTemplateLiteral(source, start);

  return scanToken("template", literal.value, literal.next);
}

function readRegexToken(source: string, start: number) {
  const literal = readRegexLiteral(source, start);

  return scanToken("regex", literal.value, literal.next);
}

function readNumericToken(source: string, start: number) {
  const literal = readNumberLiteral(source, start);

  return scanToken("number", literal.value, literal.next);
}

function readIdentifierToken(source: string, start: number) {
  let end = start + 1;

  while (end < source.length && IDENTIFIER_PART.test(source.charAt(end))) {
    end++;
  }

  return scanToken("identifier", source.slice(start, end), end);
}

function matchPunctuation(source: string, start: number) {
  for (const candidate of PUNCTUATION) {
    if (!source.startsWith(candidate, start)) {
      continue;
    }

    if (
      candidate === "?." &&
      /[0-9]/.test(source.charAt(start + candidate.length))
    ) {
      continue;
    }

    return candidate;
  }

  return null;
}

function readPunctuationToken(source: string, start: number) {
  const operator = matchPunctuation(source, start);

  if (operator) {
    return scanToken("punctuation", operator, start + operator.length);
  }

  return scanToken("punctuation", source.charAt(start), start + 1);
}

function readToken(source: string, start: number, previous: Token | undefined) {
  const current = source.charAt(start);

  if (current === '"' || current === "'") {
    return readStringToken(source, start);
  }

  if (current === "`") {
    return readTemplateToken(source, start);
  }

  if (current === "/" && isRegexAllowed(previous)) {
    return readRegexToken(source, start);
  }

  if (startsNumber(source, start, current)) {
    return readNumericToken(source, start);
  }

  if (IDENTIFIER_START.test(current)) {
    return readIdentifierToken(source, start);
  }

  return readPunctuationToken(source, start);
}

/**
 * 将 JS 源码切分为保留语义信息的 token 序列。
 *
 * @param {string} source
 * @returns {Token[]}
 */
export function tokenize(source: string) {
  const tokens: Token[] = [];
  let index = 0;

  while (index < source.length) {
    const current = source.charAt(index);

    if (/\s/.test(current)) {
      index++;
      continue;
    }

    if (current === "/") {
      const commentEnd = skipComment(source, index);

      if (commentEnd !== null) {
        index = commentEnd;
        continue;
      }
    }

    const token = readToken(source, index, tokens.at(-1));

    tokens.push({ kind: token.kind, value: token.value });
    index = token.next;
  }

  return tokens;
}

const VITE_IMPORT_REF = /^__vite_ssr_import_\d+__$/;

/**
 * 折叠 Vite SSR 转译器插入的 import 引用与 `(0, ref.fn)` 调用包装。
 *
 * @param {readonly Token[]} tokens
 * @returns {Token[]}
 */
export function collapseViteImports(tokens: readonly Token[]) {
  const output: Token[] = [];
  let index = 0;

  while (index < tokens.length) {
    const first = tokens[index];

    if (!first) {
      break;
    }

    const second = tokens[index + 1];
    const third = tokens[index + 2];
    const fourth = tokens[index + 3];
    const fifth = tokens[index + 4];
    const sixth = tokens[index + 5];
    const seventh = tokens[index + 6];

    if (
      first.value === "(" &&
      second?.kind === "number" &&
      second.value === "#0" &&
      third?.value === "," &&
      fourth?.kind === "identifier" &&
      VITE_IMPORT_REF.test(fourth.value) &&
      fifth?.value === "." &&
      sixth?.kind === "identifier" &&
      seventh?.value === ")"
    ) {
      output.push(sixth);
      index += 7;
      continue;
    }

    if (
      first.kind === "identifier" &&
      VITE_IMPORT_REF.test(first.value) &&
      second?.value === "." &&
      third?.kind === "identifier"
    ) {
      output.push(third);
      index += 3;
      continue;
    }

    output.push(first);
    index++;
  }

  return output;
}
