/**
 * 内置 V&V 语料。
 *
 * 每个 case 都是自包含、确定性、可序列化的程序，用于：
 * - 差分验证（node:vm 中原程序 vs 去混淆程序）；
 * - 幂等 / 确定性 / 可解析性 / directive 完整性检查；
 * - expected 模型仿真验证（validate/simulation）；
 * - 变换效果与残留特征评估。
 *
 * `capabilities.differential === false` 表示该 case 明确不可在隔离 vm 中
 * 执行（例如 ES module），这是声明式跳过而不是验证失败。
 */
export const BUILTIN_CASES = [
  {
    id: "expression/arithmetic",
    code: "(function () { return 0x10 * 2 + (1 << 4) - 0b11; })();",
    options: {},
    expected: { value: "45" },
  },
  {
    id: "expression/literals",
    code: '(function () { return "\\x41B" + (1_000).toString() + (0b1010).toString(); })();',
    options: {},
    expected: { value: '"AB100010"' },
  },
  {
    id: "expression/logical",
    code: '(function () { return (!0 ? "t" : "f") + (!1 ? "t" : "f") + (null ?? "n"); })();',
    options: {},
    expected: { value: '"tfn"' },
  },
  {
    id: "expression/sequence",
    code: "(function () { var a = (1, 2, 3); return a; })();",
    options: {},
    expected: { value: "3" },
  },
  {
    id: "decoder/atob",
    code: '(function () { return atob("aGVsbG8="); })();',
    options: {},
    expected: { value: '"hello"' },
  },
  {
    id: "decoder/from-char-code",
    code: "(function () { return String.fromCharCode(65, 66, 67); })();",
    options: {},
    expected: { value: '"ABC"' },
  },
  {
    id: "member/object",
    code: '(function () { return ({ a: 1, b: "x" })["b"]; })();',
    options: {},
    expected: { value: '"x"' },
  },
  {
    id: "member/array",
    code: "(function () { var t = [1, 2, 3]; return t[1] + t.length; })();",
    options: {},
    expected: { value: "5" },
  },
  {
    id: "sugar/regexp",
    code: '(function () { return new RegExp("a+b", "g").source; })();',
    options: {},
    expected: { value: '"a+b"' },
  },
  {
    id: "sugar/static-template",
    code: "(function () { return `hello`; })();",
    options: {},
    expected: { value: '"hello"' },
  },
  {
    id: "sugar/dynamic-template",
    code: '(function () { var x = "llo"; return `he${x}`; })();',
    options: {},
    expected: { value: '"hello"' },
  },
  {
    id: "table/array",
    code: '(function () { var table = ["alpha", "beta"]; return table[0] + table[1]; })();',
    options: {},
    expected: { value: '"alphabeta"' },
  },
  {
    id: "table/object",
    code: '(function () { var pool = { a: 1, b: "x" }; return pool.a + pool["b"]; })();',
    options: {},
    expected: { value: '"1x"' },
  },
  {
    id: "table/object-method-sibling",
    code: "(function () { var pool = { f() { return 1; }, a: 2 }; return typeof pool.f + pool.a; })();",
    options: {},
    expected: { value: '"function2"' },
  },
  {
    id: "table/object-spread-override",
    code: "(function () { var extra = { a: 9 }; var pool = { a: 1, ...extra }; return pool.a; })();",
    options: {},
    expected: { value: "9" },
  },
  {
    id: "table/array-nonconstant-sibling",
    code: '(function () { var calls = 0; function bump() { calls += 1; return 0; } var t = [bump(), "b"]; return t[1] + calls; })();',
    options: {},
    expected: { value: '"b1"' },
  },
  {
    id: "table/escape-guard",
    code: '(function () { var t = ["a"]; t.push("b"); return t[0] + t.length; })();',
    options: {},
    expected: { value: '"a2"' },
  },
  {
    id: "inline/arithmetic",
    code: "(function () { function add(a, b) { return a + b; } return add(1, 2); })();",
    options: {},
    expected: { value: "3" },
  },
  {
    id: "inline/offset-table",
    code: '(function () { function d(i) { return table[i - 0x10]; } var table = ["a", "b", "c"]; return d(0x12); })();',
    options: {},
    expected: { value: '"c"' },
  },
  {
    id: "inline/capture-guard",
    code: "(function () { var x = 1; function g() { return x; } x = 2; return g(); })();",
    options: {},
    expected: { value: "2" },
  },
  {
    id: "control-flow/linear-dispatcher",
    code: `(function () {
      var log = [];
      var state = 0;
      while (true) {
        switch (state) {
          case 0: log.push("a"); state = 1; continue;
          case 1: log.push("b"); state = 2; continue;
          case 2: return log.join(",");
        }
      }
    })();`,
    options: {},
    expected: { value: '"a,b"' },
  },
  {
    id: "control-flow/checksum-array-dispatcher",
    code: `(function () {
      function sum(array) {
        for (var total = 0, i = 0; i < array.length; i++) {
          total += array[i];
        }
        return total;
      }
      var log = [];
      function main(states) {
        while (sum(states) !== 20) {
          switch (sum(states)) {
            case 6: log.push("a"); states[0] += 1; break;
            case 7: states[1] += 1; break;
            case 8: log.push("b"); states[2] += 1; break;
            case 9: return "done";
          }
        }
      }
      return main([1, 2, 3]) + "|" + log.join(",");
    })();`,
    options: {},
    expected: { value: '"done|a,b"' },
  },
  {
    id: "control-flow/checksum-array-symbolic",
    code: `(function () {
      function sum(array) {
        for (var total = 0, i = 0; i < array.length; i++) {
          total += array[i];
        }
        return total;
      }
      var log = [];
      function main(states, flag) {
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
      return main([10], true) + "|" + log.join(",");
    })();`,
    options: {},
    expected: { value: '"t|t"' },
  },
  {
    id: "declaration/merge",
    code: "(function () { var a; a = 1; var b; b = 2; return a + b; })();",
    options: {},
    expected: { value: "3" },
  },
  {
    id: "declaration/conditional",
    code: "(function () { var a; if (true) { a = 7; } return a; })();",
    options: {},
    expected: { value: "7" },
  },
  {
    id: "declaration/evaluation-order",
    code: "(function () { var a = 1; var b = a; a = 2; return b; })();",
    options: {},
    expected: { value: "1" },
  },
  {
    id: "directive/parenthesized",
    code: '(function () { ("use strict"); return typeof this; })();',
    options: {},
    expected: { value: '"object"' },
  },
  {
    id: "directive/real",
    code: 'function f() { "use strict"; return typeof this; } f();',
    options: {},
    expected: { value: '"undefined"' },
  },
  {
    id: "safety/prototype-lookup",
    code: "(function () { return typeof ({}).toString; })();",
    options: {},
    expected: { value: '"function"' },
  },
  {
    id: "safety/duplicate-function-binding",
    code: "(function () { function f() { return 1; } var x = f(); function f() { return 2; } return x; })();",
    options: {},
    expected: { value: "2" },
  },
  {
    id: "sandbox/xor-decoder",
    code: `(function () {
      function dec(s, k) {
        var r = "";
        for (var i = 0; i < s.length; i++) {
          r += String.fromCharCode(s.charCodeAt(i) ^ k);
        }
        return r;
      }
      return dec("\\x10\\x1d\\x14\\x14\\x17", 0x78);
    })();`,
    options: { sandbox: true, sandboxOptions: { timeoutMs: 500 } },
    expected: { value: '"hello"' },
  },
  {
    id: "sandbox/closed-expression",
    code: '(function () { return "olleh".split("").reverse().join(""); })();',
    options: { sandbox: true, sandboxOptions: { timeoutMs: 500 } },
    expected: { value: '"hello"' },
  },
  {
    id: "sandbox/prelude-replay",
    code: `function table() {
      var store = ["a", "b"];
      table = function () { return store; };
      return table();
    }
    function dec(i) {
      dec = function (j) { return table()[j]; };
      return dec(i);
    }
    (function () { var t = table(); t.push(t.shift()); })();
    dec(1);`,
    options: { sandbox: true, sandboxOptions: { timeoutMs: 1000 } },
    expected: { value: '"a"' },
  },
  {
    id: "sandbox/prelude-callback-anchor",
    code: `function table() {
      var store = ["a", "b"];
      table = function () { return store; };
      return table();
    }
    function dec(i) {
      dec = function (j) { return table()[j]; };
      return dec(i);
    }
    (function () { var t = table(); t.push(t.shift()); })();
    function helper(f, v) { return f(v); }
    const fn = () => dec(1);
    helper(fn, 0);`,
    options: { sandbox: true, sandboxOptions: { timeoutMs: 1000 } },
    expected: { value: '"a"' },
  },
  {
    id: "sandbox/prelude-held-object-anchor",
    code: `function table() {
      var store = ["a", "b"];
      table = function () { return store; };
      return table();
    }
    function dec(i) {
      dec = function (j) { return table()[j]; };
      return dec(i);
    }
    (function () { var t = table(); t.push(t.shift()); })();
    const helpers = { run: function (f, v) { return f(v); } };
    const fn = () => dec(1);
    helpers.run(fn, 0);`,
    options: { sandbox: true, sandboxOptions: { timeoutMs: 1000 } },
    expected: { value: '"a"' },
  },
  {
    id: "decode-strings/disabled-guard",
    code: '(function () { return "aGVsbG8="; })();',
    options: {},
    expected: { value: '"aGVsbG8="' },
  },
  {
    id: "decode-strings/base64-heuristic",
    code: '(function () { return "aGVsbG8="; })();',
    options: { decodeStrings: true },
    capabilities: {
      differential: false,
      differentialReason:
        "heuristic-decode-intentionally-rewrites-base64-looking-literals",
      expectedDivergence: true,
    },
    // 这是“验证做得对不对”之外的“确认做对了”：显式记录预期的新语义。
    expected: { value: '"hello"' },
  },
  {
    id: "module/source-type",
    kind: "syntax",
    code: "export const value = 0x10;",
    options: { sourceType: "module" },
    capabilities: {
      differential: false,
      differentialReason: "module-source-cannot-run-in-vm-script",
    },
  },
];
