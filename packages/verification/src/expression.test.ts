import vm from "node:vm";

import type { DeobfuscateOptions } from "@cj/restore/deobfuscate.js";
import { deobfuscate } from "cj";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

function normalize(code: string) {
  return code.replaceAll(/\s+/g, " ").trim();
}

function transform(code: string, options: DeobfuscateOptions = {}) {
  return normalize(deobfuscate(code, options));
}

function execute(code: string) {
  try {
    return { ok: true, value: vm.runInNewContext(code) };
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
  } catch (error) {
    // SAFETY: vm.runInNewContext throws Error instances.
    return { ok: false, error: (error as Error).name };
  }
}

describe("constant folding", () => {
  it("folds arithmetic, shifts, bitwise and exponentiation", () => {
    expect(
      transform("var a = 0x10 * 2, b = 1 << 4, c = 2 ** 3, d = 12 & 10;")
    ).toBe("var a = 32; var b = 16; var c = 8; var d = 8;");
  });

  it("folds logical literals", () => {
    expect(transform('var a = !0, b = !1, c = !"", d = !"x";')).toBe(
      "var a = true; var b = false; var c = true; var d = false;"
    );
  });

  it("folds string concatenation", () => {
    expect(transform('var a = "he" + "llo";')).toBe('var a = "hello";');
  });

  it("coalesces string literal runs on a non-constant + spine", () => {
    expect(transform('var a = x + "n" + "s" + "t";')).toBe(
      'var a = x + "nst";'
    );

    expect(transform('var a = f() + "a" + "b";')).toBe('var a = f() + "ab";');
  });

  it("preserves coercion order and result when coalescing string runs", () => {
    const code = `(function () {
      var log = [];
      var x = { toString: function () { log.push("t"); return "v"; } };
      var joined = x + "n" + "s" + "t";
      return [joined, log.join(",")];
    })()`;

    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
  });

  it("preserves behavior for random string runs", () => {
    fc.assert(
      fc.property(
        fc.array(fc.stringMatching(/^[a-z]{1,4}$/), {
          minLength: 1,
          maxLength: 5,
        }),
        (pieces) => {
          const terms = pieces
            .map((piece) => JSON.stringify(piece))
            .join(" + ");
          const code = `(function (x) { return x + ${terms}; })("pre");`;
          const output = deobfuscate(code);

          expect(execute(output)).toEqual(execute(code));
        }
      ),
      { numRuns: 25, seed: 0x51_17_ae }
    );
  });

  it("normalizes numeric strings in arithmetic and bitwise operands", () => {
    expect(transform('var a = x - "0x1d3";')).toBe("var a = x - 467;");
    expect(transform('var a = "0x10" & x;')).toBe("var a = 16 & x;");
    expect(transform('var a = "" / x;')).toBe("var a = 0 / x;");
  });

  it("keeps numeric strings for +, NaN and -0", () => {
    for (const code of [
      'var a = x + "0x10";',
      'var a = x - "foo";',
      'var a = x - "-0";',
      'var a = x - "NaN";',
      'var a = x - "Infinity";',
      'var a = x - "1e400";',
      'var a = x - "-1e-400";',
      'var a = x < "2";',
      'var a = x == "2";',
    ]) {
      expect(transform(code)).toBe(code);
    }
  });

  it("normalizes large and whitespace numeric strings", () => {
    expect(transform('var a = x - " 1 ";')).toBe("var a = x - 1;");
    expect(transform('var a = x - "9007199254740993";')).toBe(
      "var a = x - 9007199254740992;"
    );
  });

  it("keeps BigInt mixing errors after normalization", () => {
    const code = '1n - "2";';
    const output = deobfuscate(code);

    expect(normalize(output)).toContain("1n - 2;");
    expect(execute(output)).toEqual(execute(code));
  });

  it("preserves ** precedence when normalizing negative strings", () => {
    const code =
      "(function () { var f = x => ('-2' ** x); return [f(3), f(0.5)]; })()";
    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
  });

  it("folds ternary, comma and comparisons", () => {
    expect(transform("var a = true ? 1 : 2, b = (1, 2, 3), c = 1 < 2;")).toBe(
      "var a = 1; var b = 3; var c = true;"
    );
  });

  it("simplifies short-circuit expressions", () => {
    expect(
      transform("var a = false && f(), b = true || f(), c = null ?? 1;")
    ).toBe("var a = false; var b = true; var c = 1;");
    expect(transform('var a = true && f(), b = 0 || "x";')).toBe(
      'var a = f(); var b = "x";'
    );
  });

  it("folds bigint, negative numbers and typeof", () => {
    expect(transform("var a = 1n + 2n, b = -(1 + 2), c = typeof 1;")).toBe(
      'var a = 3n; var b = -3; var c = "number";'
    );
  });

  it("does not fold identifiers or calls", () => {
    expect(transform("var a = x + 1; var b = f() + 1;")).toBe(
      "var a = x + 1; var b = f() + 1;"
    );
  });

  it("does not fold expressions that would need NaN/Infinity identifiers", () => {
    expect(transform("var a = 1 / 0; var b = 0 / 0;")).toBe(
      "var a = 1 / 0; var b = 0 / 0;"
    );
  });

  it("folds literal array/object coercion and own-property reads", () => {
    expect(
      transform(
        'var a = ![], b = +[], c = [] + [], d = "false"[0], e = [1, 2][1], f = ({k: "v"}).k;'
      )
    ).toBe(
      'var a = false; var b = 0; var c = ""; var d = "f"; var e = 2; var f = "v";'
    );
  });

  it("folds the JSFuck undefined marker only when prototypes are clean", () => {
    expect(transform("var a = [][[]];")).toBe("var a = void 0;");
    expect(transform("var b = ([][[]] + []);")).toBe('var b = "undefined";');

    const tainted = transform("Array.prototype.undefined = 1; var a = [][[]];");

    expect(tainted).toContain("[][[]]");
  });

  it("never folds inherited prototype reads", () => {
    const output = transform('var a = []["fill"], b = ({}).toString;');

    expect(output).not.toContain("undefined");
    expect(output).toContain("fill");
    expect(output).toContain("toString");
  });
});

describe("literal normalization", () => {
  it("normalizes radix and numeric separators", () => {
    expect(transform("var a = 0x1F, b = 0b1010, c = 0o17, d = 1_000;")).toBe(
      "var a = 31; var b = 10; var c = 15; var d = 1000;"
    );
  });

  it("decodes string escapes", () => {
    expect(transform('var a = "\\x41\\u0042", b = "\\n";')).toBe(
      'var a = "AB"; var b = "\\n";'
    );
  });
});

describe("directive safety", () => {
  it("keeps a real use-strict directive and its semantics", () => {
    const output = deobfuscate(
      '"use strict"; var a = 0x10; undeclaredStrict = 1;'
    );

    expect(normalize(output)).toMatch(/^"use strict"; var a = 16;/);
    expect(execute(output)).toEqual({ ok: false, error: "ReferenceError" });
  });

  it("does not turn an escaped not-a-directive into use strict", () => {
    const code = '"use\\x20strict"; undeclaredFromEscape = 1;';
    const output = deobfuscate(code);

    expect(output).toContain("\\x20strict");
    expect(execute(output)).toEqual(execute(code));
  });

  it("does not fold a concatenation into a directive", () => {
    const code = '"use " + "str" + "ict"; undeclaredFromFold = 1;';
    const output = deobfuscate(code);

    expect(normalize(output).startsWith('"use strict"')).toBe(false);
    expect(execute(output)).toEqual(execute(code));
  });

  it("protects parenthesized strings in prologue position", () => {
    const code = '("use strict"); undeclaredFromParen = 1;';
    const output = deobfuscate(code);

    // `(0, "use strict")` 是 protectDirectives 的保护序列；单一化 pass
    // 必须保留它，否则拆分会新增 no-unused-expressions 诊断。
    expect(normalize(output)).toMatch(/^0, "use strict";/);
    expect(execute(output)).toEqual(execute(code));
  });

  it("does not fold array/string lookups into a directive", () => {
    const code = '["use strict"][0]; undeclaredFromLookup = 1;';
    const output = deobfuscate(code);

    expect(normalize(output).startsWith('"use strict"')).toBe(false);
    expect(execute(output)).toEqual(execute(code));
  });

  it("does not turn a merged prologue sequence into a directive", () => {
    const code =
      'function f() { "use strict", x = 1; var x; return this; } r = (f() === undefined);';

    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
  });

  it("does not promote a string when the moved declaration precedes it", () => {
    const code =
      'function f() { var x; "use strict", x = 1; return this === undefined; } result = f();';

    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain('var x; "use strict"');
  });

  it("does not promote a sibling string when the moved declaration precedes it", () => {
    const code =
      'function f() { var x; "use strict"; x = 1; return this === undefined; } result = f();';

    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
  });

  it("does not promote a string when the assignment is nested", () => {
    const code =
      'function f() { var x; "use strict"; if (true) x = 1; return this === undefined; } result = f();';

    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain('var x; "use strict"');
  });
});

describe("template literals", () => {
  it("folds static templates", () => {
    expect(transform("var a = `hello`, b = `a${1}b`;")).toBe(
      'var a = "hello"; var b = "a1b";'
    );
  });

  it("keeps templates with dynamic expressions", () => {
    expect(transform("var a = `a${x}b`;")).toBe("var a = `a${x}b`;");
  });
});

describe("global decoder calls", () => {
  it("folds atob / URI / fromCharCode", () => {
    expect(
      transform(
        'var a = atob("aGVsbG8="), b = decodeURIComponent("%41"), c = String.fromCharCode(65, 66);'
      )
    ).toBe('var a = "hello"; var b = "A"; var c = "AB";');
  });

  it("does not fold shadowed globals", () => {
    expect(transform('function f(atob) { return atob("aGVsbG8="); }')).toBe(
      'function f(atob) { return atob("aGVsbG8="); }'
    );
  });

  it("does not fold reassigned globals", () => {
    expect(
      transform('atob = function (s) { return s; }; var a = atob("aGVsbG8=");')
    ).toBe('atob = function (s) { return s; }; var a = atob("aGVsbG8=");');
  });

  it("does not fold when direct eval exists", () => {
    expect(transform('eval("1"); var a = atob("aGVsbG8=");')).toBe(
      'eval("1"); var a = atob("aGVsbG8=");'
    );
  });

  it("does not fold non-constant arguments", () => {
    expect(transform("var a = decodeURIComponent(x);")).toBe(
      "var a = decodeURIComponent(x);"
    );
  });
});

describe("member access resolution", () => {
  it("resolves own properties of object literals", () => {
    expect(
      transform('var a = ({"a": 1})["a"], b = ({a: 2}).a, c = ({0: "z"})[0];')
    ).toBe('var a = 1; var b = 2; var c = "z";');
  });

  it("uses the last duplicate property", () => {
    expect(transform('var a = ({a: 1, a: 2})["a"];')).toBe("var a = 2;");
  });

  it("resolves array / string own properties", () => {
    expect(
      transform(
        'var a = [1, 2].length, b = ["x"][0], c = "abc".length, d = "abc"[1];'
      )
    ).toBe('var a = 2; var b = "x"; var c = 3; var d = "b";');
  });

  it("does not resolve inherited or missing properties", () => {
    const output = transform(
      'var a = ({}).toString, b = [1, 2]["map"], c = ({"__proto__": {x: 1}})["x"];'
    );

    expect(output).not.toContain("undefined");
    expect(output).toContain("toString");
    expect(output).toContain("map");
  });

  it("does not resolve accessors or spread objects", () => {
    const output = transform(
      'var a = ({get x() { return 1; }})["x"], b = ({...y})["x"];'
    );

    expect(output).toContain("get x");
    expect(output).toContain("...y");
  });

  it("does not resolve out-of-bounds indices", () => {
    expect(transform("var a = [1, 2][5];")).toBe("var a = [1, 2][5];");
  });

  it("does not resolve write targets", () => {
    const output = transform('({a: 1})["a"] = 2;');
    expect(output).not.toContain("1 = 2");
  });

  it("converts string computed keys to dot access", () => {
    expect(
      transform('var a = obj["foo"], b = obj["foo-bar"], c = obj["default"];')
    ).toBe('var a = obj.foo; var b = obj["foo-bar"]; var c = obj.default;');
  });

  it("flattens static computed object keys", () => {
    expect(transform('var a = ({ ["a"]: 1 }).a;')).toBe("var a = 1;");
    expect(transform('var a = ({ ["get"]: 1 }).get;')).toBe("var a = 1;");

    // 计算键 "__proto__" 创建自有属性，非计算键会设置原型。
    expect(transform('var a = ({ ["__proto__"]: 1 }).a;')).toContain(
      '["__proto__"]'
    );
  });
});

describe("regexp literal", () => {
  it("converts RegExp constructors with literal arguments", () => {
    expect(
      transform('var a = new RegExp("\\\\d+", "g"), b = RegExp("a");')
    ).toBe("var a = /\\d+/g; var b = /a/;");
  });

  it("keeps patterns that cannot be printed as a literal", () => {
    expect(transform('var a = new RegExp("a/b");')).toBe(
      'var a = new RegExp("a/b");'
    );
    expect(transform('var a = new RegExp("");')).toBe(
      'var a = new RegExp("");'
    );
  });

  it("keeps dynamic or shadowed RegExp", () => {
    expect(transform("var a = new RegExp(pattern);")).toBe(
      "var a = new RegExp(pattern);"
    );
    expect(transform('function f(RegExp) { return new RegExp("a"); }')).toBe(
      'function f(RegExp) { return new RegExp("a"); }'
    );
  });
});

describe("heuristic string decoding", () => {
  it("is disabled by default", () => {
    expect(transform('var a = "aGVsbG8=";')).toBe('var a = "aGVsbG8=";');
  });

  it("decodes base64 / URL / HTML entities when enabled", () => {
    expect(
      transform('var a = "aGVsbG8=", b = "a%20b", c = "a&amp;b";', {
        decodeStrings: true,
      })
    ).toBe('var a = "hello"; var b = "a b"; var c = "a&b";');
  });

  it("supports base64url and numeric HTML entities", () => {
    expect(
      transform('var a = "aGVsbG8_", b = "&#65;&#x42;";', {
        decodeStrings: true,
      })
    ).toBe('var a = "hello?"; var b = "AB";');
  });

  it("does not touch module specifiers or require paths", () => {
    expect(
      transform('import "aGVsbG8=";', {
        sourceType: "module",
        decodeStrings: true,
      })
    ).toBe('import "aGVsbG8=";');

    expect(transform('require("aGVsbG8=");', { decodeStrings: true })).toBe(
      'require("aGVsbG8=");'
    );
  });
});
