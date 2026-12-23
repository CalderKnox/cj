import type { InputOptions } from "@babel/core";
import { transformSync } from "@cj/core/utils/babel.js";
import { summarizeDecisions } from "@cj/restore/model/decision.js";
import type { TransformStats } from "@cj/restore/model/stats.js";
import { createStats } from "@cj/restore/model/stats.js";
import { classReconstructionPass } from "@cj/restore/transformer/class/class.js";
import { describe, expect, it } from "vitest";

import { captureLogs as execute } from "../fixture-execution.js";
import classCases, {
  CLASS_BENCHMARK,
  CLASS_VARIANTS,
} from "../reconstruction/cases/class.js";
import { validateCaseModule } from "../reconstruction/cases/contract.js";
import {
  assertPureDecision,
  firstOf,
  asPluginItem,
  spanOf,
  decisions,
  describeDecision,
} from "./pass-fixtures.js";

const PARSER_OPTIONS: InputOptions = {
  filename: "input.js",
  sourceType: "script",
};

const ACCEPT_VARIANTS = CLASS_VARIANTS.filter(
  (variant) => variant.verdict === "accept"
).map((variant) => variant.name);

const REFUSE_VARIANTS = CLASS_VARIANTS.filter(
  (variant) => variant.verdict === "refuse"
).map((variant) => variant.name);

/** 生成指定变体的 case（generate 按 index 选变体）。 */
function caseFor(name: string, seed = 7) {
  const index = CLASS_VARIANTS.findIndex((variant) => variant.name === name);

  expect(index).toBeGreaterThanOrEqual(0);

  return classCases.generate({ seed, index });
}

/** 只做 parse + generate 的基线，用于断言拒绝分支输出不变。 */
function baseline(code: string) {
  return transformSync(code, {
    ...PARSER_OPTIONS,
    plugins: [],
  })?.code;
}

interface RunPassOptions {
  stats?: TransformStats;
}

function runPass(code: string, { stats = createStats() }: RunPassOptions = {}) {
  const result = transformSync(code, {
    ...PARSER_OPTIONS,
    plugins: [asPluginItem(classReconstructionPass({ stats }))],
  });

  return { output: result?.code ?? "", stats };
}

describe("class reconstruction case module (P3-C contract)", () => {
  it("validates as a P3-C case module and declares the benchmark metric", () => {
    const module = validateCaseModule(classCases);

    expect(module.id).toBe("class");
    expect(module.kind).toBe("class");
    expect(module.resolver).toBe("classReconstruction");
    expect(module.variants).toHaveLength(CLASS_VARIANTS.length);
    expect(CLASS_BENCHMARK.metric).toBe("classCanonicalExactRate");
    expect(classCases.benchmark.metric).toBe("classCanonicalExactRate");
  });

  it("covers both accept and refuse verdicts", () => {
    expect(ACCEPT_VARIANTS.length).toBeGreaterThan(0);
    expect(REFUSE_VARIANTS.length).toBeGreaterThan(0);
    expect(new Set(CLASS_VARIANTS.map((variant) => variant.name)).size).toBe(
      CLASS_VARIANTS.length
    );
  });

  it("generates cases deterministically", () => {
    for (const variant of CLASS_VARIANTS) {
      const index = CLASS_VARIANTS.indexOf(variant);
      const first = classCases.generate({ seed: 11, index });
      const second = classCases.generate({ seed: 11, index });

      expect(first).toEqual(second);
      expect(first.kind).toBe("class");
      expect(first.config.kind).toBe("class");
      expect(first.provenance.originalHash).toMatch(/^[a-f0-9]{64}$/);
    }
  });
});

describe("class reconstruction pass: accept (narrow subset)", () => {
  it("exposes only Babel plugin fields (name / visitor)", () => {
    const plugin = classReconstructionPass({ stats: createStats() });

    expect(Object.keys(plugin).sort()).toEqual(["name", "visitor"]);
    expect(plugin.name).toBe("class-reconstruction");
    expect(plugin.visitor.Program.exit).toBeTypeOf("function");
  });

  it.each(ACCEPT_VARIANTS)(
    "rewrites constructor + prototype methods and records one accept (%s)",
    (name) => {
      const testCase = caseFor(name);
      const { output, stats } = runPass(testCase.obfuscated);
      const entries = decisions(stats);

      expect(testCase.verdict).toBe("accept");
      expect(output).not.toBe(baseline(testCase.obfuscated));
      expect(output).toContain("class ");

      const entry = firstOf(entries);

      expect(entries).toHaveLength(1);
      expect(entry).toMatchObject({
        pass: "classReconstruction",
        kind: "class",
        nodeType: "FunctionDeclaration",
        verdict: "accept",
        check: testCase.config.expected.check,
        code: testCase.config.expected.code,
      });
      expect(entry.evidence).toEqual({
        methodCount: 1 + Number(name === "constructor-and-methods"),
      });
      expect(summarizeDecisions(stats.decisions)).toMatchObject({
        total: 1,
        accept: 1,
        reject: 0,
      });

      // anchor 使用构造函数原始 span。
      const [start, end] = spanOf(entry);

      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(start);
      expect(testCase.obfuscated.slice(start, end)).toMatch(/^function\s+/);
    }
  );

  it.each(ACCEPT_VARIANTS)(
    "preserves closed-runtime behavior for each accept case (%s)",
    (name) => {
      const testCase = caseFor(name);
      const { output } = runPass(testCase.obfuscated);

      expect(execute(testCase.obfuscated), name).toEqual(
        execute(testCase.original)
      );
      expect(execute(output), name).toEqual(execute(testCase.original));
    }
  );

  it("leaves programs without a constructor + prototype candidate untouched", () => {
    const code = "function f(x) { return x + 1; } console.log(f(2));";
    const { output, stats } = runPass(code);

    expect(output).toBe(baseline(code));
    expect(decisions(stats)).toHaveLength(0);
  });

  it("accepts the base used by the one-premise refusal checks", () => {
    // 下面每个拒绝样例都只在这份可接受基线上增加一条语句；基线必须
    // accept，才能证明拒绝来自新增的身份 / 描述符用法。
    const code = `(function () {
  function P(x) {
    this.x = x;
  }
  P.prototype.get = function () {
    return this.x;
  };
})();`;
    const { output, stats } = runPass(code);

    expect(output).not.toBe(baseline(code));
    expect(output).toContain("class ");
    expect(decisions(stats)).toHaveLength(1);
    expect(firstOf(decisions(stats))).toMatchObject({ verdict: "accept" });
  });

  it("accepts a direct optional method call and declared destructuring writes", () => {
    const code = `(function () {
  function P(x) {
    this.x = x;
  }
  P.prototype.get = function () {
    return this.x;
  };
  var source = { x: 2 };
  var x;
  ({ x } = source);
  console.log(new P(x)?.get());
})();`;
    const { output, stats } = runPass(code);

    expect(output).not.toBe(baseline(code));
    expect(output).toContain("class ");
    expect(decisions(stats)).toHaveLength(1);
    expect(firstOf(decisions(stats))).toMatchObject({ verdict: "accept" });
  });

  it("does not touch unrelated prototype assignments on other bindings", () => {
    // 候选必须同时具有本地函数声明与 `Foo.prototype` 引用；普通对象原型
    // 赋值与本 pass 无关。
    const code = `(function () {
  var T = {};
  T.prototype = { x: 1 };
  console.log(T.prototype.x);
})();`;
    const { output, stats } = runPass(code);

    expect(output).toBe(baseline(code));
    expect(decisions(stats)).toHaveLength(0);
  });
});

describe("class reconstruction pass: refuse (static guards)", () => {
  it.each(REFUSE_VARIANTS)(
    "leaves the input unchanged and records one reject (%s)",
    (name) => {
      const testCase = caseFor(name);
      const { output, stats } = runPass(testCase.obfuscated);
      const entries = decisions(stats);

      expect(testCase.verdict).toBe("refuse");
      expect(output).toBe(baseline(testCase.obfuscated));

      expect(entries).toHaveLength(1);
      expect(firstOf(entries)).toMatchObject({
        pass: "classReconstruction",
        kind: "class",
        nodeType: "FunctionDeclaration",
        verdict: "reject",
        check: testCase.config.expected.check,
        code: testCase.config.expected.code,
      });
      expect(summarizeDecisions(stats.decisions)).toMatchObject({
        total: 1,
        accept: 0,
        reject: 1,
      });

      const [start, end] = spanOf(firstOf(entries));

      expect(start).toBeGreaterThanOrEqual(0);
      expect(testCase.obfuscated.slice(start, end)).toMatch(/^function\s+/);
    }
  );

  function withPrototypeMethod(statement: string) {
    return `(function () {
  function P(x) {
    this.x = x;
  }
  P.prototype.get = function () {
    return this.x;
  };
  ${statement}
})();`;
  }

  for (const [title, code, check, reason] of [
    [
      "rejects method function extraction (identity / name observation)",
      withPrototypeMethod(`var f = new P(1).get;
  console.log(f);`),
      "function-shape",
      "method-escape",
    ],
    [
      "rejects prototype reflection through Object.getPrototypeOf",
      withPrototypeMethod(`console.log(Object.getPrototypeOf(new P(1)));`),
      "prototype-identity",
      "prototype-reflection",
    ],
    [
      "rejects prototype access through instance.constructor",
      withPrototypeMethod(`console.log(new P(1).constructor.prototype);`),
      "prototype-identity",
      "prototype-escaped",
    ],
    [
      "rejects dynamic member access that could extract a method",
      withPrototypeMethod(`var key = "get";
  console.log(new P(1)[key]);`),
      "function-shape",
      "dynamic-member",
    ],
    [
      "rejects conflicting same-name declarations or reassignments",
      withPrototypeMethod(`var P;
  console.log(new P(1).get());`),
      "immutable-binding",
      "binding-reassigned",
    ],
    [
      "rejects legacy octal literals that are invalid in class bodies",
      `(function () {
  function P() {
    this.x = 010;
  }
  P.prototype.get = function () {
    return this.x;
  };
  console.log(new P().get());
})();`,
      "strict-mode",
      "legacy-octal",
    ],
    [
      "rejects non-contiguous prototype methods",
      `(function () {
  function P(x) {
    this.x = x;
  }
  var marker = 1;
  P.prototype.get = function () {
    return this.x + marker;
  };
  console.log(new P(1).get());
})();`,
      "hoisting",
      "non-contiguous-methods",
    ],
  ] as const) {
    it(title, () => {
      const { output, stats } = runPass(code);
      const [entry] = decisions(stats);

      expect(output).toBe(baseline(code));
      expect(entry).toMatchObject({ verdict: "reject", check, code: reason });
    });
  }

  it("rejects named method functions and computed keys", () => {
    const named = `(function () {
  function P(x) {
    this.x = x;
  }
  P.prototype.get = function named() {
    return this.x;
  };
  console.log(new P(1).get());
})();`;
    const computed = `(function () {
  function P(x) {
    this.x = x;
  }
  P.prototype["get"] = function () {
    return this.x;
  };
  console.log(new P(1).get());
})();`;

    const namedResult = runPass(named);
    const computedResult = runPass(computed);

    expect(namedResult.output).toBe(baseline(named));
    expect(decisions(namedResult.stats)[0]).toMatchObject({
      verdict: "reject",
      check: "class-syntax",
      code: "named-method",
    });
    expect(computedResult.output).toBe(baseline(computed));
    expect(decisions(computedResult.stats)[0]).toMatchObject({
      verdict: "reject",
      check: "class-syntax",
      code: "computed-key",
    });
  });

  // 每个样例都只在上面的可接受基线上增加一条身份 / 描述符用法。
  for (const [title, statement, check, code] of [
    [
      "rejects instanceof against the constructor binding",
      `console.log(new P(1) instanceof P);`,
      "prototype-identity",
      "instanceof",
    ],
    [
      "rejects Object.getOwnPropertyDescriptor on the prototype",
      `console.log(Object.getOwnPropertyDescriptor(P.prototype, "get"));`,
      "property-descriptor",
      "descriptor-observation",
    ],
    [
      "rejects Object.getOwnPropertyNames on the prototype",
      `console.log(Object.getOwnPropertyNames(P.prototype));`,
      "property-descriptor",
      "descriptor-observation",
    ],
    [
      "rejects Reflect.ownKeys on the prototype",
      `console.log(Reflect.ownKeys(P.prototype));`,
      "property-descriptor",
      "descriptor-observation",
    ],
    [
      "rejects Object.setPrototypeOf on the prototype",
      `Object.setPrototypeOf(P.prototype, {});`,
      "prototype-identity",
      "prototype-reflection",
    ],
    [
      "rejects Object.defineProperty data-property writes on the prototype",
      `Object.defineProperty(P.prototype, "get", { value: function () {} });`,
      "property-descriptor",
      "descriptor-write",
    ],
  ] as const) {
    it(title, () => {
      const source = withPrototypeMethod(statement);
      const { output, stats } = runPass(source);
      const entries = decisions(stats);
      const [entry] = entries;

      // 拒绝时不能有部分改写：输出与仅 parse + generate 的基线逐字节一致。
      expect(output).toBe(baseline(source));
      expect(entries).toHaveLength(1);
      expect(entry).toMatchObject({ verdict: "reject", check, code });
      // 不能落入与样例无关的通用兜底错误。
      expect(entry?.check).not.toBe("guard");
    });
  }

  it("rejects optional method extraction and optional dynamic member access", () => {
    for (const [statement, code] of [
      [
        `var instance = new P(1);
  var method = instance?.get;
  console.log(method);`,
        "method-escape",
      ],
      [
        `var key = "get";
  var instance = new P(1);
  console.log(instance?.[key]);`,
        "dynamic-member",
      ],
    ] as const) {
      const source = withPrototypeMethod(statement);
      const { output, stats } = runPass(source);
      const [entry] = decisions(stats);

      expect(output).toBe(baseline(source));
      expect(entry).toMatchObject({
        verdict: "reject",
        check: "function-shape",
        code,
      });
    }
  });

  it("rejects strict-only delete and eval binding differences", () => {
    for (const [body, code] of [
      ["delete this.x;", "delete-member"],
      ["delete this?.x;", "delete-member"],
      ["var eval = 1;", "reserved-identifier"],
    ] as const) {
      const source = `(function () {
  function P(x) {
    this.x = x;
    ${body}
  }
  P.prototype.get = function () {
    return this.x;
  };
  console.log(new P(1).get());
})();`;
      const { output, stats } = runPass(source);
      const [entry] = decisions(stats);

      expect(output).toBe(baseline(source));
      expect(entry).toMatchObject({
        verdict: "reject",
        check: "strict-mode",
        code,
      });
    }
  });

  it("rejects nested functions whose this or parameter shape changes under strict mode", () => {
    for (const [body, check, code] of [
      [
        `function h() {
      return this;
    }
    console.log(h());`,
        "sloppy-this",
        "nested-this",
      ],
      [
        `function h(a, a) {
      return a;
    }
    console.log(h(1, 2));`,
        "strict-mode",
        "duplicate-parameters",
      ],
    ] as const) {
      const source = `(function () {
  function P(x) {
    this.x = x;
    ${body}
  }
  P.prototype.get = function () {
    return this.x;
  };
  console.log(new P(1).get());
})();`;
      const { output, stats } = runPass(source);
      const [entry] = decisions(stats);

      expect(output).toBe(baseline(source));
      expect(entry).toMatchObject({ verdict: "reject", check, code });
    }
  });

  it("accepts nested arrows using this and nested functions without this", () => {
    const source = `(function () {
  function P(x) {
    this.x = x;
    var self = this;
    function read() {
      return self.x;
    }
    this.y = read();
  }
  P.prototype.get = function () {
    var read = () => this.x;
    function add(v) {
      return v + 1;
    }
    return add(read());
  };
  console.log(new P(1).get());
})();`;
    const { output, stats } = runPass(source);

    expect(output).toContain("class ");
    expect(decisions(stats)).toHaveLength(1);
    expect(firstOf(decisions(stats))).toMatchObject({
      verdict: "accept",
      check: "constructor-and-prototype-methods",
    });
  });

  it("rejects sloppy undeclared writes reached through destructuring or for-of", () => {
    for (const [body, call] of [
      [
        `({ globalValue } = { value: 1 });
  console.log(globalValue);`,
        `new P().get()`,
      ],
      [
        `for (globalValue of [1]) {
    console.log(globalValue);
  }`,
        `new P().get()`,
      ],
    ] as const) {
      const source = `(function () {
  function P() {
    this.x = 1;
    ${body}
  }
  P.prototype.get = function () {
    return this.x;
  };
  console.log(${call});
})();`;
      const { output, stats } = runPass(source);
      const [entry] = decisions(stats);

      expect(output).toBe(baseline(source));
      expect(entry).toMatchObject({
        verdict: "reject",
        check: "strict-mode",
        code: "undeclared-assignment",
      });
    }
  });
});

describe("class reconstruction pass: determinism and pure decisions", () => {
  it("produces identical output and decisions across runs", () => {
    for (const name of [
      "constructor-and-methods",
      "refuse-prototype-escape",
      "refuse-descriptor-observation",
    ]) {
      const testCase = caseFor(name);
      const first = runPass(testCase.obfuscated);
      const second = runPass(testCase.obfuscated);

      expect(first.output, name).toBe(second.output);
      expect(decisions(first.stats).map(describeDecision), name).toEqual(
        decisions(second.stats).map(describeDecision)
      );
    }
  });

  it("keeps AST and NodePath out of decisions on accept and reject", () => {
    for (const name of [
      "constructor-and-methods",
      "refuse-prototype-escape",
      "refuse-getter",
      "refuse-private-field",
    ]) {
      const testCase = caseFor(name);
      const { stats } = runPass(testCase.obfuscated);

      for (const entry of decisions(stats)) {
        expect(() => JSON.stringify(entry)).not.toThrow();
        expect(JSON.parse(JSON.stringify(entry))).toEqual(entry);

        assertPureDecision(entry, ["targetPath", "targetNode", "fnPath"]);
      }
    }
  });

  it("only uses stable check / code literals", () => {
    for (const variant of CLASS_VARIANTS) {
      expect(variant.check).toMatch(/^[a-z][a-z-]*$/);
      expect(variant.code === null || /^[a-z][a-z-]*$/.test(variant.code)).toBe(
        true
      );
      expect(
        variant.reason === null || /^[a-z][a-z-]*$/.test(variant.reason)
      ).toBe(true);
    }
  });
});
