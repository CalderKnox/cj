import { parse } from "@babel/parser";
import type { Binding, NodePath } from "@babel/traverse";
import _traverse from "@babel/traverse";
import type * as t from "@babel/types";
import { transformSync } from "@cj/core/utils/babel.js";
import { collectGlobalMemberWrites } from "@cj/core/utils/globals-dynamic-code.js";
import {
  collectGlobalTaint,
  dynamicScopeReason,
} from "@cj/core/utils/globals.js";
import { isSandboxSafeFunction } from "@cj/restore/transformer/expression/decoder-safety.js";
import { collectSandboxCandidates } from "@cj/restore/transformer/expression/execute-decoder.js";
import { describe, expect, it } from "vitest";

const traverse = _traverse;

/**
 * 运行只读预扫描，返回可交给 QuickJS 沙箱执行的候选数量。
 *
 * 候选判定与 `deobfuscateAsync({ sandbox: true })` 使用的是同一套
 * `analyzeSandboxCall`，因此不需要实际启动 WASM 运行时。
 */
function countCandidates(code: string) {
  let candidates: ReturnType<typeof collectSandboxCandidates> | null = null;

  transformSync(code, {
    configFile: false,
    babelrc: false,
    sourceType: "script",
    plugins: [
      () => ({
        visitor: {
          Program(path: NodePath<t.Program>) {
            candidates = collectSandboxCandidates(path, 50_000);
          },
        },
      }),
    ],
  });

  if (candidates === null) {
    throw new Error("transform did not visit the Program");
  }

  // SAFETY: the Program visitor runs before transformSync returns; TypeScript
  // cannot observe assignments made inside the visitor callback.
  const found = candidates as ReturnType<typeof collectSandboxCandidates>;

  return found.length;
}

const DECODER = `
  function dec(s) { return s.charCodeAt(0); }
  var out = dec("h");
`;

function programPathOf(code: string) {
  let programPath: NodePath<t.Program> | null = null;

  const ast = parse(code, {
    sourceType: "unambiguous",
    allowReturnOutsideFunction: true,
  });

  traverse(ast, {
    Program(path: NodePath<t.Program>) {
      programPath = path;
      path.stop();
    },
  });

  if (programPath === null) {
    throw new Error("fixture has no Program");
  }

  return programPath;
}

describe("dynamic scope reason", () => {
  it("returns null for static code", () => {
    expect(dynamicScopeReason(programPathOf("var x = 1; x;"))).toBeNull();
  });

  it("reports with statements", () => {
    expect(dynamicScopeReason(programPathOf("with ({}) {}"))).toBe(
      "with-statement"
    );
  });

  it("prefers direct eval over with", () => {
    expect(dynamicScopeReason(programPathOf("with ({}) {} eval('1');"))).toBe(
      "direct-eval"
    );
  });
});

describe("decoder sandbox prototype taint", () => {
  it("accepts a pure decoder when no prototype is tainted", () => {
    expect(countCandidates(DECODER)).toBeGreaterThan(0);
  });

  it("rejects a decoder when a method is overridden through a computed key", () => {
    const code = `
      var key = "charCodeAt";
      String.prototype[key] = function () { return 0; };
      ${DECODER}
    `;

    expect(countCandidates(code)).toBe(0);
  });

  it("rejects a decoder when a method is overridden through a prototype alias", () => {
    const code = `
      var p = String.prototype;
      p.charCodeAt = function () { return 0; };
      ${DECODER}
    `;

    expect(countCandidates(code)).toBe(0);
  });

  it("rejects a decoder when a computed write launders through a parameter", () => {
    const code = `
      var key = "charCodeAt";
      function f(p) { p[key] = function () { return 0; }; }
      f(String.prototype);
      ${DECODER}
    `;

    expect(countCandidates(code)).toBe(0);
  });

  it("rejects a decoder when a computed write launders through holders, aliases or getPrototypeOf", () => {
    const setups = [
      `var key = "charCodeAt";
       function f(p) { p[key] = function () { return 0; }; }
       var h = { p: String.prototype };
       f(h.p);`,
      `var S = String;
       var key = "charCodeAt";
       function f(p) { p[key] = function () { return 0; }; }
       f(S.prototype);`,
      `var key = "charCodeAt";
       function f(p) { p[key] = function () { return 0; }; }
       f(Object.getPrototypeOf(String.prototype));`,
    ];

    for (const setup of setups) {
      const code = `${setup}\n${DECODER}`;

      expect(countCandidates(code)).toBe(0);
    }
  });

  it("rejects a decoder when a prototype reaches a write through returns, destructuring or derivation", () => {
    const setups = [
      `var key = "charCodeAt";
       function f(p) { Object.defineProperty(p, key, { value: function () { return 0; } }); }
       f(String.prototype, key);`,
      `var key = "charCodeAt";
       function get() { return String.prototype; }
       var p = get();
       p[key] = function () { return 0; };`,
      `var key = "charCodeAt";
       var { p } = { p: String.prototype };
       p[key] = function () { return 0; };`,
      `var key = "charCodeAt";
       var p = ("x").constructor.prototype;
       p[key] = function () { return 0; };`,
      `var key = "charCodeAt";
       function f(p) { p[key] = function () { return 0; }; }
       function g(q) { f(q); }
       g(String.prototype);`,
    ];

    for (const setup of setups) {
      const code = `${setup}\n${DECODER}`;

      expect(countCandidates(code)).toBe(0);
    }
  });

  it("accepts a decoder when a computed write targets an ordinary array parameter", () => {
    const code = `
      function set(arr, k, v) { arr[k] = v; }
      set([], 0, 1);
      ${DECODER}
    `;

    expect(countCandidates(code)).toBeGreaterThan(0);
  });
});

describe("prototype write evidence", () => {
  it("treats getPrototypeOf of ordinary values as a prototype target", () => {
    for (const code of [
      `var key = "toJSON"; Object.getPrototypeOf({})[key] = function () {};`,
      `var key = "toJSON"; Reflect.getPrototypeOf([])[key] = function () {};`,
      `var p = Object.getPrototypeOf({}); p.toJSON = function () {};`,
    ]) {
      const taint = collectGlobalTaint(programPathOf(code));

      expect(
        taint.prototypeTainted.has("*") || taint.prototypeTainted.has("toJSON")
      ).toBe(true);
    }
  });

  it("records __defineGetter__ and __defineSetter__ keys as member writes", () => {
    const staticKey = collectGlobalMemberWrites(
      programPathOf(
        `Object.getPrototypeOf({}).__defineGetter__("toJSON", function () {});`
      )
    );

    expect(staticKey.has("toJSON")).toBe(true);

    const dynamicKey = collectGlobalMemberWrites(
      programPathOf(
        `const key = "toJSON"; Object.getPrototypeOf({}).__defineSetter__(key, function () {});`
      )
    );

    expect(dynamicKey.has("*")).toBe(true);

    const globalKey = collectGlobalMemberWrites(
      programPathOf(`globalThis.P.__defineGetter__("m", function () {});`)
    );

    expect(globalKey.has("P")).toBe(true);
    expect(globalKey.has("m")).toBe(true);
  });
});

interface SafetyOptions {
  writableBindings?: ReadonlySet<Binding>;
  readOnlyBindings?: ReadonlySet<Binding>;
  allowArguments?: boolean;
  maxNodes?: number;
}

interface GateBindings {
  decBinding: Binding;
  tableBinding: Binding;
}

function gateResult(
  code: string,
  build: (bindings: GateBindings) => {
    allowed: ReadonlySet<Binding>;
    options: SafetyOptions;
  }
) {
  const ast = parse(code, { sourceType: "script" });
  let functionPath: NodePath<t.FunctionDeclaration> | null = null;

  traverse(ast, {
    FunctionDeclaration(path: NodePath<t.FunctionDeclaration>) {
      if (!functionPath) {
        functionPath = path;
      }
    },
  });

  if (functionPath === null) {
    throw new Error("fixture has no function declaration");
  }

  // SAFETY: the FunctionDeclaration visitor runs before traverse returns;
  // TypeScript cannot observe assignments made inside the visitor callback.
  const resolved = functionPath as NodePath<t.FunctionDeclaration>;

  // SAFETY: getProgramParent() always returns the root Program scope's path.
  const program = resolved.scope.getProgramParent().path as NodePath<t.Program>;
  const taint = collectGlobalTaint(program);
  const id = resolved.node.id;

  if (id === null || id === undefined) {
    throw new Error("fixture function declaration is anonymous");
  }

  // SAFETY: every fixture that reads a binding defines it; fixtures that ignore
  // a missing binding never touch it.
  const decBinding = resolved.scope.getBinding(id.name) as Binding;
  // SAFETY: every fixture that ignores a missing TABLE binding never touches it.
  const tableBinding = program.scope.getBinding("TABLE") as Binding;
  const { allowed, options } = build({ decBinding, tableBinding });

  return isSandboxSafeFunction(resolved, taint, allowed, options);
}

const SELF_MEMOIZING = `
  function dec(i) {
    dec = function (j) { return String.fromCharCode(106); };
    return dec(i);
  }
`;

describe("decoder sandbox replay gate options", () => {
  it("rejects self-memoizing decoders by default", () => {
    expect(
      gateResult(SELF_MEMOIZING, () => ({ allowed: new Set(), options: {} }))
    ).toBe(false);
  });

  it("accepts self-memoizing decoders with allowed and writable bindings", () => {
    expect(
      gateResult(SELF_MEMOIZING, ({ decBinding }) => ({
        allowed: new Set([decBinding]),
        options: {
          writableBindings: new Set([decBinding]),
          allowArguments: true,
        },
      }))
    ).toBe(true);
  });

  it("forbids writes to read-only data tables even when writable", () => {
    const code = `
      var TABLE = [1, 2];
      function dec(i) { TABLE[0] = 3; return TABLE[i]; }
    `;

    expect(
      gateResult(code, ({ decBinding, tableBinding }) => ({
        allowed: new Set([decBinding, tableBinding]),
        options: { writableBindings: new Set([tableBinding]) },
      }))
    ).toBe(true);

    expect(
      gateResult(code, ({ decBinding, tableBinding }) => ({
        allowed: new Set([decBinding, tableBinding]),
        options: {
          writableBindings: new Set([tableBinding]),
          readOnlyBindings: new Set([tableBinding]),
        },
      }))
    ).toBe(false);
  });

  it("allows bare arguments only in replay mode and never callee", () => {
    const bare = "function dec() { var a = arguments; return a.length; }";

    expect(gateResult(bare, () => ({ allowed: new Set(), options: {} }))).toBe(
      false
    );
    expect(
      gateResult(bare, () => ({
        allowed: new Set(),
        options: { allowArguments: true },
      }))
    ).toBe(true);
    expect(
      gateResult("function dec() { return arguments.callee; }", () => ({
        allowed: new Set(),
        options: { allowArguments: true },
      }))
    ).toBe(false);
  });
});
