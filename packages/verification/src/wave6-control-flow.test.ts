import { parse } from "@babel/parser";
import type { NodePath } from "@babel/traverse";
import traverse from "@babel/traverse";
import * as t from "@babel/types";
import { resolveGuardedConstantArray } from "@cj/restore/transformer/control-flow/entry-vector.js";
import { deobfuscate } from "cj";
import { describe, expect, it } from "vitest";

import { execute, normalize } from "./fixture-execution.js";

interface WavePaths {
  loop: NodePath<t.WhileStatement> | null;
  arguments: NodePath<t.Node>[];
}

const SUM_HELPER = `
  function sum(array) {
    for (var total = 0, i = 0; i < array.length; i++) {
      total += array[i];
    }
    return total;
  }
`;

describe("wave 6: checksum array dispatcher case declarations", () => {
  it("refuses dropped unreachable cases that hoist var declarations", () => {
    const code = `(function () {
      ${SUM_HELPER}
      var log = [];
      function run(states) {
        while (sum(states) !== 9) {
          switch (sum(states)) {
            case 1:
              log.push(String(helper));
              states[0] = 9;
              break;
            case 2:
              var helper = "local";
              return helper;
          }
        }
      }
      run([1, 0]);
      return log.join(",");
    })()`;

    expect(execute(code)).toEqual({ ok: true, value: "undefined" });

    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("while");
  });

  it("refuses dropped concrete branch bodies that hoist var declarations", () => {
    const code = `(function () {
      ${SUM_HELPER}
      var log = [];
      function run(states) {
        while (sum(states) !== 9) {
          switch (sum(states)) {
            case 1:
              if (states[0] === 1) {
                log.push(String(helper));
                states[0] = 9;
                break;
              }
              var helper = "local";
              break;
          }
        }
      }
      run([1, 0]);
      return log.join(",");
    })()`;

    expect(execute(code)).toEqual({ ok: true, value: "undefined" });

    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("while");
  });
});

describe("wave 6: checksum sum helper binding safety", () => {
  it("refuses a sum helper that re-declares its array parameter", () => {
    for (const declaration of [
      "var array = 0;\n        var total = 0;\n        for (var i = 0; i < array.length; i++) { total += array[i]; }",
      "var total = 0;\n        for (var array = 0, i = 0; i < array.length; i++) { total += array[i]; }",
    ]) {
      const code = `(function () {
        function sum(array) {
          ${declaration}
          return total;
        }
        var log = [];
        function run(states) {
          while (sum(states) !== 9) {
            switch (sum(states)) {
              case 0: log.push("zero"); return;
              case 1: log.push("one"); states[0] = 9; break;
            }
          }
        }
        run([1, 0]);
        return log.join(",");
      })()`;

      expect(execute(code)).toEqual({ ok: true, value: "zero" });

      const output = deobfuscate(code);

      expect(execute(output)).toEqual(execute(code));
      expect(normalize(output)).toContain("while");
    }
  });

  it("refuses a script-global checksum function called through a global alias", () => {
    const code = `${SUM_HELPER}
      var log = [];
      function run(states) {
        while (sum(states) !== 9) {
          switch (sum(states)) {
            case 1: log.push("one"); states[0] = 9; break;
            case 2: log.push("two"); states[0] = 9; break;
          }
        }
      }
      run([1, 0]);
      globalThis.run([2, 0]);
      log.join(",");`;

    expect(execute(code)).toEqual({ ok: true, value: "one,two" });

    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("while");
  });
});

describe("wave 6: entry vector resolution fail-closed", () => {
  it("does not throw on bigint slice arguments", () => {
    const code = `(function () {
      ${SUM_HELPER}
      var TABLE = [1, 2, 3, 4];
      function slice(min, max) { return TABLE.slice(min, max); }
      function run(states) {
        while (sum(states) !== 6) {
          switch (sum(states)) {
            case 1: return "one";
            case 6: return "done";
          }
        }
      }
      try {
        return run([...slice(0n, 2), 3]);
      } catch (error) {
        return error.name;
      }
    })()`;

    expect(() => deobfuscate(code)).not.toThrow();
    expect(execute(code)).toEqual({ ok: true, value: "TypeError" });

    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("while");
  });

  it("fails closed when the guarded resolver receives a bigint slice", () => {
    const ast = parse(
      `(function () {
        var TABLE = [1, 2, 3, 4];
        function slice(min, max) { return TABLE.slice(min, max); }
        function run(states) {
          while (states.length) { break; }
        }
        run([...slice(0n, 2), 3]);
        run([...slice(0, 2), 3]);
      })();`,
      { sourceType: "script" }
    );
    const paths: WavePaths = { loop: null, arguments: [] };

    traverse(ast, {
      WhileStatement(path) {
        paths.loop = path;
      },
      CallExpression(path) {
        if (!t.isIdentifier(path.node.callee, { name: "run" })) {
          return;
        }

        const first = path.get("arguments")[0];

        if (first?.node) {
          paths.arguments.push(first);
        }
      },
    });

    if (!paths.loop || paths.arguments.length !== 2) {
      throw new Error("expected loop and entry arguments");
    }

    const [bigintArgument, numericArgument] = paths.arguments;

    if (!bigintArgument || !numericArgument) {
      throw new Error("expected entry arguments");
    }

    expect(
      resolveGuardedConstantArray(bigintArgument, {
        memberWrites: new Set<string>(),
        readPath: paths.loop,
      })
    ).toBeNull();
    expect(
      resolveGuardedConstantArray(numericArgument, {
        memberWrites: new Set<string>(),
        readPath: paths.loop,
      })
    ).toEqual([1, 2, 3]);
  });
});

describe("wave 6: directive prologue preservation", () => {
  it("refuses scalar reconstruction that would introduce a directive", () => {
    const code = `(function () {
      function run() {
        for (var state = 0;;) {
          switch (state) {
            case 0: "use strict"; state = 1; continue;
            case 1: return this === undefined ? "strict" : "sloppy";
          }
        }
      }
      return run();
    })()`;

    expect(execute(code)).toEqual({ ok: true, value: "sloppy" });

    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("switch");
  });

  it("refuses array reconstruction that would introduce a directive", () => {
    const code = `(function () {
      ${SUM_HELPER}
      function run(states) {
        while (sum(states) !== 99) {
          switch (sum(states)) {
            case 1: "use strict"; states[0] = 9; break;
            case 9: return this === undefined ? "strict" : "sloppy";
            case 99: return "done";
          }
        }
      }
      return run([1, 0]);
    })()`;

    expect(execute(code)).toEqual({ ok: true, value: "sloppy" });

    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("while");
  });
});

describe("wave 6: guards still accept safe shapes", () => {
  it("still unrolls a checksum dispatcher without case declarations", () => {
    const code = `(function () {
      ${SUM_HELPER}
      var log = [];
      function run(states) {
        while (sum(states) !== 9) {
          switch (sum(states)) {
            case 1: log.push("one"); states[0] = 9; break;
          }
        }
      }
      run([1, 0]);
      return log.join(",");
    })()`;

    const output = deobfuscate(code);

    expect(execute(output)).toEqual({ ok: true, value: "one" });
    expect(normalize(output)).not.toContain("while");
  });

  it("allows a directive-shaped string outside the directive prologue", () => {
    const code = `(function () {
      function run() {
        var prefix = 1;
        for (var state = 0;;) {
          switch (state) {
            case 0: "use strict"; state = 1; continue;
            case 1: return this === undefined ? "strict" : "sloppy";
          }
        }
      }
      return run();
    })()`;

    expect(execute(code)).toEqual({ ok: true, value: "sloppy" });

    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).not.toContain("switch");
  });
});
