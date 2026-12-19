import type { Token } from "./normalize-tokens.js";
import { HOLE_TOKEN } from "./normalize-tokens.js";

const BINARY_PRECEDENCE = new Map<string, number>([
  ["??", 1],
  ["||", 2],
  ["&&", 3],
  ["|", 4],
  ["^", 5],
  ["&", 6],
  ["==", 7],
  ["!=", 7],
  ["===", 7],
  ["!==", 7],
  ["<", 8],
  ["<=", 8],
  [">", 8],
  [">=", 8],
  ["in", 8],
  ["instanceof", 8],
  ["<<", 9],
  [">>", 9],
  [">>>", 9],
  ["+", 10],
  ["-", 10],
  ["*", 11],
  ["/", 11],
  ["%", 11],
  ["**", 12],
]);

const ASSIGNMENT_OPERATORS = new Set([
  "=",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "**=",
  "<<=",
  ">>=",
  ">>>=",
  "&=",
  "|=",
  "^=",
  "&&=",
  "||=",
  "??=",
]);

const PREFIX_KEYWORD_UNARY = new Set(["await", "delete", "typeof", "void"]);
const PREFIX_PUNCTUATION_UNARY = new Set(["!", "~", "+", "-"]);
const UNSUPPORTED_STATEMENT_KEYWORDS = new Set([
  "case",
  "catch",
  "class",
  "debugger",
  "default",
  "do",
  "else",
  "finally",
  "for",
  "switch",
  "try",
  "with",
]);

class ProbeSourceParser {
  private readonly tokens: readonly Token[];
  private index = 0;

  constructor(tokens: readonly Token[]) {
    this.tokens = tokens;
  }

  parseFunctionSource() {
    const first = this.current();

    if (!first) {
      throw new Error("invalid probe check source");
    }

    let output: string[];

    if (first.value === "function") {
      output = this.parseFunctionExpression();
    } else if (this.isArrowStart()) {
      output = this.parseArrow();
    } else if (first.kind === "identifier" && this.value(1) === "(") {
      const name = this.consume();
      const parameters = this.parseParameters();
      const body = this.parseBlock();

      output = [name.value, ...parameters, ...body];
    } else {
      throw new Error("invalid probe check source");
    }

    if (!this.atEnd()) {
      throw new Error("invalid probe check source");
    }

    return output;
  }

  private current() {
    return this.tokens[this.index];
  }

  private value(offset = 0) {
    return this.tokens[this.index + offset]?.value;
  }

  private atEnd() {
    return this.index >= this.tokens.length;
  }

  private is(value: string) {
    return this.value() === value;
  }

  private consume() {
    const token = this.current();

    if (!token) {
      throw new Error("invalid probe check source");
    }

    this.index++;

    return token;
  }

  private expect(value: string) {
    const token = this.consume();

    if (token.value !== value) {
      throw new Error("invalid probe check source");
    }

    return token;
  }

  private consumeOptionalSemicolon() {
    if (this.is(";")) {
      this.consume();
    }
  }

  private parsePropertyName() {
    const token = this.consume();

    if (token.kind !== "identifier") {
      throw new Error("invalid probe check source");
    }

    return token.value;
  }

  private isArrowStart() {
    const first = this.current();

    if (!first) {
      return false;
    }

    if (
      first.kind === "identifier" &&
      first.value !== "async" &&
      this.value(1) === "=>"
    ) {
      return true;
    }

    if (first.value !== "(") {
      return false;
    }

    let depth = 0;

    for (let cursor = this.index; cursor < this.tokens.length; cursor++) {
      const token = this.tokens[cursor];

      if (!token) {
        break;
      }

      if (token.value === "(") {
        depth++;
      } else if (token.value === ")") {
        depth--;

        if (depth === 0) {
          return this.tokens[cursor + 1]?.value === "=>";
        }
      }
    }

    return false;
  }

  private parseArrow() {
    const first = this.current();

    if (!first) {
      throw new Error("invalid probe check source");
    }

    let parameters: string[];

    if (first.kind === "identifier" && this.value(1) === "=>") {
      this.consume();
      parameters = ["(", first.value, ")"];
    } else {
      this.expect("(");
      parameters = ["(", ...this.parseParameterItems(")"), ")"];
      this.expect(")");
    }

    this.expect("=>");
    const body = this.is("{") ? this.parseBlock() : this.parseAssignment();

    return ["(", ...parameters, "=>", ...body, ")"];
  }

  private parseParameterItems(stopValue: string) {
    const items: string[] = [];

    while (!this.is(stopValue)) {
      const token = this.current();

      if (!token) {
        throw new Error("invalid probe check source");
      }

      if (token.value === "...") {
        this.consume();
        items.push("...", this.parseBindingIdentifier());
      } else {
        items.push(this.parseBindingIdentifier());

        if (this.is("=")) {
          this.consume();
          items.push("=", ...this.parseAssignment());
        }
      }

      if (this.is(",")) {
        this.consume();

        if (this.is(stopValue)) {
          break;
        }

        items.push(",");
        continue;
      }

      break;
    }

    return items;
  }

  private parseBindingIdentifier() {
    const token = this.consume();

    if (token.kind !== "identifier") {
      throw new Error("invalid probe check source");
    }

    return token.value;
  }

  private parseParameters() {
    this.expect("(");
    const items = this.parseParameterItems(")");

    this.expect(")");

    return ["(", ...items, ")"];
  }

  private parseFunctionExpression() {
    this.expect("function");
    const output = ["function"];

    if (this.is("*")) {
      this.consume();
      output.push("*");
    }

    if (this.current()?.kind === "identifier" && !this.is("(")) {
      output.push(this.consume().value);
    }

    output.push(...this.parseParameters(), ...this.parseBlock());

    return output;
  }

  private parseBlock() {
    this.expect("{");
    const output = ["{"];

    while (!this.is("}")) {
      if (this.atEnd()) {
        throw new Error("invalid probe check source");
      }

      if (this.is(";")) {
        this.consume();
        continue;
      }

      output.push(...this.parseStatement());
    }

    this.expect("}");

    return [...output, "}"];
  }

  private parseStatement(): string[] {
    const token = this.current();

    if (!token) {
      throw new Error("invalid probe check source");
    }

    if (token.value === "{") {
      return this.parseBlock();
    }

    if (
      token.value === "const" ||
      token.value === "let" ||
      token.value === "var"
    ) {
      return this.parseVariableStatement();
    }

    if (token.value === "return") {
      return this.parseReturnStatement();
    }

    if (token.value === "if") {
      return this.parseIfStatement();
    }

    if (token.value === "throw") {
      this.consume();
      const expression = this.parseExpression();

      this.consumeOptionalSemicolon();

      return ["throw", ...expression, ";"];
    }

    if (token.value === "while") {
      this.consume();
      this.expect("(");
      const test = this.parseExpression();

      this.expect(")");
      const body = this.parseStatement();

      return ["while", "(", ...test, ")", ...body];
    }

    if (token.value === "function") {
      return this.parseFunctionExpression();
    }

    if (token.value === "break" || token.value === "continue") {
      this.consume();

      if (this.current()?.kind === "identifier") {
        this.consume();
      }

      this.consumeOptionalSemicolon();

      return [token.value, ";"];
    }

    if (
      token.kind === "identifier" &&
      UNSUPPORTED_STATEMENT_KEYWORDS.has(token.value)
    ) {
      throw new Error("invalid probe check source");
    }

    const expression = this.parseExpression();

    this.consumeOptionalSemicolon();

    return [...expression, ";"];
  }

  private parseVariableStatement() {
    const keyword = this.consume().value;
    const output = [keyword];

    while (true) {
      output.push(this.parseBindingIdentifier());

      if (this.is("=")) {
        this.consume();
        output.push("=", ...this.parseAssignment());
      }

      if (this.is(",")) {
        this.consume();
        output.push(",");
        continue;
      }

      break;
    }

    this.consumeOptionalSemicolon();

    return [...output, ";"];
  }

  private parseReturnStatement() {
    this.expect("return");

    if (this.is(";")) {
      this.consume();

      return ["return", ";"];
    }

    if (this.is("}") || this.atEnd()) {
      return ["return", ";"];
    }

    const expression = this.parseExpression();

    this.consumeOptionalSemicolon();

    return ["return", ...expression, ";"];
  }

  private parseIfStatement() {
    this.expect("if");
    this.expect("(");
    const test = this.parseExpression();

    this.expect(")");
    const consequent = this.parseStatement();
    const output = ["if", "(", ...test, ")", ...consequent];

    if (this.is("else")) {
      this.consume();
      output.push("else", ...this.parseStatement());
    }

    return output;
  }

  private parseExpression() {
    const first = this.parseAssignment();

    if (!this.is(",")) {
      return first;
    }

    const output = ["(", ...first];

    while (this.is(",")) {
      this.consume();
      output.push(",", ...this.parseAssignment());
    }

    output.push(")");

    return output;
  }

  private parseAssignment(): string[] {
    if (this.isArrowStart()) {
      return this.parseArrow();
    }

    const left = this.parseConditional();
    const operator = this.current();

    if (operator && ASSIGNMENT_OPERATORS.has(operator.value)) {
      this.consume();
      const right = this.parseAssignment();

      return ["(", ...left, operator.value, ...right, ")"];
    }

    return left;
  }

  private parseConditional() {
    const test = this.parseBinary(1);

    if (!this.is("?")) {
      return test;
    }

    this.consume();
    const consequent = this.parseAssignment();

    this.expect(":");
    const alternate = this.parseAssignment();

    return ["(", ...test, "?", ...consequent, ":", ...alternate, ")"];
  }

  private parseBinary(minPrecedence: number): string[] {
    let left = this.parseUnary();

    while (true) {
      const operator = this.current();

      if (!operator) {
        break;
      }

      const precedence = BINARY_PRECEDENCE.get(operator.value);

      if (precedence === undefined || precedence < minPrecedence) {
        break;
      }

      this.consume();
      const right = this.parseBinary(
        operator.value === "**" ? precedence : precedence + 1
      );

      const combined = ["("];

      for (const token of left) {
        combined.push(token);
      }

      combined.push(operator.value);

      for (const token of right) {
        combined.push(token);
      }

      combined.push(")");
      left = combined;
    }

    return left;
  }

  private parseUnary(): string[] {
    const token = this.current();

    if (!token) {
      throw new Error("invalid probe check source");
    }

    if (token.kind === "identifier" && PREFIX_KEYWORD_UNARY.has(token.value)) {
      this.consume();

      return [token.value, ...this.parseUnary()];
    }

    if (
      token.kind === "punctuation" &&
      (PREFIX_PUNCTUATION_UNARY.has(token.value) ||
        token.value === "++" ||
        token.value === "--")
    ) {
      this.consume();

      return [token.value, ...this.parseUnary()];
    }

    if (token.value === "new") {
      this.consume();
      const base = this.parseNewBase();

      return this.parsePostfixContinuation(base);
    }

    return this.parsePostfix();
  }

  private parseNewBase() {
    let base = this.parsePrimary();

    base = this.parseMemberContinuation(base);

    if (this.is("(")) {
      base = [...base, ...this.parseArguments()];
    }

    return ["new", ...base];
  }

  private parseMemberContinuation(base: string[]) {
    const output = [...base];

    while (true) {
      const token = this.current();

      if (!token) {
        break;
      }

      if (token.value === ".") {
        this.consume();
        output.push(".", this.parsePropertyName());
        continue;
      }

      if (token.value === "." || token.value === "?.") {
        throw new Error("invalid probe check source");
      }

      if (token.value === "[") {
        this.consume();
        const index = this.parseExpression();

        this.expect("]");
        output.push("[", ...index, "]");
        continue;
      }

      break;
    }

    return output;
  }

  private parsePostfix() {
    const base = this.parsePrimary();

    return this.parsePostfixContinuation(base);
  }

  private parsePostfixContinuation(base: string[]) {
    const output = [...base];

    while (true) {
      const token = this.current();

      if (!token) {
        break;
      }

      if (token.value === ".") {
        this.consume();
        output.push(".", this.parsePropertyName());
        continue;
      }

      if (token.value === "?.") {
        this.consume();
        output.push("?.");

        if (this.is("(")) {
          output.push(...this.parseArguments());
          continue;
        }

        if (this.is("[")) {
          this.consume();
          const expression = this.parseExpression();

          this.expect("]");
          output.push("[", ...expression, "]");
          continue;
        }

        output.push(this.parsePropertyName());
        continue;
      }

      if (token.value === "[") {
        this.consume();
        const expression = this.parseExpression();

        this.expect("]");
        output.push("[", ...expression, "]");
        continue;
      }

      if (token.value === "(") {
        output.push(...this.parseArguments());
        continue;
      }

      if (token.value === "++" || token.value === "--") {
        this.consume();
        output.push(token.value);
        continue;
      }

      break;
    }

    return output;
  }

  private parseArguments() {
    this.expect("(");
    const output = ["("];

    if (!this.is(")")) {
      while (true) {
        if (this.is("...")) {
          this.consume();
          output.push("...");
        }

        output.push(...this.parseAssignment());

        if (this.is(",")) {
          this.consume();

          if (this.is(")")) {
            break;
          }

          output.push(",");
          continue;
        }

        break;
      }
    }

    this.expect(")");

    return [...output, ")"];
  }

  private parseArray() {
    this.expect("[");
    const items: (string[] | null)[] = [];

    while (!this.is("]")) {
      if (this.atEnd()) {
        throw new Error("invalid probe check source");
      }

      if (this.is(",")) {
        this.consume();
        items.push(null);
        continue;
      }

      const item = this.is("...")
        ? (this.consume(), ["...", ...this.parseAssignment()])
        : this.parseAssignment();

      items.push(item);

      if (this.is(",")) {
        this.consume();
        continue;
      }

      break;
    }

    this.expect("]");
    const output = ["["];
    let first = true;

    for (const item of items) {
      if (!first) {
        output.push(",");
      }

      first = false;

      if (item === null) {
        output.push(HOLE_TOKEN);
      } else {
        output.push(...item);
      }
    }

    output.push("]");

    return output;
  }

  private parseObject() {
    this.expect("{");
    const output = ["{"];

    while (!this.is("}")) {
      if (this.atEnd()) {
        throw new Error("invalid probe check source");
      }

      if (output.length > 1) {
        output.push(",");
      }

      if (this.is("...")) {
        this.consume();
        output.push("...", ...this.parseAssignment());
      } else {
        const key = this.current();

        if (!key) {
          throw new Error("invalid probe check source");
        }

        if (key.value === "[") {
          this.consume();
          const expression = this.parseExpression();

          this.expect("]");
          output.push("[", ...expression, "]");
        } else if (
          key.kind === "identifier" ||
          key.kind === "string" ||
          key.kind === "number"
        ) {
          this.consume();
          output.push(key.value);
        } else {
          throw new Error("invalid probe check source");
        }

        if (this.is(":")) {
          this.consume();
          output.push(":", ...this.parseAssignment());
        } else if (this.is("(")) {
          output.push(...this.parseParameters(), ...this.parseBlock());
        }
      }

      if (this.is(",")) {
        this.consume();
        continue;
      }

      break;
    }

    this.expect("}");

    return [...output, "}"];
  }

  private parsePrimary() {
    const token = this.current();

    if (!token) {
      throw new Error("invalid probe check source");
    }

    if (
      token.kind === "number" ||
      token.kind === "string" ||
      token.kind === "template" ||
      token.kind === "regex"
    ) {
      this.consume();

      return [token.value];
    }

    if (token.kind === "identifier") {
      if (token.value === "function") {
        return this.parseFunctionExpression();
      }

      this.consume();

      return [token.value];
    }

    if (token.kind === "punctuation") {
      if (token.value === "(") {
        this.consume();
        const expression = this.parseExpression();

        this.expect(")");

        return expression;
      }

      if (token.value === "[") {
        return this.parseArray();
      }

      if (token.value === "{") {
        return this.parseObject();
      }
    }

    throw new Error("invalid probe check source");
  }
}

/**
 * 规范化探针检查函数源码，仅消除转译器可变的格式差异。
 *
 * @param {string} source
 * @returns {string}
 */

/**
 * 解析探针检查函数的 token 序列并输出规范化 token。
 *
 * @param {readonly Token[]} tokens
 * @returns {string[]}
 */
export function parseProbeCheckTokens(tokens: readonly Token[]) {
  return new ProbeSourceParser(tokens).parseFunctionSource();
}
