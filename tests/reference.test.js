import vm from "node:vm";

import { describe, expect, it } from "vitest";

import { deobfuscate } from "../src/index.js";

function normalize(code) {
  return code.replaceAll(/\s+/g, " ").trim();
}

function transform(code) {
  return normalize(deobfuscate(code));
}

function execute(code) {
  try {
    return { ok: true, value: vm.runInNewContext(code) };
  } catch (error) {
    return { ok: false, error: error.name };
  }
}

describe("string/constant array resolution", () => {
  it("replaces indexed reads and length", () => {
    expect(
      transform(
        'var table = ["alpha", "beta"]; console.log(table[0], table[1], table.length);'
      )
    ).toBe('var table = ["alpha", "beta"]; console.log("alpha", "beta", 2);');
  });

  it("resolves constant-expression elements", () => {
    expect(
      transform("var table = [1 + 1, 2 * 3]; use(table[0], table[1]);")
    ).toBe("var table = [2, 6]; use(2, 6);");
  });

  it("resolves reads inside nested functions", () => {
    expect(
      transform(
        'var table = ["a", "b"]; function get() { return table[1]; } use(get());'
      )
    ).toBe('var table = ["a", "b"]; function get() { return "b"; } use("b");');
  });

  it("resolves const tables in function scope", () => {
    expect(
      transform("function f() { const t = [10, 20]; return t[0] + t[1]; }")
    ).toBe("function f() { const t = [10, 20]; return 30; }");
  });

  it("does not resolve dynamic index reads", () => {
    // 索引来自未知调用，无法静态确定
    expect(
      transform('var table = ["a", "b"]; var i = pick(); use(table[i]);')
    ).toBe('var table = ["a", "b"]; var i = pick(); use(table[i]);');
  });

  it("does not resolve when the array is mutated", () => {
    const code = 'var table = ["a"]; table.push("b"); use(table[0]);';
    expect(transform(code)).toBe(code);
  });

  it("does not resolve when an element is written", () => {
    const code = 'var table = ["a"]; table[0] = "b"; use(table[0]);';
    expect(transform(code)).toBe(code);
  });

  it("does not resolve when the array is passed elsewhere", () => {
    const code = 'var table = ["a"]; consume(table); use(table[0]);';
    expect(transform(code)).toBe(code);
  });

  it("does not resolve reassigned bindings", () => {
    const code = 'var table = ["a"]; table = ["b"]; use(table[0]);';
    expect(transform(code)).toBe(code);
  });

  it("does not resolve destructuring write targets", () => {
    const code = 'var table = ["a"]; [table[0]] = ["b"]; use(table[0]);';
    expect(transform(code)).toBe(code);
  });

  it("does not resolve arrays with spread", () => {
    const code = 'var table = ["a", ...rest]; use(table[0], table.length);';
    expect(transform(code)).toBe(code);
  });

  it("does not resolve out-of-bounds or hole reads", () => {
    const code = 'var table = [, "b"]; use(table[0], table[2]);';
    expect(transform(code)).toBe(code);
  });

  it("preserves runtime behavior for resolved and unresolved reads", () => {
    const code = `(function () {
      var table = ["x", "y"];
      function pick(i) { return i === 0 ? table[0] : table[1]; }
      return pick(0) + pick(1) + table.length;
    })()`;

    const output = deobfuscate(code);
    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain('return i === 0 ? "x" : "y"');
  });

  it("chains with later passes across pipeline rounds", () => {
    expect(transform('var t = ["aGVsbG8="]; var x = atob(t[0]);')).toBe(
      'var t = ["aGVsbG8="]; var x = "hello";'
    );
  });
});

describe("object constant pool resolution", () => {
  it("resolves own property reads", () => {
    expect(
      transform('const pool = { a: 1, b: "x" }; use(pool.a, pool["b"]);')
    ).toBe('const pool = { a: 1, b: "x" }; use(1, "x");');
  });

  it("resolves reads inside nested functions", () => {
    expect(
      transform(
        "const pool = { a: 1 }; function get() { return pool.a; } use(get());"
      )
    ).toBe("const pool = { a: 1 }; function get() { return 1; } use(1);");
  });

  it("uses the last duplicate key", () => {
    expect(transform("const pool = { a: 1, a: 2 }; use(pool.a);")).toBe(
      "const pool = { a: 1, a: 2 }; use(2);"
    );
  });

  it("does not resolve missing / inherited properties", () => {
    const code = "const pool = {}; use(pool.toString);";
    expect(transform(code)).toBe(code);
  });

  it("does not resolve when the object is mutated", () => {
    const code = "const pool = { a: 1 }; pool.a = 2; use(pool.a);";
    expect(transform(code)).toBe(code);
  });

  it("does not resolve when the object escapes", () => {
    const code = "const pool = { a: 1 }; consume(pool); use(pool.a);";
    expect(transform(code)).toBe(code);
  });

  it("does not resolve dynamic keys", () => {
    const code = "const pool = { a: 1 }; use(pool[key]);";
    expect(transform(code)).toBe(code);
  });

  it("does not resolve accessors or spread objects", () => {
    const getter = "const pool = { get a() { return 1; } }; use(pool.a);";
    expect(transform(getter)).toBe(getter);

    const spread = "const pool = { ...rest }; use(pool.a);";
    expect(transform(spread)).toBe(spread);
  });

  it("does not resolve reads before the table is initialized", () => {
    const array = 'var first = table[0]; var table = ["x"];';
    expect(transform(array)).toBe(array);

    const object = "var first = pool.a; const pool = { a: 1 };";
    expect(transform(object)).toBe(object);
  });
});
