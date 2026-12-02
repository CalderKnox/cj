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
});
