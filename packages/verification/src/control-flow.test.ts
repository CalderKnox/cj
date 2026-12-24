import { deobfuscate } from "cj";
import { describe, expect, it } from "vitest";

import { normalize, execute } from "./fixture-execution.js";

function transform(code: string) {
  return normalize(deobfuscate(code));
}

describe("switch dispatcher restoration", () => {
  it("linearizes a numeric state chain", () => {
    expect(
      transform(`
        function run() {
          var state = 0;
          while (true) {
            switch (state) {
              case 0: log.push("a"); state = 1; continue;
              case 1: log.push("b"); state = 2; continue;
              case 2: return log.join(",");
            }
          }
        }
      `)
    ).toBe(
      'function run() { var state = 0; log.push("a"); log.push("b"); return log.join(","); }'
    );
  });

  it("treats break transitions as continues when the switch is the whole body", () => {
    expect(
      transform(`
        function run() {
          var state = 0;
          while (1) {
            switch (state) {
              case 0: log.push("a"); state = 1; break;
              case 1: return "done";
            }
          }
        }
      `)
    ).toBe('function run() { var state = 0; log.push("a"); return "done"; }');
  });

  it("handles for-loop init state and removes the loop", () => {
    expect(
      transform(`
        function run() {
          for (var state = 0;;) {
            switch (state) {
              case 0: log.push("a"); state = 1; continue;
              case 1: return "done";
            }
          }
        }
      `)
    ).toBe('function run() { log.push("a"); return "done"; }');
  });

  it("supports string states and defaults", () => {
    expect(
      transform(`
        function run() {
          var state = "start";
          while (true) {
            switch (state) {
              case "start": log.push("a"); state = "end"; continue;
              case "end": return "done";
            }
          }
        }
      `)
    ).toBe(
      'function run() { var state = "start"; log.push("a"); return "done"; }'
    );

    expect(
      transform(`
        function run() {
          var state = 99;
          while (true) {
            switch (state) {
              case 0: return "zero";
              default: return "other";
            }
          }
        }
      `)
    ).toBe('function run() { var state = 99; return "other"; }');
  });

  it("keeps cycles and fallthrough untouched", () => {
    for (const code of [
      `function run() {
        var state = 0;
        while (true) {
          switch (state) {
            case 0: state = 1; continue;
            case 1: state = 0; continue;
          }
        }
      }`,
      `function run() {
        var state = 0;
        while (true) {
          switch (state) {
            case 0: log.push("a");
            case 1: return "b";
          }
        }
      }`,
    ]) {
      const output = deobfuscate(code);

      expect(output).toContain("while (true)");
      expect(output).toContain("switch (state)");
    }
  });

  it("reconstructs a single-exit natural loop into a while statement", () => {
    expect(
      transform(`
        function run() {
          var i = 0, s = 0;
          var state = 0;
          while (true) {
            switch (state) {
              case 0: if (i < 5) { state = 1; continue; } else { state = 2; continue; }
              case 1: s = s + i; i = i + 1; state = 0; continue;
              case 2: return s;
            }
          }
        }
      `)
    ).toBe(
      "function run() { var i = 0; var s = 0; var state = 0; while (i < 5) { s = s + i; i = i + 1; } return s; }"
    );
  });

  it("keeps a cycle with a leading header statement untouched", () => {
    // 头节点在条件之前还有语句：`while (test)` 会先求值 test 再执行头语句，
    // 顺序与原状态机不同，必须拒绝还原。
    const output = deobfuscate(`
      function run() {
        var i = 0;
        var state = 0;
        while (true) {
          switch (state) {
            case 0: i = i + 1; if (i < 5) { state = 1; continue; } else { state = 2; continue; }
            case 1: state = 0; continue;
            case 2: return i;
          }
        }
      }
    `);

    expect(output).toContain("while (true)");
    expect(output).toContain("switch (state)");
  });

  it("keeps a cycle whose body branches untouched", () => {
    const output = deobfuscate(`
      function run() {
        var i = 0;
        var state = 0;
        while (true) {
          switch (state) {
            case 0: if (i < 5) { state = 1; continue; } else { state = 3; continue; }
            case 1: if (i > 2) { state = 0; continue; } else { state = 2; continue; }
            case 2: i = i + 1; state = 1; continue;
            case 3: return i;
          }
        }
      }
    `);

    expect(output).toContain("while (true)");
    expect(output).toContain("switch (state)");
  });

  it("reconstructs conditional diamonds with a shared join", () => {
    expect(
      transform(`
        function run(x) {
          var state = 0;
          while (true) {
            switch (state) {
              case 0: if (x) state = 1; else state = 2; continue;
              case 1: log.push("a"); state = 3; continue;
              case 2: log.push("b"); state = 3; continue;
              case 3: return "done";
            }
          }
        }
      `)
    ).toBe(
      'function run(x) { var state = 0; if (x) { log.push("a"); } else { log.push("b"); } return "done"; }'
    );
  });

  it("reconstructs nested diamonds and branch-local jumps", () => {
    expect(
      transform(`
        function run(a, b) {
          var state = 0;
          while (true) {
            switch (state) {
              case 0: if (a) state = 1; else state = 2; continue;
              case 1: if (b) state = 3; else state = 4; continue;
              case 2: return "e";
              case 3: return "c";
              case 4: return "d";
            }
          }
        }
      `)
    ).toBe(
      'function run(a, b) { var state = 0; if (a) { if (b) { return "c"; } else { return "d"; } } else { return "e"; } }'
    );

    expect(
      transform(`
        function run(x) {
          var state = 0;
          while (true) {
            switch (state) {
              case 0: if (x) { state = 1; break; } else { state = 2; break; }
              case 1: return "a";
              case 2: return "b";
            }
          }
        }
      `)
    ).toBe(
      'function run(x) { var state = 0; if (x) { return "a"; } else { return "b"; } }'
    );
  });

  it("reconstructs a branch that exits while the other continues", () => {
    expect(
      transform(`
        function run(x) {
          var state = 0;
          while (true) {
            switch (state) {
              case 0: if (x) state = 1; else state = 2; continue;
              case 1: return "early";
              case 2: log.push("late"); state = 3; continue;
              case 3: return "done";
            }
          }
        }
      `)
    ).toBe(
      'function run(x) { var state = 0; if (x) { return "early"; } else { log.push("late"); return "done"; } }'
    );
  });

  it("resolves conditional targets through default", () => {
    expect(
      transform(`
        function run(x) {
          var state = 0;
          while (true) {
            switch (state) {
              case 0: if (x) state = 1; else state = 9; continue;
              case 1: return "a";
              default: return "other";
            }
          }
        }
      `)
    ).toBe(
      'function run(x) { var state = 0; if (x) { return "a"; } else { return "other"; } }'
    );
  });

  it("preserves runtime behavior across conditional paths", () => {
    const code = `(function () {
      var results = [];
      function run(x, y) {
        var log = [];
        var state = 0;
        while (true) {
          switch (state) {
            case 0: log.push("start"); if (x) state = 1; else state = 2; continue;
            case 1: log.push("x"); if (y) state = 3; else state = 4; continue;
            case 2: log.push("not-x"); state = 4; continue;
            case 3: log.push("xy"); state = 4; continue;
            case 4: return log.join("|");
          }
        }
      }
      results.push(run(true, true), run(true, false), run(false, false));
      return results.join(",");
    })()`;

    const output = deobfuscate(code);

    expect(normalize(output)).toContain('if (x) { log.push("x"); if (y)');
    expect(execute(output)).toEqual(execute(code));
  });

  it("keeps a single evaluation when both branches target the same state", () => {
    expect(
      transform(`
        function run(x) {
          var state = 0;
          while (true) {
            switch (state) {
              case 0: if (consume(x)) state = 1; else state = 1; continue;
              case 1: return "a";
            }
          }
        }
      `)
    ).toBe('function run(x) { var state = 0; void consume(x); return "a"; }');
  });

  it("keeps ambiguous conditional transitions untouched", () => {
    for (const code of [
      // 目标不存在且没有 default
      `function run(x) {
        var state = 0;
        while (true) {
          switch (state) {
            case 0: if (x) state = 1; else state = 9; continue;
            case 1: return "a";
          }
        }
      }`,
      // 分支内有作用域相关声明
      `function run(x) {
        var state = 0;
        while (true) {
          switch (state) {
            case 0: if (x) { let y = 1; state = 1; } else { state = 2; } continue;
            case 1: return "a";
            case 2: return "b";
          }
        }
      }`,
      // 条件读取了 dispatcher 状态变量
      `function run() {
        var state = 0;
        while (true) {
          switch (state) {
            case 0: if (state) state = 1; else state = 2; continue;
            case 1: return "a";
            case 2: return "b";
          }
        }
      }`,
    ]) {
      const output = deobfuscate(code);

      expect(output).toContain("while (true)");
      expect(output).toContain("switch (state)");
    }
  });

  it("keeps scope-sensitive or externally used state untouched", () => {
    for (const code of [
      `function run() {
        var state = 0;
        while (true) {
          switch (state) {
            case 0: let x = 1; log.push(x); state = 1; continue;
            case 1: return "done";
          }
        }
      }`,
      `function run() {
        var state = 0;
        while (true) {
          switch (state) {
            case 0: log.push(state); state = 1; continue;
            case 1: return "done";
          }
        }
      }`,
      `function run() {
        var state = 0;
        while (true) {
          log.push("x");
          switch (state) {
            case 0: state = 1; continue;
            case 1: return "done";
          }
        }
      }`,
      `function run() {
        var state = 0;
        while (true) {
          switch (state) {
            case 0: for (var i = 0; i < 1; i++) { break; } state = 1; continue;
            case 1: return "done";
          }
        }
      }`,
    ]) {
      const output = deobfuscate(code);

      expect(output).toContain("switch (state)");
    }
  });

  it("keeps dropped cases with var declarations", () => {
    const code = `
      function run() {
        var state = 0;
        while (true) {
          switch (state) {
            case 0: return "a";
            case 5: var unused = 1; return "b";
          }
        }
      }
    `;

    expect(deobfuscate(code)).toContain("switch (state)");
  });

  it("skips programs with direct eval", () => {
    const code = `
      eval("1");
      function run() {
        var state = 0;
        while (true) {
          switch (state) {
            case 0: return "a";
          }
        }
      }
    `;

    expect(deobfuscate(code)).toContain("switch (state)");
  });

  it("preserves runtime behavior", () => {
    const code = `(function () {
      var log = [];
      function run() {
        var state = 0;
        while (true) {
          switch (state) {
            case 0: log.push("a"); state = 1; continue;
            case 1: log.push("b"); state = 3; continue;
            case 3: log.push("c"); state = 7; continue;
            case 7: return log.join(",") + "|done";
          }
        }
      }
      return run();
    })()`;

    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain(
      'log.push("a"); log.push("b"); log.push("c"); return'
    );
  });

  it("refuses const state bindings whose dropped assignments throw", () => {
    for (const runSource of [
      `function run() {
        const state = 0;
        while (true) {
          switch (state) {
            case 0: log.push("a"); state = 1; continue;
            case 1: return "done";
          }
        }
      }`,
      `function run() {
        for (const state = 0;;) {
          switch (state) {
            case 0: log.push("a"); state = 1; continue;
            case 1: return "done";
          }
        }
      }`,
    ]) {
      const code = `(function () {
        var log = [];
        ${runSource}
        try {
          run();
          return "ok";
        } catch (error) {
          return error.name;
        }
      })()`;

      expect(execute(code)).toEqual({ ok: true, value: "TypeError" });

      const output = deobfuscate(code);

      expect(execute(output)).toEqual(execute(code));
      expect(normalize(output)).toContain("switch (state)");
    }
  });

  it("refuses script-global var state bindings observable through globalThis", () => {
    for (const code of [
      `var state = 0;
      try {
        while (true) {
          switch (state) {
            case 0: state = 1; continue;
            case 1: throw new Error("stop");
          }
        }
      } catch (error) {}
      [globalThis.state, "state" in globalThis].join(":");`,
      `try {
        for (var state = 0;;) {
          switch (state) {
            case 0: state = 1; continue;
            case 1: throw new Error("stop");
          }
        }
      } catch (error) {}
      "state" in globalThis;`,
    ]) {
      const output = deobfuscate(code);

      expect(execute(output)).toEqual(execute(code));
      expect(normalize(output)).toContain("switch (state)");
    }
  });

  it("skips dispatchers alongside dynamic code or with", () => {
    for (const prelude of [
      'Function("return 1")();',
      '(0, eval)("1");',
      "with ({}) {}",
    ]) {
      const code = `${prelude}
        function run() {
          var state = 0;
          while (true) {
            switch (state) {
              case 0: state = 1; continue;
              case 1: return "done";
            }
          }
        }`;

      expect(normalize(deobfuscate(code))).toContain("switch (state)");
    }
  });

  it("skips dispatchers when dynamic code can mutate top-level lexical state", () => {
    const code = `let state = 0;
      var log = [];
      (0, eval)("state = 1");
      function run() {
        while (true) {
          switch (state) {
            case 0: log.push("zero"); state = 1; continue;
            case 1: return "done";
          }
        }
      }
      run();
      log.join(",");`;
    const output = deobfuscate(code);

    expect(execute(code)).toEqual({ ok: true, value: "" });
    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("switch (state)");
  });
});

const SUM_HELPER = `
  function sum(array) {
    for (var total = 0, i = 0; i < array.length; i++) {
      total += array[i];
    }
    return total;
  }
`;

describe("checksum array dispatcher restoration", () => {
  it("unrolls a linear state-array chain", () => {
    const code = `(function () {
      ${SUM_HELPER}
      var log = [];
      function run(states) {
        while (sum(states) !== 20) {
          switch (sum(states)) {
            case 6: log.push("a"); states[0] += 1; break;
            case 7: states[1] += 1; break;
            case 8: log.push("b"); states[2] += 1; break;
            case 9: return "done";
          }
        }
      }
      run([1, 2, 3]);
      return log.join(",");
    })()`;

    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).not.toContain("while");
    expect(normalize(output)).not.toContain("switch");
    expect(normalize(output)).toContain(
      'log.push("a"); log.push("b"); return "done";'
    );
  });

  it("keeps a symbolic branch and unrolls both sides", () => {
    const code = `(function () {
      ${SUM_HELPER}
      var log = [];
      function run(states, flag) {
        while (sum(states) !== 30) {
          switch (sum(states)) {
            case 10:
              if (flag) { log.push("t"); states[0] += 5; break; }
              log.push("f"); states[0] += 10; break;
            case 15: return "t";
            case 20: return "f";
          }
        }
      }
      return [run([10], true), run([10], false), log.join(",")].join("|");
    })()`;

    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("if (flag)");
  });

  it("resolves the entry vector through a read-only slice table", () => {
    const code = `(function () {
      ${SUM_HELPER}
      var TABLE = [1, 2, 3, 4];
      function slice(min, max) { return TABLE.slice(min, max); }
      function run(states) {
        while (sum(states) !== 99) {
          switch (sum(states)) {
            case 6: states[0] += 1; break;
            case 7: return "ok";
          }
        }
      }
      return run([...slice(0, 2), 3]);
    })()`;

    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).not.toContain("while");
  });

  it("keeps a cycle untouched", () => {
    const code = `(function () {
      ${SUM_HELPER}
      function run(states) {
        while (sum(states) !== 99) {
          switch (sum(states)) {
            case 6: states[0] += 0; break;
          }
        }
      }
      return typeof run;
    })()`;
    const output = deobfuscate(code);

    expect(normalize(output)).toContain("while");
  });

  it("keeps escaped or externally written state untouched", () => {
    for (const body of [
      "case 6: consume(states); break;",
      "case 6: states[0] = states[0] + 1; break;",
    ]) {
      const code = `(function () {
        ${SUM_HELPER}
        function consume() {}
        function run(states) {
          while (sum(states) !== 99) {
            switch (sum(states)) {
              ${body}
            }
          }
        }
        run([1, 2, 3]);
        return typeof run;
      })()`;
      const output = deobfuscate(code);

      expect(normalize(output)).toContain("while");
    }
  });

  it("keeps non-constant entries, declarations and prototype taint untouched", () => {
    const variants = [
      // 非常量入口
      `(function () { ${SUM_HELPER} function run(states) { while (sum(states) !== 99) { switch (sum(states)) { case 6: return 1; } } } run([1, 2, x]); })()`,
      // case 内声明
      `(function () { ${SUM_HELPER} function run(states) { while (sum(states) !== 99) { switch (sum(states)) { case 6: var z = 1; states[0] += 1; break; case 7: return z; } } } run([1, 2, 3]); })()`,
      // 原型污染：slice 语义不可信
      `Array.prototype.slice = function () { return []; }; (function () { ${SUM_HELPER} var T = [1, 2, 3]; function run(states) { while (sum(states) !== 99) { switch (sum(states)) { case 6: states[0] += 1; break; case 7: return "x"; } } } run([...T.slice(0, 2), 3]); })()`,
    ];

    for (const code of variants) {
      expect(normalize(deobfuscate(code))).toContain("while");
    }
  });

  it("unrolls nested symbolic branches without duplicating the continuation", () => {
    const code = `(function () {
      ${SUM_HELPER}
      var log = [];
      function run(states, a, b) {
        while (sum(states) !== 9) {
          switch (sum(states)) {
            case 1:
              if (a) { states[0] = 2; } else { states[0] = 2; }
              if (b) { log.push("inner"); }
              break;
            case 2:
              log.push("tail");
              states[0] = 9;
              break;
          }
        }
      }
      run([1, 0], true, true);
      return log.join(",");
    })()`;

    const output = deobfuscate(code);

    expect(execute(code)).toEqual({ ok: true, value: "inner,tail" });
    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).not.toContain("while");
  });

  it("keeps a dispatcher whose symbolic test writes the state vector untouched", () => {
    const code = `(function () {
      ${SUM_HELPER}
      function run(states) {
        while (sum(states) !== 9) {
          switch (sum(states)) {
            case 1:
              if (states[0] = 2) { states[0] = 3; }
              break;
            case 2: return "two";
            case 3: return "three";
          }
        }
      }
      return run([1, 0]);
    })()`;

    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("while");
    expect(normalize(output)).toContain("switch");
  });

  it("keeps a dispatcher with a non-evaluable case label untouched", () => {
    const code = `(function () {
      ${SUM_HELPER}
      var seen = 0;
      function pick() { seen += 1; return 1; }
      function run(states) {
        while (sum(states) !== 9) {
          switch (sum(states)) {
            case pick(): states[0] = 2; break;
            case 1: return "one";
            case 2: return "two";
          }
        }
      }
      run([1, 0]);
      return seen;
    })()`;

    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("while");
    expect(normalize(output)).toContain("case pick()");
  });

  it("keeps checksum dispatchers alongside dynamic code", () => {
    const code = `${SUM_HELPER}
      const states = [1, 0];
      (0, eval)("states[0] = 2");
      function run() {
        while (sum(states) !== 9) {
          switch (sum(states)) {
            case 1: return "one";
            case 2: return "two";
          }
        }
      }
      run();`;
    const output = deobfuscate(code);

    expect(execute(code)).toEqual({ ok: true, value: "two" });
    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("while");
  });

  it("keeps checksum dispatchers bound to a script-global var state array", () => {
    const code = `${SUM_HELPER}
      var log = [];
      var states = [1, 0];
      function run() {
        while (sum(states) !== 9) {
          switch (sum(states)) {
            case 1: log.push("one"); states[0] = 2; break;
            case 2: log.push("two"); states[0] = 9; break;
          }
        }
      }
      run();
      globalThis.states.join(",") + "|" + log.join(",");`;
    const output = deobfuscate(code);

    expect(execute(code)).toEqual({ ok: true, value: "9,0|one,two" });
    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("while");
  });

  it("keeps checksum dispatchers when the sum helper is reassigned through the global object", () => {
    const code = `${SUM_HELPER}
      var log = [];
      function run(states) {
        while (sum(states) !== 9) {
          switch (sum(states)) {
            case 1: log.push("one"); states[0] = 2; break;
            case 2: log.push("two"); states[0] = 9; break;
          }
        }
      }
      globalThis.sum = function () { return 9; };
      run([1, 0]);
      log.join(",");`;
    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("while");
  });

  it("unrolls checksum dispatchers with an unwritten script-global function helper", () => {
    const code = `${SUM_HELPER}
      var log = [];
      function run(states) {
        while (sum(states) !== 9) {
          switch (sum(states)) {
            case 1: log.push("one"); states[0] = 2; break;
            case 2: log.push("two"); states[0] = 9; break;
          }
        }
      }
      run([1, 0]);
      log.join(",");`;
    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
  });

  it("keeps checksum dispatchers whose helper or entry array initializes after use", () => {
    const lateHelper = `(function () {
      var log = [];
      function run(states) {
        while (sum(states) !== 9) {
          switch (sum(states)) {
            case 1: log.push("one"); states[0] = 2; break;
            case 2: log.push("two"); states[0] = 9; break;
          }
        }
      }
      try {
        run([1, 0]);
        return "ok";
      } catch (error) {
        return error.name;
      }
      var sum = function (array) {
        for (var total = 0, i = 0; i < array.length; i++) total += array[i];
        return total;
      };
    })()`;
    const lateStates = `(function () {
      function sum(array) {
        for (var total = 0, i = 0; i < array.length; i++) total += array[i];
        return total;
      }
      var log = [];
      function run() {
        while (sum(states) !== 9) {
          switch (sum(states)) {
            case 1: log.push("one"); states[0] = 2; break;
            case 2: log.push("two"); states[0] = 9; break;
          }
        }
      }
      try {
        run();
        return "ok";
      } catch (error) {
        return error.name;
      }
      var states = [1, 0];
    })()`;

    for (const code of [lateHelper, lateStates]) {
      const output = deobfuscate(code);

      expect(execute(output)).toEqual(execute(code));
      expect(normalize(output)).toContain("while");
    }
  });

  it("keeps checksum dispatchers when a slice table is mutated through the global object", () => {
    const code = `${SUM_HELPER}
      var log = [];
      var TABLE = [1, 2, 3, 4];
      function slice(min, max) { return TABLE.slice(min, max); }
      function run(states) {
        while (sum(states) !== 99) {
          switch (sum(states)) {
            case 6: log.push("static"); states[0] += 93; break;
            case 11: log.push("mutated"); states[0] += 88; break;
          }
        }
      }
      globalThis.TABLE.fill(4);
      run([...slice(0, 2), 3]);
      log.join(",");`;
    const output = deobfuscate(code);

    expect(execute(code)).toEqual({ ok: true, value: "mutated" });
    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("while");
  });

  it("keeps checksum dispatchers when a slice helper is reassigned through the global object", () => {
    const code = `${SUM_HELPER}
      var log = [];
      var TABLE = [1, 2, 3, 4];
      function slice(min, max) { return TABLE.slice(min, max); }
      function run(states) {
        while (sum(states) !== 99) {
          switch (sum(states)) {
            case 6: log.push("static"); states[0] += 93; break;
            case 11: log.push("mutated"); states[0] += 88; break;
          }
        }
      }
      globalThis.slice = function () { return [4, 4]; };
      run([...slice(0, 2), 3]);
      log.join(",");`;
    const output = deobfuscate(code);

    expect(execute(code)).toEqual({ ok: true, value: "mutated" });
    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("while");
  });

  it("keeps checksum dispatchers whose slice table initializes after the call", () => {
    const code = `(function () {
      ${SUM_HELPER}
      var log = [];
      function slice(min, max) { return TABLE.slice(min, max); }
      function run(states) {
        while (sum(states) !== 99) {
          switch (sum(states)) {
            case 6: log.push("a"); states[0] += 1; break;
            case 7: log.push("b"); return "done";
          }
        }
      }
      try {
        run([...slice(0, 2), 3]);
      } catch (error) {
        log.push(error.name);
      }
      const TABLE = [1, 2, 3, 4];
      return log.join(",");
    })()`;
    const output = deobfuscate(code);

    expect(execute(code)).toEqual({ ok: true, value: "ReferenceError" });
    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("while");
  });

  it("keeps checksum dispatchers whose slice helper initializes after the call", () => {
    const code = `(function () {
      ${SUM_HELPER}
      var log = [];
      var TABLE = [1, 2, 3, 4];
      function run(states) {
        while (sum(states) !== 99) {
          switch (sum(states)) {
            case 6: log.push("a"); states[0] += 1; break;
            case 7: log.push("b"); return "done";
          }
        }
      }
      try {
        run([...slice(0, 2), 3]);
      } catch (error) {
        log.push(error.name);
      }
      var slice = function (min, max) { return TABLE.slice(min, max); };
      return log.join(",");
    })()`;
    const output = deobfuscate(code);

    expect(execute(code)).toEqual({ ok: true, value: "TypeError" });
    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("while");
  });

  it("keeps checksum dispatchers with a generator slice helper", () => {
    const code = `(function () {
      ${SUM_HELPER}
      var log = [];
      var TABLE = [1, 2, 3, 4];
      function* slice() { return TABLE.slice(0, 2); }
      function run(states) {
        while (sum(states) !== 99) {
          switch (sum(states)) {
            case 3: log.push("empty"); states[0] += 96; break;
            case 6: log.push("slice"); states[0] += 93; break;
          }
        }
      }
      run([...slice(), 3]);
      return log.join(",");
    })()`;
    const output = deobfuscate(code);

    expect(execute(code)).toEqual({ ok: true, value: "empty" });
    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("while");
  });

  it("keeps non-parameter state arrays that can be shared across calls", () => {
    const code = `(function () {
      ${SUM_HELPER}
      var log = [];
      var states = [1, 0];
      function run() {
        while (sum(states) !== 9) {
          switch (sum(states)) {
            case 1: log.push("one"); states[0] = 9; break;
          }
        }
      }
      run();
      run();
      return log.join(",");
    })()`;
    const output = deobfuscate(code);

    expect(execute(code)).toEqual({ ok: true, value: "one" });
    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("while");
  });

  it("keeps checksum dispatchers whose state parameter name is duplicated", () => {
    const code = `(function () {
      ${SUM_HELPER}
      var log = [];
      function run(states, states) {
        while (sum(states) !== 9) {
          switch (sum(states)) {
            case 1: log.push("first"); states[0] = 9; break;
            case 3: log.push("second"); states[0] = 9; break;
          }
        }
      }
      run([1, 0], [3, 0]);
      return log.join(",");
    })()`;
    const output = deobfuscate(code);

    expect(execute(code)).toEqual({ ok: true, value: "second" });
    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("while");
  });
});
