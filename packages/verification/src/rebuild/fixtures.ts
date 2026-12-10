/**
 * 重建工具的共享测试夹具。
 *
 * `SEMANTIC_CASES` 是可在隔离 vm 中执行的程序：原程序与重建程序的
 * 完成值 / 异常 / console 输出必须逐字节一致。
 *
 * `ADVERSARIAL_CASES` 按效果分类（MECE）各给出一个“朴素重建会破坏语义”
 * 的样本；每个样本声明 `keep`（输出中必须保留）与可选的 `drop`。
 */

export const SEMANTIC_CASES = [
  {
    id: "pure/statements",
    code: '(function () { 0; "not-a-directive"; 1 + 2; var unused; return 7; })();',
    keep: ["return 7"],
    drop: ["unused", "1 + 2"],
  },
  {
    id: "pure/dead-branch",
    code: '(function () { if (false) { log.push("dead"); } return "ok"; })();',
    keep: ['return "ok"'],
    drop: ["dead"],
  },
  {
    id: "pure/dead-binding",
    code: "(function (x) { var a = 1; var b = 2; function g() { return a; } return g() + x; })();",
    keep: ["const a = 1"],
    drop: ["var b = 2"],
  },
  {
    id: "bind/hoisted-var-guard",
    code: "(function () { if (false) { var x = 1; } return typeof x + '#' + x; })();",
    keep: ["if (false)", "var x"],
  },
  {
    id: "bind/function-declaration-guard",
    code: "(function () { if (false) { function f() {} } return typeof f; })();",
    keep: ["function f"],
  },
  {
    id: "bind/duplicate-function",
    code: "(function () { function f() { return 1; } var x = f(); function f() { return 2; } return x; })();",
    keep: ["return 2"],
  },
  {
    id: "bind/destructuring-getter",
    code: '(function () { var log = []; var { x } = { get x() { log.push("g"); return 1; } }; var [y] = [log.push("i")]; return log.length; })();',
    keep: ["get x()"],
  },
  {
    id: "bind/merged-declaration-in-dead-branch",
    code: "(function () { var a; if (false) a = 1; return typeof a + '#' + String(a); })();",
    keep: ["var a", "if (false)"],
  },
  {
    id: "read/getter",
    code: '(function () { var log = []; var o = { get x() { log.push("get"); return 1; } }; o.x; return log.join(","); })();',
    keep: ["get x()", "o.x"],
  },
  {
    id: "read/proxy",
    code: '(function () { var log = []; var p = new Proxy({}, { get: function () { log.push("p"); return 3; } }); var v = p.a; return log[0] + v; })();',
    keep: ["Proxy", "p.a"],
  },
  {
    id: "read/tdz-typeof",
    code: '(function () { var out; try { typeof x; out = "no"; } catch (e) { out = e.name; } let x = 1; return out; })();',
    keep: ["typeof x", "let x"],
  },
  {
    id: "call/short-circuit",
    code: "(function () { var n = 0; function f() { n++; return 1; } false && f(); true || f(); return n; })();",
  },
  {
    id: "call/optional-chain",
    code: "(function (maybe) { var n = 0; var o = { f: function () { n++; } }; o?.f(); maybe?.f(); return n; })(null);",
    keep: ["o?.f()", "maybe?.f()"],
  },
  {
    id: "write/assignment",
    code: "(function () { var n = 0; n = 1; n++; return n; })();",
    keep: ["n = 1", "n++"],
  },
  {
    id: "write/delete",
    code: '(function () { var o = { a: 1 }; delete o.a; return "a" in o; })();',
    keep: ["delete o.a"],
  },
  {
    id: "control/throw",
    code: '(function () { var out = []; try { throw new Error("x"); } catch (e) { out.push(e.message); } finally { out.push("f"); } return out.join("|"); })();',
    keep: ["throw new Error", "finally"],
  },
  {
    id: "control/labeled-loop",
    code: '(function () { var log = []; outer: for (var i = 0; i < 3; i++) { for (var j = 0; j < 3; j++) { if (j === 1) continue outer; log.push(i + "" + j); } } return log.join(","); })();',
    keep: ["continue outer", "outer:"],
  },
  {
    id: "async/yield",
    code: "(function () { function* g() { yield 1; yield 2; } var it = g(); return it.next().value + it.next().value; })();",
    keep: ["yield 1", "yield 2"],
  },
  {
    id: "async/await",
    code: "(function () { async function f() { await 1; return 2; } return typeof f; })();",
    keep: ["await 1"],
  },
  {
    id: "env/timer-and-random",
    code: '(function () { var calls = 0; var fake = function () { calls++; }; Math.random = function () { return 0.5; }; fake; return typeof setTimeout + "#" + Math.random(); })();',
    keep: ["Math.random =", "setTimeout"],
  },
  {
    id: "meta/direct-eval",
    code: '(function () { var x = 1; eval("x = 2"); var unused; return x; })();',
    keep: ["eval(", "var unused"],
  },
  {
    id: "meta/with",
    code: "(function () { var o = { x: 2 }; var unused; with (o) { return x; } })();",
    keep: ["with (o)", "var unused"],
  },
  {
    id: "directive/parenthesized-guard",
    code: '(function () { ("x"); "use strict"; return typeof this; })();',
  },
  {
    id: "directive/function-body",
    code: '(function () { "use strict"; return typeof this; })();',
    keep: ['"use strict"'],
  },
  {
    id: "completion/top-level",
    code: '1; "x"; (function () { return 2; })();',
    keep: ["1;", '"x";'],
  },
  {
    id: "scope/closure",
    code: "(function () { var a = 1; function f() { return a; } a = 2; return f(); })();",
    keep: ["function f", "a = 2"],
  },
  {
    id: "scope/arguments",
    code: "(function (a) { var unused = 1; arguments[0] = 5; return a + arguments.length; })(2);",
    keep: ["arguments[0] = 5"],
  },
  {
    id: "class/static-block",
    code: '(function () { var log = []; class C { static { log.push("s"); } } return log[0]; })();',
    keep: ["static {", 'log.push("s")'],
  },
  {
    id: "class/computed-key",
    code: '(function (k) { var log = []; var o = { [k]: log.push("k") }; return log[0] + Object.keys(o).length; })("a");',
    keep: ["[k]"],
  },
  {
    id: "template/tagged",
    code: "(function () { function tag(s) { return s.raw[0]; } return tag`x`; })();",
    keep: ["tag`x`"],
  },
  {
    id: "object/method-creation",
    code: "(function () { var o = { m() { return 1; } }; return o.m(); })();",
    keep: ["m()"],
  },
];

/**
 * 这些样本只断言“差分相等”，不要求输出中保留特定文本：
 * 它们覆盖结构化删除后仍可证明等价的组合。
 */
export const DIFFERENTIAL_ONLY_CASES = [
  {
    id: "loops/try-finally",
    code: '(function () { var log = []; for (var i = 0; i < 3; i++) { try { if (i === 1) continue; log.push(i); } finally { log.push("f" + i); } } return log.join(","); })();',
  },
  {
    id: "closures/counter",
    code: "(function () { var n = 0; var inc = function () { n++; return n; }; inc(); inc(); return n; })();",
  },
  {
    id: "switch/complex",
    code: '(function () { var out = []; for (var i = 0; i < 4; i++) { switch (i) { case 0: out.push("a"); break; case 1: out.push("b"); default: out.push("d"); } } return out.join(""); })();',
  },
  {
    id: "destructuring/defaults",
    code: "(function () { var { a = 1, b: c = 2 } = { a: undefined }; var [x, ...rest] = [3, 4, 5]; return a + c + x + rest.length; })();",
  },
  {
    id: "regexp-and-strings",
    code: '(function () { var r = /a+/g; return "aaab".replace(r, "x") + String.fromCharCode(65); })();',
  },
  {
    id: "nested-functions",
    code: "(function () { function outer(n) { function inner(m) { return n + m; } return inner(2); } return outer(1); })();",
  },
  {
    id: "bindings/declaration-in-if-body",
    code: "(function () { var a; if (true) a = 1; return 2; })();",
  },
  {
    id: "control-flow/dispatcher-with-dead-locals",
    code: '(function () { var unused; var state = 0; var log = []; while (true) { switch (state) { case 0: log.push("a"); state = 1; continue; case 1: return log.join(""); } } })();',
    keep: ["log.push"],
  },
  {
    id: "async/unreferenced-declarations",
    code: "(function () { async function f() { await 1; } function* g() { yield 1; } return 3; })();",
  },
];
