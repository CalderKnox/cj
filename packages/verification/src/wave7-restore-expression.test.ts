import { parse } from "@babel/parser";
import type { NodePath } from "@babel/traverse";
import traverse from "@babel/traverse";
import * as t from "@babel/types";
import { deobfuscate, deobfuscateAsync } from "@cj/restore/deobfuscate.js";
import { collectCapturedBindings } from "@cj/restore/transformer/expression/captured-bindings.js";
import { getMemberChain } from "@cj/restore/transformer/expression/decoder-member-chain.js";
import { literalDataToValue } from "@cj/restore/transformer/expression/literal-data.js";
import { isNativeSourceNode } from "@cj/restore/transformer/expression/native-source-read.js";
import { isStaticInitializer } from "@cj/restore/transformer/expression/static-initializer.js";
import { describe, expect, it } from "vitest";

import { execute, normalize } from "./fixture-execution.js";

const SANDBOX = { sandbox: true, sandboxOptions: { timeoutMs: 1000 } };

function expression(source: string) {
  const ast = parse(source, { sourceType: "script" });
  const statement = ast.program.body[0];

  if (!statement || !t.isExpressionStatement(statement)) {
    throw new Error("expected expression statement");
  }

  return statement.expression;
}

function programPathOf(source: string) {
  const ast = parse(source, { sourceType: "script" });
  const found: NodePath<t.Program>[] = [];

  traverse(ast, {
    Program(path: NodePath<t.Program>) {
      found.push(path);
    },
  });
  const program = found[0];

  if (!program) {
    throw new Error("program not visited");
  }

  return program;
}

describe("wave7 restore expression hardening: literal data", () => {
  it("rejects unary operators that throw instead of propagating", () => {
    expect(literalDataToValue(expression("+1n"))).toEqual({ ok: false });
    expect(literalDataToValue(expression("+[1]"))).toEqual({ ok: false });

    expect(() => deobfuscate("JSON.stringify(+1n);")).not.toThrow();
    expect(() => deobfuscate("Object.values(+1n);")).not.toThrow();
    expect(() => deobfuscate("[+1n].flat();")).not.toThrow();
  });

  it("propagates hole options into nested arrays", () => {
    const result = literalDataToValue(expression("[[1,,3]]"), {
      holes: "absent",
    });

    expect(result.ok).toBe(true);

    if (!result.ok) {
      throw new Error("expected literal data");
    }

    const outer = result.value;

    if (!Array.isArray(outer) || !Array.isArray(outer[0])) {
      throw new Error("expected nested arrays");
    }

    expect(outer[0]).toHaveLength(3);
    expect(Object.hasOwn(outer[0], "1")).toBe(false);
  });

  it("stops at excessive nesting depth", () => {
    let node: t.Node = t.numericLiteral(1);

    for (let index = 0; index < 150; index++) {
      node = t.unaryExpression("!", node);
    }

    expect(literalDataToValue(node)).toEqual({ ok: false });
  });
});

describe("wave7 restore expression hardening: static initializers", () => {
  it("rejects initializers whose primitive evaluation can throw", () => {
    for (const source of [
      "1n + 1",
      "1n / 0n",
      "+1n",
      '"a" in 1',
      "1 instanceof 2",
    ]) {
      expect(isStaticInitializer(expression(source))).toBe(false);
    }

    for (const source of ["1 + 2", '"a" + "b"', "-1n", "typeof 1"]) {
      expect(isStaticInitializer(expression(source))).toBe(true);
    }
  });

  it("does not merge a throwing primitive initializer into let", () => {
    const input = `(function () {
      var read;
      try {
        {
          read = function () { return typeof x; };
          let x;
          x = 1n + 1;
        }
      } catch (error) {}
      return read();
    })()`;

    const output = deobfuscate(input);

    expect(normalize(output)).toContain("let x;");
    expect(execute(output)).toEqual(execute(input));
  });

  it("still merges a pure local binding read", () => {
    const input = "function f(value) { let a; a = value; return a; } f(1);";
    const output = deobfuscate(input);

    expect(normalize(output)).toContain("let a = value");
    expect(execute(output)).toEqual(execute(input));
  });
});

describe("wave7 restore expression hardening: captured bindings", () => {
  it("treats class instance field initializers as deferred capture", () => {
    const program = programPathOf(`
      function make() {
        let x = 1;
        class C { field = (x = 2); }
        return C;
      }
      make;
    `);
    const captured = collectCapturedBindings(program);
    const binding = program.scope
      .getBinding("make")
      ?.path.scope.getBinding("x");

    if (!binding) {
      throw new Error("binding not found");
    }

    expect(captured.has(binding)).toBe(true);
  });

  it("does not mark an inline local read as captured", () => {
    const program = programPathOf(`
      function read() {
        let value = 1;
        return value;
      }
      read;
    `);
    const captured = collectCapturedBindings(program);
    const binding = program.scope
      .getBinding("read")
      ?.path.scope.getBinding("value");

    if (!binding) {
      throw new Error("binding not found");
    }

    expect(captured.has(binding)).toBe(false);
  });
});

describe("wave7 restore expression hardening: right-value folding", () => {
  it("keeps intermediate writes observable through global accessors", () => {
    const input = `
      var log = [];
      Object.defineProperty(globalThis, "port", {
        set: function (value) { log.push(value); },
        configurable: true,
      });
      var port;
      port = (port = "abcd").slice(0, 2);
      log.join("|");
    `;
    const output = deobfuscate(input);

    expect(normalize(output)).toContain('(port = "abcd")');
    expect(execute(output)).toEqual(execute(input));
  });

  it("keeps intermediate writes observable through member writes", () => {
    const input = `
      var log = [];
      Object.defineProperty(globalThis, "port", {
        set: function (value) { log.push(value); },
        configurable: true,
      });
      globalThis.port = 0;
      var port;
      port = (port = "abcd").slice(0, 2);
      log.join("|");
    `;
    const output = deobfuscate(input);

    expect(normalize(output)).toContain('(port = "abcd")');
    expect(execute(output)).toEqual(execute(input));
  });

  it("still folds function-local self-referential chains", () => {
    const input =
      'function f() { var a; a = (a = "abcd").slice(0, 2); return a; } f();';
    const output = deobfuscate(input);

    expect(normalize(output)).toContain('var a = "ab"');
    expect(execute(output)).toEqual(execute(input));
  });
});

describe("wave7 restore expression hardening: decoder safety", () => {
  it("refuses mapped arguments aliasing in replay mode", async () => {
    const code = `
      function dec(x) {
        var args = arguments;
        args[0] = "z";
        return x;
      }
      var out = dec("a");
      out;
    `;
    const output = normalize(await deobfuscateAsync(code, SANDBOX));

    expect(output).toContain('dec("a")');
    expect(execute(output)).toEqual(execute(code));
  });

  it("still accepts parameterless arguments reads in replay mode", async () => {
    const code = `
      function dec() {
        var args = arguments;
        return args.length;
      }
      var out = dec();
      out;
    `;
    const output = normalize(await deobfuscateAsync(code, SANDBOX));

    expect(output).toContain("var out = 0");
    expect(execute(output)).toEqual(execute(code));
  });

  it("refuses member writes through local aliases of the decoder", async () => {
    const code = `
      var helper = "x";
      function dec() {
        var self = dec;
        self.n = 1;
        return helper;
      }
      var out = dec();
      String(dec.n) + "|" + out;
    `;
    const output = normalize(await deobfuscateAsync(code, SANDBOX));

    expect(output).toContain("dec()");
    expect(execute(output)).toEqual(execute(code));
  });

  it("still accepts fresh local array mutation inside a decoder", async () => {
    const code = `
      function dec(s) {
        var out = [];
        for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
        return out.join(",");
      }
      var out = dec("ab");
      out;
    `;
    const output = normalize(await deobfuscateAsync(code, SANDBOX));

    expect(output).toContain('var out = "97,98"');
    expect(execute(output)).toEqual(execute(code));
  });

  it("refuses engine-specific error stack and function source coercion", async () => {
    const stackCode = `
      function dec() { return new Error("x").stack; }
      var out = dec();
      out;
    `;
    const stackOutput = normalize(await deobfuscateAsync(stackCode, SANDBOX));

    expect(stackOutput).toContain("dec()");

    for (const code of [
      `
        function dec() {
          function inner(a) { return a; }
          return inner.toString();
        }
        var out = dec();
        out;
      `,
      `
        function dec() {
          function inner(a) { return a; }
          return inner + "";
        }
        var out = dec();
        out;
      `,
      `
        function dec() {
          function inner(a) { return a; }
          var alias = inner;
          return alias.toString();
        }
        var out = dec();
        out;
      `,
    ]) {
      const output = normalize(await deobfuscateAsync(code, SANDBOX));

      expect(output).toContain("dec()");
      expect(output).toContain("inner");
    }
  });

  it("still accepts fresh arrays built from literal string methods", async () => {
    const code = `
      function dec() {
        var chars = "ab".split("");
        chars[0] = "z";
        return chars.join("");
      }
      var out = dec();
      out;
    `;
    const output = normalize(await deobfuscateAsync(code, SANDBOX));

    expect(output).toContain('var out = "zb"');
    expect(execute(output)).toEqual(execute(code));
  });

  it("refuses observable member state through an alias in replay", async () => {
    const code = `
      function dec(i) {
        dec.n = (dec.n || 0) + 1;
        return "a";
      }
      var d = dec;
      var out = dec(0);
      String(d.n) + "|" + out;
    `;
    const output = normalize(await deobfuscateAsync(code, SANDBOX));

    expect(output).toContain("dec(0)");
    expect(execute(output)).toEqual(execute(code));
  });
});

describe("wave7 restore expression hardening: malformed AST depth guards", () => {
  it("stops native-source analysis at bounded depth", () => {
    let node: t.Node = t.numericLiteral(1);

    for (let index = 0; index < 100; index++) {
      node = t.unaryExpression("!", node);
    }

    expect(isNativeSourceNode(node)).toBe(false);
  });

  it("rejects overly deep member chains", () => {
    const head = t.identifier("root");
    let node: t.Expression = head;

    for (let index = 0; index < 300; index++) {
      node = t.memberExpression(node, t.identifier(`p${index}`));
    }

    const ast = t.file(t.program([t.expressionStatement(node)]));
    let found: NodePath<t.MemberExpression> | null = null;

    traverse(ast, {
      MemberExpression(path: NodePath<t.MemberExpression>) {
        if (!found) {
          found = path;
        }
      },
    });

    if (!found) {
      throw new Error("member chain not visited");
    }

    expect(getMemberChain(found)).toBeNull();
  });
});
