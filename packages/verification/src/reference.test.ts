import vm from "node:vm";

import { deobfuscate } from "cj";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

function normalize(code: string) {
  return code.replaceAll(/\s+/g, " ").trim();
}

function transform(code: string) {
  return normalize(deobfuscate(code));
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

function executeWith(code: string, context: vm.Context) {
  try {
    return { ok: true, value: vm.runInNewContext(code, context) };
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
  } catch (error) {
    // SAFETY: vm.runInNewContext throws Error instances.
    return { ok: false, error: (error as Error).name };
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

describe("literal tables: per-reference resolution", () => {
  it("folds static keys even when other references use dynamic keys", () => {
    const output = transform(
      "const pool = { a: 1, b: 2 }; use(pool[key], pool.a, pool.b);"
    );

    expect(output).toContain("pool[key]");
    expect(output).toContain("use(pool[key], 1, 2)");
  });

  it("does not fold tables containing function-valued properties", () => {
    const code =
      "const pool = { f: function () { return 1; }, a: 2 }; use(pool.f, pool.a);";
    expect(transform(code)).toBe(code);
  });

  it("does not fold arrays with non-constant sibling elements", () => {
    for (const code of [
      'var table = [start(), "b"]; use(table[1]);',
      "var table = [start()]; use(table.length);",
    ]) {
      expect(transform(code)).toBe(code);
    }
  });

  it("skips reads that are not provably initialized", () => {
    const output = transform(
      "var first = pool.a; var pool = { a: 1 }; var second = pool.a;"
    );

    expect(output).toContain("first = pool.a");
    expect(output).toContain("second = 1");
  });

  it("still refuses escaped or mutated tables entirely", () => {
    for (const code of [
      "const pool = { a: 1 }; use(pool); use(pool.a);",
      "const pool = { a: 1 }; pool[key] = 2; use(pool.a);",
    ]) {
      expect(transform(code)).toBe(code);
    }
  });

  it("does not fold tables containing methods or accessors", () => {
    for (const code of [
      "const pool = { f() { return 1; }, a: 2 }; use(pool.f, pool.a);",
      "const pool = { get a() { return 1; } }; use(pool.a);",
      "const pool = { a: 1, get a() { return 2; } }; use(pool.a);",
    ]) {
      expect(transform(code)).toBe(code);
    }
  });

  it("does not fold tables with spread or dynamic keys", () => {
    for (const code of [
      "const pool = { a: 1, ...{}, a: 2 }; use(pool.a);",
      "const pool = { [key]: 1, a: 2 }; use(pool.a);",
      "const pool = { a: 1, ...rest }; use(pool.a);",
      "const pool = { a: 1, [key]: 2 }; use(pool.a);",
    ]) {
      expect(transform(code)).toBe(code);
    }
  });

  it("does not fold object tables with a __proto__ definition", () => {
    const code = "const pool = { __proto__: null, a: 1 }; use(pool.a);";
    expect(transform(code)).toBe(code);
  });

  it("does not resolve reads that precede the declaration in a for header", () => {
    for (const declaration of ["var", "let"]) {
      const code = `(function () {
        try {
          for (${declaration} first = table[0], table = ["a"];;) { break; }
        } catch (error) {
          return error.name;
        }
        return typeof first;
      })()`;

      const output = deobfuscate(code);

      expect(normalize(output)).toContain("table[0]");
      expect(execute(output)).toEqual(execute(code));
    }
  });
});

describe("literal tables: mutation and prototype hazards", () => {
  it("keeps reads when a sibling getter can mutate the table", () => {
    const code = `(function () {
      const pool = { a: 1, get b() { this.a = 2; return 2; } };
      const x = pool.b;
      return [x, pool.a].join(",");
    })()`;

    const output = deobfuscate(code);

    expect(normalize(output)).toContain("pool.a");
    expect(execute(output)).toEqual(execute(code));
  });

  it("keeps reads when a non-null prototype can supply accessors", () => {
    const code = `(function () {
      const src = { get b() { this.a = 2; return 2; } };
      const pool = { __proto__: src, a: 1 };
      const x = pool.b;
      return [x, pool.a].join(",");
    })()`;

    const output = deobfuscate(code);

    expect(normalize(output)).toContain("pool.a");
    expect(execute(output)).toEqual(execute(code));
  });

  it("does not treat object methods as array read-only methods", () => {
    const code = `(function () {
      const pool = { a: 1, slice() { this.a = 2; return 0; } };
      pool.slice();
      return pool.a;
    })()`;

    const output = deobfuscate(code);

    expect(normalize(output)).toContain("pool.a");
    expect(execute(output)).toEqual(execute(code));
  });

  it("does not fold through optional calls", () => {
    const code = `(function () {
      const pool = { a: 1, m() { this.a = 2; } };
      pool.m?.();
      return pool.a;
    })()`;

    const output = deobfuscate(code);

    expect(normalize(output)).toContain("pool.a");
    expect(execute(output)).toEqual(execute(code));
  });
});

describe("literal tables: global-scope mutation hazards", () => {
  it("does not fold top-level tables writable through the global object", () => {
    const code =
      'var table = ["a"]; globalThis.table = ["b"]; var out = table[0]; out;';

    const output = deobfuscate(code);

    expect(normalize(output)).toContain("table[0]");
    expect(execute(output)).toEqual(execute(code));
  });

  it("does not fold top-level tables reachable from indirect eval", () => {
    const inner = 'table = ["b"];';
    const code = `let table = ["a"]; (0, eval)(${JSON.stringify(inner)}); var out = table[0]; out;`;

    const output = deobfuscate(code);

    expect(normalize(output)).toContain("table[0]");
    expect(execute(output)).toEqual(execute(code));
  });

  it("does not fold top-level tables reachable from the Function constructor", () => {
    const inner = 'table = ["b"];';
    const code = `var table = ["a"]; new Function(${JSON.stringify(inner)})(); var out = table[0]; out;`;

    const output = deobfuscate(code);

    expect(normalize(output)).toContain("table[0]");
    expect(execute(output)).toEqual(execute(code));
  });

  it("skips table folding entirely when global code execution exists", () => {
    // eval / Function 构造器会按名改写任意作用域绑定，沿用 collectGlobalTaint
    // 的保守策略：整个 pass 跳过，函数局部表也不折叠。
    const code = `function f() { const table = ["a"]; return table[0]; } var out = f(); new Function("return 1")(); out;`;

    const output = deobfuscate(code);

    expect(normalize(output)).toContain("table[0]");
    expect(execute(output)).toEqual(execute(code));
  });
});

describe("literal-table resolution properties", () => {
  const OBJECT_KEYS = ["alpha", "beta", "gamma", "delta"];

  const objectRow = fc.record({
    key: fc.constantFrom(...OBJECT_KEYS),
    value: fc.oneof(
      fc.integer({ min: -9, max: 9 }),
      fc.constantFrom("v0", "v1", "word")
    ),
  });

  const objectTable = fc.uniqueArray(objectRow, {
    maxLength: OBJECT_KEYS.length,
    selector: (row) => row.key,
  });

  const objectRead = fc.record({
    bracket: fc.boolean(),
    key: fc.constantFrom(...OBJECT_KEYS, "idx", "missing"),
  });

  function renderObjectRead({
    bracket,
    key,
  }: {
    bracket: boolean;
    key: string;
  }) {
    if (key === "idx") {
      return "pool[idx]";
    }

    return bracket ? `pool[${JSON.stringify(key)}]` : `pool.${key}`;
  }

  it("folds only static present keys in constant object tables", () => {
    fc.assert(
      fc.property(
        objectTable,
        fc.array(objectRead, { maxLength: 5, minLength: 1 }),
        (rows, reads) => {
          const entries = rows
            .map(({ key, value }) => `${key}: ${JSON.stringify(value)}`)
            .join(", ");
          const observed = reads.map(renderObjectRead).join(", ");
          const code = `(function () {
            const pool = { ${entries} };
            return [${observed}].join("|");
          })()`;

          const output = deobfuscate(code);
          const normalized = normalize(output);
          const context = { idx: 1 };

          expect(executeWith(output, context)).toEqual(
            executeWith(code, context)
          );

          const present = new Set(rows.map((row) => row.key));

          for (const read of reads) {
            if (present.has(read.key)) {
              // 证明可初始化 + 静态键 + 原始值：该引用必须折叠。
              expect(normalized).not.toContain(`pool.${read.key}`);
              expect(normalized).not.toContain(
                `pool[${JSON.stringify(read.key)}]`
              );
            } else if (read.key === "idx") {
              // 动态键：只跳过该引用，原样保留。
              expect(normalized).toContain("pool[idx]");
            } else {
              // 缺失键：只跳过该引用，读取点仍然存在
              //（字符串键可能被规范化为点访问形式）。
              const forms = [
                `pool.${read.key}`,
                `pool[${JSON.stringify(read.key)}]`,
              ];

              expect(forms.some((form) => normalized.includes(form))).toBe(
                true
              );
            }
          }
        }
      ),
      { numRuns: 40, seed: 0x7ab1e }
    );
  });

  const arrayElement = fc.oneof(
    fc.integer({ min: -9, max: 9 }),
    fc.constantFrom("alpha", "beta")
  );

  const arrayRead = fc.oneof(
    fc.integer({ min: 0, max: 5 }),
    fc.constant("idx")
  );

  it("folds only in-bounds array reads across random tables", () => {
    fc.assert(
      fc.property(
        fc.array(arrayElement, { maxLength: 4, minLength: 1 }),
        fc.array(arrayRead, { maxLength: 5, minLength: 1 }),
        (elements, reads) => {
          const table = `[${elements
            .map((value) => JSON.stringify(value))
            .join(", ")}]`;
          const observed = reads.map((read) => `table[${read}]`).join(", ");
          const code = `(function () {
            const table = ${table};
            return [${observed}].join("|");
          })()`;

          const output = deobfuscate(code);
          const normalized = normalize(output);
          const context = { idx: 1 };

          expect(executeWith(output, context)).toEqual(
            executeWith(code, context)
          );

          if (reads.includes("idx")) {
            // 动态键无法静态确定，必须原样保留。
            expect(normalized).toContain("table[idx]");
          }

          for (const read of new Set(reads)) {
            if (typeof read !== "number") {
              continue;
            }

            if (read < elements.length) {
              expect(normalized).not.toContain(`table[${read}]`);
            } else {
              expect(normalized).toContain(`table[${read}]`);
            }
          }
        }
      ),
      { numRuns: 40, seed: 0x7ab1f }
    );
  });
});
