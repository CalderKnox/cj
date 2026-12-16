import type { InputOptions } from "@babel/core";
import { transformSync } from "@cj/core/utils/babel.js";
import { createStats } from "@cj/restore/model/stats.js";
import type { TransformStats } from "@cj/restore/model/stats.js";
import { asyncAwaitPass } from "@cj/restore/transformer/async/await.js";
import { classReconstructionPass } from "@cj/restore/transformer/class/class.js";
import { describe, expect, it } from "vitest";

import { asPluginItem, decisions } from "./restore/pass-fixtures.js";

const PARSER_OPTIONS: InputOptions = {
  filename: "input.js",
  sourceType: "script",
};

function baseline(code: string) {
  return transformSync(code, { ...PARSER_OPTIONS, plugins: [] })?.code ?? "";
}

function runClass(code: string, stats: TransformStats = createStats()) {
  const result = transformSync(code, {
    ...PARSER_OPTIONS,
    plugins: [asPluginItem(classReconstructionPass({ stats }))],
  });

  return { output: result?.code ?? "", stats };
}

function runAsync(code: string, stats: TransformStats = createStats()) {
  const result = transformSync(code, {
    ...PARSER_OPTIONS,
    plugins: [asPluginItem(asyncAwaitPass({ stats }))],
  });

  return { output: result?.code ?? "", stats };
}

function prototypeProgram(body: string) {
  return `(function () {
  function P(x) { this.x = x; }
  P.prototype.get = function () { return this.x; };
  ${body}
})();`;
}

describe("class reconstruction: destructuring method extraction", () => {
  it("still accepts instances destructured for non-method properties", () => {
    const { output, stats } = runClass(
      prototypeProgram("var { x } = new P(1); return new P(x).get();")
    );

    expect(output).toContain("class P");
    expect(decisions(stats)).toContainEqual(
      expect.objectContaining({
        verdict: "accept",
        check: "constructor-and-prototype-methods",
      })
    );
  });

  it("rejects destructuring that extracts a prototype method value", () => {
    for (const destructuring of [
      "var { get } = new P(1); return get.name;",
      'var { ["get"]: fn } = new P(1); return fn.name;',
    ]) {
      const code = prototypeProgram(destructuring);
      const { output, stats } = runClass(code);
      const all = decisions(stats);

      expect(output).toBe(baseline(code));
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({
        pass: "classReconstruction",
        verdict: "reject",
        check: "function-shape",
        code: "method-escape",
      });
    }
  });
});

describe("class reconstruction: nested hoisted declarations", () => {
  it("still accepts a same-named function in a separate nested function scope", () => {
    const { output, stats } = runClass(
      prototypeProgram(
        "var make = function () { function P() { return 2; } return new P(); }; return make() ? new P(1).get() : 0;"
      )
    );

    expect(output).toContain("class P");
    expect(decisions(stats)).toContainEqual(
      expect.objectContaining({
        verdict: "accept",
        check: "constructor-and-prototype-methods",
      })
    );
  });

  it("rejects same-name block function declarations that hoist through Annex B", () => {
    for (const statement of [
      "{ function P() { return 2; } }",
      "if (true) { function P() { return 2; } }",
    ]) {
      const code = prototypeProgram(`${statement} return new P(1).get();`);
      const { output, stats } = runClass(code);
      const all = decisions(stats);

      expect(output).toBe(baseline(code));
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({
        pass: "classReconstruction",
        verdict: "reject",
        check: "hoisting",
        code: "duplicate-declaration",
      });
    }
  });
});

describe("async/await reconstruction: function declaration scope", () => {
  const chain =
    "return Promise.resolve(1).then(function (v) { return v + 1; });";

  it("accepts Program and direct function-body declarations", () => {
    const program = runAsync(`function f() { ${chain} } f();`);

    expect(program.output).toContain("async function f");
    expect(program.output).toContain("await ");
    expect(decisions(program.stats)).toContainEqual(
      expect.objectContaining({
        pass: "asyncAwait",
        verdict: "accept",
        check: "native-promise-chain",
      })
    );

    const nested = runAsync(
      `(function () { function f() { ${chain} } return f(); })();`
    );

    expect(nested.output).toContain("async function f");
    expect(decisions(nested.stats)).toContainEqual(
      expect.objectContaining({
        pass: "asyncAwait",
        verdict: "accept",
        check: "native-promise-chain",
      })
    );
  });

  it("rejects block-level declarations whose Annex B binding shape changes", () => {
    for (const code of [
      `if (true) { function f() { ${chain} } } var g = f;`,
      `(function () { { function f() { ${chain} } f(); } })();`,
    ]) {
      const { output, stats } = runAsync(code);
      const accepts = decisions(stats).filter(
        (entry) => entry.verdict === "accept"
      );
      const rejects = decisions(stats).filter(
        (entry) => entry.verdict === "reject"
      );

      expect(output).toBe(baseline(code));
      expect(accepts).toHaveLength(0);
      expect(rejects).toContainEqual(
        expect.objectContaining({
          pass: "asyncAwait",
          verdict: "reject",
          check: "no-identity-escape",
          code: "identity-escape",
        })
      );
    }
  });
});
