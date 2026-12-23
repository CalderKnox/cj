import generateModule from "@babel/generator";
import { parse } from "@babel/parser";
import type { ParserOptions } from "@babel/parser";
import traverseModule from "@babel/traverse";
import { rebuildBundle } from "@cj/restore/rebuild.js";
import { restoreProgram } from "@cj/restore/restore.js";
import {
  collectCandidates,
  reduceVerified,
} from "@cj/restore/verified-reduction.js";
import { describe, expect, it } from "vitest";

type RestoreResult = Awaited<ReturnType<typeof restoreProgram>>;
type ReduceResult = Awaited<ReturnType<typeof reduceVerified>>;

const generate = generateModule;
const traverse = traverseModule;

function resourceSignatures(code: string) {
  const plugins = ["explicitResourceManagement"];
  // SAFETY: Babel's parser supports explicit resource management syntax at runtime.
  const ast = parse(code, {
    sourceType: "script",
    plugins: plugins as ParserOptions["plugins"],
  });
  const signatures: {
    kind: string;
    declarator: string;
    initializer: string;
    start: number | null | undefined;
    end: number | null | undefined;
    initializerStart: number | null | undefined;
    initializerEnd: number | null | undefined;
  }[] = [];

  traverse(ast, {
    VariableDeclaration(path) {
      if (path.node.kind !== "using" && path.node.kind !== "await using") {
        return;
      }

      for (const declarator of path.node.declarations) {
        if (!declarator.init) {
          throw new Error("resource declaration is missing an initializer");
        }

        signatures.push({
          kind: path.node.kind,
          declarator: generate(declarator).code,
          initializer: generate(declarator.init).code,
          start: declarator.start,
          end: declarator.end,
          initializerStart: declarator.init.start,
          initializerEnd: declarator.init.end,
        });
      }
    },
  });

  return signatures;
}

function resourceDeclarationEvidence(resource: {
  kind: string;
  declarator: string;
  initializer: string;
}) {
  return {
    kind: resource.kind,
    declarator: resource.declarator,
    initializer: resource.initializer,
  };
}

function reductionOf(result: RestoreResult) {
  const audit = result.audit;

  if (!("reduction" in audit)) {
    throw new Error("restore audit has no reduction view");
  }

  return audit.reduction;
}

function limitationsOf(result: RestoreResult) {
  const audit = result.audit;

  if (!("limitations" in audit)) {
    throw new Error("restore audit has no limitations");
  }

  return audit.limitations;
}

function reasonOf(result: ReduceResult) {
  const audit = result.audit;

  if (!("reason" in audit)) {
    throw new Error("reduction audit has no reason");
  }

  return audit.reason;
}

async function expectStaticRefusal(code: string, preserved: string) {
  const result = await reduceVerified(code, { original: code });

  expect(result.changed).toBe(false);
  expect(result.code).toContain(preserved);
  expect(result.audit.staticRefused).toBeGreaterThan(0);
}

function stubCandidate(code: string, label: string) {
  return collectCandidates(code).find(
    (candidate) =>
      candidate.kind === "stub-function-body" && candidate.label === label
  );
}

const UNUSED_FUNCTION = `
var keep = 1;
function unused() {
  var table = ["aaaa", "bbbb", "cccc", "dddd", "eeee", "ffff", "gggg", "hhhh"];
  return table.join("-");
}
keep;
`;

const USED_FUNCTION = `
function used() {
  var x = 1;
  var y = 2;
  return x + y + Date.now();
}
var result = used();
result;
`;

describe("verified reduction", () => {
  it.each([
    `(function () {
  using resource = { value: 1 };
  return 1;
})();`,
    `(async function () {
  await using resource = { value: 1 };
  return 1;
})();`,
  ])(
    "preserves resource declarations in every reduction path",
    async (code) => {
      const options = { parserPlugins: ["explicitResourceManagement"] };
      const originalResources = resourceSignatures(code);
      const resource = originalResources[0];

      if (!resource) {
        throw new Error(
          "resource fixture did not parse a resource declaration"
        );
      }

      expect(originalResources).toHaveLength(1);
      expect(Number.isInteger(resource.start)).toBe(true);
      expect(Number.isInteger(resource.end)).toBe(true);
      expect(Number.isInteger(resource.initializerStart)).toBe(true);
      expect(Number.isInteger(resource.initializerEnd)).toBe(true);

      const candidates = collectCandidates(code, options);

      expect(
        candidates.filter(
          (candidate) =>
            candidate.start != null &&
            candidate.end != null &&
            resource.start != null &&
            resource.end != null &&
            candidate.start <= resource.start &&
            candidate.end >= resource.end
        )
      ).toHaveLength(0);

      const result = await reduceVerified(code, {
        original: code,
        ...options,
      });
      const reducedResources = resourceSignatures(result.code);

      expect(reducedResources.map(resourceDeclarationEvidence)).toEqual(
        originalResources.map(resourceDeclarationEvidence)
      );

      const restored = await restoreProgram(code, {
        parserPlugins: options.parserPlugins,
        reduce: true,
        transforms: { deadBindings: false },
      });
      const restoredResources = resourceSignatures(restored.code);

      expect(restoredResources.map(resourceDeclarationEvidence)).toEqual(
        originalResources.map(resourceDeclarationEvidence)
      );
    }
  );

  it("accepts an ordinary unreferenced pure local declarator", async () => {
    const code = "(function () { const unused = {}; return 1; })();";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("unused");
    expect(result.audit.attempts).toContainEqual(
      expect.objectContaining({
        kind: "remove-declarator",
        status: "accepted",
      })
    );
  });

  it("does not reduce functions nested inside a resource initializer", async () => {
    const code = `(function () {
  const secret = {};
  using resource = { [Symbol.dispose]: function () {
    secret.value = 1;
    secret.other = 2;
    secret.third = 3;
    secret.fourth = 4;
    secret.fifth = 5;
  } };
  return 1;
})();`;
    const candidates = collectCandidates(code, {
      parserPlugins: ["explicitResourceManagement"],
    });

    expect(candidates).not.toContainEqual(
      expect.objectContaining({ kind: "stub-function-body" })
    );

    const result = await reduceVerified(code, {
      original: code,
      parserPlugins: ["explicitResourceManagement"],
    });

    expect(result.code).toContain("secret.fifth = 5");
  });

  it.each([
    [
      "effectful initializer",
      "(function () { const unused = sideEffect(); return 1; })();",
      "unused = sideEffect()",
    ],
    [
      "destructured local declarator",
      "(function () { const { unused } = source; return 1; })();",
      "{ unused } = source",
    ],
    ["top-level dead declarator", "var unused = 1;", "unused = 1"],
  ])(
    "does not discover a candidate over a %s",
    async (_name, code, declaratorText) => {
      const candidates = collectCandidates(code);
      const start = code.indexOf(declaratorText);
      const end = start + declaratorText.length;

      expect(start).toBeGreaterThanOrEqual(0);
      expect(
        candidates.filter(
          (candidate) =>
            candidate.start != null &&
            candidate.end != null &&
            candidate.start <= start &&
            candidate.end >= end &&
            candidate.nodeType === "VariableDeclarator"
        )
      ).toHaveLength(0);

      const result = await reduceVerified(code, { original: code });

      expect(result.code).toContain("unused");
    }
  );

  it("keeps local refusal distinct from a verified mixed-case result", async () => {
    const code = `
var count = 0;
(function () {
  const safe = {};
  const unsafe = count++;
  return 1;
})();
count;
`;
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.audit.status).toBe("verified");
    expect(result.code).toContain("unsafe = count++");
    expect(result.code).not.toContain("safe = {}");
    expect(result.audit.attempts).not.toContainEqual(
      expect.objectContaining({
        kind: "remove-declarator",
        label: "unsafe",
        status: "accepted",
      })
    );
  });

  it("keeps strict global revert distinct from a local refusal", async () => {
    const result = await restoreProgram(UNUSED_FUNCTION, {
      reduce: true,
      replays: 2,
      __forceEquivalence: "different",
    });

    expect(result.audit.status).toBe("reverted");
    expect(result.audit.rejection?.code).toBe("behavior-mismatch");
    expect(result.code).toBe(UNUSED_FUNCTION);
  });

  it("stubs an unobserved function body only when the closed runtime agrees", async () => {
    const result = await reduceVerified(UNUSED_FUNCTION, {
      original: UNUSED_FUNCTION,
    });

    expect(result.changed).toBe(true);
    expect(result.audit.accepted).toBeGreaterThan(0);
    expect(result.audit.attempts).toContainEqual(
      expect.objectContaining({
        kind: "stub-function-body",
        status: "accepted",
      })
    );
    expect(result.code).toContain("function unused() {}");
  });

  it("rejects a stub that changes observed behavior", async () => {
    const result = await reduceVerified(USED_FUNCTION, {
      original: USED_FUNCTION,
    });

    expect(result.changed).toBe(false);
    expect(result.audit.accepted).toBe(0);
    expect(result.audit.attempts).toContainEqual(
      expect.objectContaining({
        kind: "stub-function-body",
        status: "rejected",
        reason: "different",
      })
    );
  });

  it("removes an unobserved top-level IIFE", async () => {
    const code = "(function () { var unused = 1; })(); var keep = 1; keep;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).toContain("var keep = 1");
    expect(result.audit.accepted).toBeGreaterThan(0);
  });

  it("unwraps an IIFE when deleting it would change observed behavior", async () => {
    const code =
      "(function () { let x = 1; console.log(x); })(); var keep = 1; keep;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("(function");
    expect(result.code).toContain("console.log");
    expect(result.audit.accepted).toBeGreaterThan(0);
  });

  it("unwraps a nested IIFE with var without creating globals", async () => {
    const code =
      "function outer() { (function () { var x = 1; console.log(x); })(); } outer(); var keep = 1; keep;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("(function");
    expect(result.code).toContain("console.log");
    expect(result.audit.accepted).toBeGreaterThan(0);
  });

  it("does not unwrap a named IIFE that may reference its own name", async () => {
    const code =
      "(function f() { console.log(typeof f); })(); var keep = 1; keep;";
    const result = await reduceVerified(code, { original: code });

    expect(result.code).toContain("function f");
  });

  it("inlines a single-return no-arg IIFE expression", async () => {
    const code = "var x = (function () { return 1 + 2; })(); x;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("(function");
    expect(result.code).toContain("1 + 2");
  });

  it("unwraps a parameterized IIFE by materializing let parameters", async () => {
    const code =
      "(function (a, b) { console.log(a + b); })(1, 2); var keep = 1; keep;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("(function");
    expect(result.code).toContain("console.log(a + b)");
    expect(result.code).toContain("let a = 1");
  });

  it("inlines a parameterized single-return IIFE with literal arguments", async () => {
    const code = "var x = (function (a, b) { return a + b; })(1, 2); x;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("(function");
    expect(result.code).toContain("1 + 2");
  });

  it("inlines an arrow IIFE with an expression body", async () => {
    const code = "var x = (() => 1 + 2)(); x;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("=>");
    expect(result.code).toContain("1 + 2");
  });

  it("refuses parameterized unwrapping when a param collides with a var", async () => {
    const code =
      "(function (p) { var p = 2; console.log(p); })(1); var keep = 1; keep;";
    const result = await reduceVerified(code, { original: code });

    expect(result.code).toContain("function");
  });

  it("hoists a multi-statement IIFE initializer", async () => {
    const code =
      "var x = (function (a) { console.log(a); return a * 2; })(3); x;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("(function");
    expect(result.code).toContain("console.log(a)");
    expect(result.code).toContain("x = a * 2");
    expect(result.code).toContain("let a = 3");
  });

  it("unwraps a top-level IIFE by converting top-level var to let", async () => {
    const code =
      "(function () { var x = 1; console.log(x); })(); var keep = 1; keep;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("(function");
    expect(result.code).toContain("let x = 1");
  });

  it("hoists a top-level var in an IIFE initializer", async () => {
    const code =
      "var y = (function () { var x = 1; console.log(x); return x + 1; })(); y;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("(function");
    expect(result.code).toContain("let x = 1");
    expect(result.code).toContain("y = x + 1");
  });

  it("refuses var-to-let conversion when the var is read before declaration", async () => {
    const code =
      "(function () { console.log(x); var x = 1; })(); var keep = 1; keep;";
    const result = await reduceVerified(code, { original: code });

    expect(result.code).toContain("function");
  });

  it("refuses var-to-let conversion with duplicate var declarations", async () => {
    const code =
      "(function () { var x = 1; var x = 2; console.log(x); })(); var keep = 1; keep;";
    const result = await reduceVerified(code, { original: code });

    expect(result.code).toContain("function");
  });

  it("hoists a multi-statement IIFE assignment", async () => {
    const code =
      "var x = 0; x = (function () { console.log(1); return 2; })(); x;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("(function");
    expect(result.code).toContain("x = 2");
  });

  it("hoists a no-return IIFE assignment to undefined", async () => {
    const code = "var x = 1; x = (function () { console.log(1); })(); x;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("(function");
    expect(result.code).toContain("x = void 0");
  });

  it("does not hoist an IIFE with an early return", async () => {
    const code =
      "var x = (function () { if (Date.now()) return 1; return 2; })(); x;";
    const result = await reduceVerified(code, { original: code });

    expect(result.code).toContain("function");
  });

  it("turns a trailing IIFE return into an expression statement", async () => {
    const code =
      "(function () { console.log(1); return 2; })(); var keep = 1; keep;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("(function");
    expect(result.code).toContain("console.log(1)");
  });

  it("keeps the completion value when inlining an IIFE in completion position", async () => {
    const code = "(function () { return 1; })();";
    const result = await reduceVerified(code, { original: code });

    expect(result.code).not.toContain("(function");
  });

  it("inlines a simple single-return call", async () => {
    const code = "function add(a, b) { return a + b; } var x = add(1, 2); x;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).not.toContain("add(1, 2)");
    expect(result.audit.accepted).toBeGreaterThan(0);
  });

  it("strips an overwritten primitive initializer", async () => {
    const code = 'var version_ = "jsjiami.com.v7"; version_ = 1; version_;';
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).toContain("var version_");
    expect(result.audit.accepted).toBeGreaterThan(0);
  });

  it("is deterministic and idempotent", async () => {
    const first = await reduceVerified(UNUSED_FUNCTION, {
      original: UNUSED_FUNCTION,
    });
    const second = await reduceVerified(UNUSED_FUNCTION, {
      original: UNUSED_FUNCTION,
    });

    expect(second.code).toBe(first.code);
    expect(second.audit.accepted).toBe(first.audit.accepted);

    const again = await reduceVerified(first.code, {
      original: UNUSED_FUNCTION,
    });

    expect(again.changed).toBe(false);
    expect(again.audit.accepted).toBe(0);
  });
});

const PROTOTYPE_WRITING_FUNCTION = `
function patchStringPrototype() {
  const ignored = 12345;
  String.prototype.__cj_probe = 1;
  return ignored + 6;
}
patchStringPrototype();
var keep = 1;
keep;
`;

describe("verified reduction unobservable effects", () => {
  it("refuses to stub a function whose body mutates an intrinsic prototype", async () => {
    const result = await reduceVerified(PROTOTYPE_WRITING_FUNCTION, {
      original: PROTOTYPE_WRITING_FUNCTION,
    });

    expect(result.changed).toBe(false);
    expect(result.audit.accepted).toBe(0);
    expect(result.code).toContain("String.prototype.__cj_probe = 1");
    expect(result.audit.staticRefused).toBeGreaterThan(0);
  });

  it("refuses to remove a top-level IIFE that mutates an intrinsic prototype", async () => {
    const code =
      '(function () { Object.defineProperty(String.prototype, "__cj_iife", { value: 1, configurable: true }); })(); var keep = 1; keep;';
    const result = await reduceVerified(code, { original: code });

    expect(result.code).toContain("Object.defineProperty(String.prototype");
    expect(result.audit.attempts).not.toContainEqual(
      expect.objectContaining({ kind: "remove-statement", status: "accepted" })
    );
    expect(result.audit.staticRefused).toBeGreaterThan(0);
  });

  it("refuses to unwrap a conditional prototype write without a truthiness proof", async () => {
    const code =
      "var flag = 0; var keep = 1; if (flag) String.prototype.__cj_cond = 1; keep;";
    await expectStaticRefusal(code, "if (flag)");
  });

  it("does not refuse reduction for a prototype write outside the candidate range", async () => {
    const code = UNUSED_FUNCTION.replace(
      "keep;",
      "String.prototype.__outside = 1; keep;"
    );
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).toContain("function unused() {}");
    expect(result.code).toContain("String.prototype.__outside = 1");
    expect(result.audit.staticRefused).toBe(0);
  });
});

describe("verified reduction Phase 2/3 IIFE hidden-write guards", () => {
  const HIDDEN = 'Object.defineProperty(sink, "secret", { value: 1 });';

  it.each([
    [
      "hoist-iife-initializer",
      `var sink = {};
var value = (function () {
  ${HIDDEN}
  return 7;
})();
value;`,
    ],
    [
      "hoist-iife-assignment",
      `var sink = {};
var x;
x = (function () {
  ${HIDDEN}
  return 7;
})();
x;`,
    ],
    [
      "unwrap-iife",
      `var sink = {};
(function () {
  ${HIDDEN}
})();
sink;`,
    ],
    [
      "unwrap-iife-return",
      `var sink = {};
(function () {
  ${HIDDEN}
  return 7;
})();
sink;`,
    ],
  ])(
    "statically refuses %s when its range covers a hidden write",
    async (kind, code) => {
      const result = await reduceVerified(code, { original: code });

      expect(result.changed).toBe(false);
      expect(result.audit.staticRefused).toBeGreaterThan(0);
      expect(result.code).toContain("Object.defineProperty(sink");
      expect(result.audit.attempts).not.toContainEqual(
        expect.objectContaining({ kind, status: "accepted" })
      );
    }
  );

  it("strips a primitive initializer without touching hidden writes", async () => {
    const code = `var sink = {};
var flag = 0;
flag = 1;
${HIDDEN}
console.log(flag);`;
    const candidates = collectCandidates(code);

    expect(
      candidates.some((candidate) => candidate.kind === "strip-initializer")
    ).toBe(true);

    const result = await reduceVerified(code, { original: code });

    expect(result.audit.attempts).toContainEqual(
      expect.objectContaining({ kind: "strip-initializer", status: "accepted" })
    );
    expect(result.code).toContain("Object.defineProperty(sink");
  });

  it("keeps hidden writes when inlining is accepted elsewhere", async () => {
    const code = `var sink = {};
function hidden() {
  ${HIDDEN}
}
hidden();
function add(a, b) { return a + b; }
console.log(add(1, 2));`;
    const result = await reduceVerified(code, { original: code });

    expect(result.audit.attempts).toContainEqual(
      expect.objectContaining({
        kind: "inline-simple-functions",
        status: "accepted",
      })
    );
    expect(result.code).toContain("Object.defineProperty(sink");
    expect(result.code).toContain("console.log(3)");
  });
});

describe("verified reduction hidden descriptor state", () => {
  it("refuses to stub a function that defines a non-enumerable property", async () => {
    const code = `
var sink = {};
function install() {
  Object.defineProperty(sink, "secret", { value: 42 });
  return 0;
}
install();
sink.visible = 1;
"done";
`;
    await expectStaticRefusal(code, "Object.defineProperty(sink");
  });

  it("refuses to stub a function that installs an accessor", async () => {
    const code = `
var sink = {};
function install() {
  Object.defineProperty(sink, "read", {
    get: function () {
      return 7;
    },
    configurable: true,
  });
  return 0;
}
install();
sink.visible = 1;
"done";
`;
    await expectStaticRefusal(code, "get: function");
  });

  it("refuses to stub a function that replaces an object prototype", async () => {
    const code = `
var holder = {};
function install() {
  Object.setPrototypeOf(holder, { inherited: 5 });
  return 0;
}
install();
holder.visible = 1;
"done";
`;
    await expectStaticRefusal(code, "Object.setPrototypeOf(holder");
  });

  it("still reduces when the descriptor write is enumerable", async () => {
    const code = `
var sink = {};
function install() {
  Object.defineProperty(sink, "shown", { value: 7, enumerable: true });
  return 0;
}
install();
sink.visible = 1;
"done";
`;
    const result = await reduceVerified(code, { original: code });

    expect(result.audit.staticRefused).toBe(0);
    expect(result.code).toContain("Object.defineProperty(sink");
    expect(result.audit.attempts).toContainEqual(
      expect.objectContaining({
        kind: "stub-function-body",
        status: "rejected",
        reason: "different",
      })
    );
  });
});

const CALL_BOUNDARY_HIDDEN = `
var sink = {};
function install() {
  Object.defineProperty(sink, "secret", { value: 42 });
  return 0;
}
function wrapper() {
  const ignored = install();
  return ignored + 1;
}
wrapper();
sink.visible = 1;
"done";
`;

const CALL_BOUNDARY_TRANSITIVE_HIDDEN = `
var sink = {};
function install() {
  Object.defineProperty(sink, "secret", { value: 42 });
  return 0;
}
function outer() {
  return install();
}
function wrapper() {
  const ignored = outer();
  return ignored + 1;
}
wrapper();
sink.visible = 1;
"done";
`;

describe("verified reduction call-boundary hidden effects", () => {
  it("refuses to stub a caller that reaches a hidden write through a call boundary", async () => {
    await expectStaticRefusal(
      CALL_BOUNDARY_HIDDEN,
      "const ignored = install();"
    );
  });

  it("refuses a transitive call chain to a hidden write", async () => {
    await expectStaticRefusal(
      CALL_BOUNDARY_TRANSITIVE_HIDDEN,
      "const ignored = outer();"
    );
  });

  it("does not refuse a caller that only reaches pure helpers", async () => {
    const code = `
function helper() {
  return 41;
}
function wrapper() {
  const value = helper();
  return value + 1;
}
wrapper();
var keep = 1;
keep;
`;
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).toContain("function wrapper() {}");
    expect(result.audit.staticRefused).toBe(0);
  });

  it("refuses to stub a caller that reaches a hidden write through an object method", async () => {
    const code = `
var sink = {};
var helpers = {
  install: function () {
    Object.defineProperty(sink, "secret", { value: 42 });
    return 0;
  },
};
function wrapper() {
  const ignored = helpers.install();
  return ignored + 1;
}
wrapper();
sink.visible = 1;
"done";
`;
    await expectStaticRefusal(code, "helpers.install();");
  });

  it("resolves shorthand object methods to their hidden writes", async () => {
    const code = `
var sink = {};
var helpers = {
  install() {
    Object.defineProperty(sink, "secret", { value: 42 });
    return 0;
  },
};
function wrapper() {
  const ignored = helpers.install();
  return ignored + 1;
}
wrapper();
sink.visible = 1;
"done";
`;
    await expectStaticRefusal(code, "helpers.install();");
  });

  it("does not refuse a member call to a pure method", async () => {
    const code = `
var helpers = {
  value: function () {
    return 41;
  },
};
function wrapper() {
  const result = helpers.value();
  return result + 1;
}
wrapper();
var keep = 1;
keep;
`;
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).toContain("function wrapper() {}");
    expect(result.audit.staticRefused).toBe(0);
  });
});

describe("verified reduction accessor-mediated hidden effects", () => {
  it("refuses to unwrap a conditional write that triggers a hidden setter", async () => {
    const code = `
var sink = {};
Object.defineProperty(sink, "trap", {
  set: function (value) {
    Object.defineProperty(sink, "secret", { value: value });
  },
  configurable: true,
});
var flag = 0;
if (flag) sink.trap = 1;
sink.visible = 1;
"done";
`;
    await expectStaticRefusal(code, "if (flag)");
  });

  it("refuses to stub a caller that reads a property with a hidden getter", async () => {
    const code = `
var sink = {};
Object.defineProperty(sink, "trap", {
  get: function () {
    Object.defineProperty(sink, "secret", { value: 1 });
    return 2;
  },
  configurable: true,
});
function wrapper() {
  const value = sink.trap;
  return value + 1;
}
wrapper();
sink.visible = 1;
"done";
`;
    await expectStaticRefusal(code, "const value = sink.trap;");
  });

  it("does not refuse a caller that reads a pure accessor", async () => {
    const code = `
var sink = {};
Object.defineProperty(sink, "trap", {
  get: function () {
    return 41;
  },
  configurable: true,
});
function wrapper() {
  const value = sink.trap;
  return value + 1;
}
wrapper();
sink.visible = 1;
"done";
`;
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(true);
    expect(result.code).toContain("function wrapper() {}");
    expect(result.audit.staticRefused).toBe(0);
  });

  it("refuses a caller that reads an optional member with a hidden getter", async () => {
    const code = `
var sink = {};
Object.defineProperty(sink, "trap", {
  get: function () {
    Object.defineProperty(sink, "secret", { value: 1 });
    return 2;
  },
  configurable: true,
});
function wrapper() {
  const value = sink?.trap;
  return value + 1;
}
wrapper();
sink.visible = 1;
"done";
`;
    await expectStaticRefusal(code, "const value = sink?.trap;");

    expect(stubCandidate(code, "wrapper")).toBeUndefined();
  });

  it("registers an accessor installed through an optional defineProperty call", async () => {
    const code = `
var sink = {};
Object?.defineProperty(sink, "trap", {
  get: function () {
    Object.defineProperty(sink, "secret", { value: 1 });
    return 2;
  },
  configurable: true,
});
function wrapper() {
  const value = sink.trap;
  return value + 1;
}
wrapper();
sink.visible = 1;
"done";
`;
    await expectStaticRefusal(code, "const value = sink.trap;");

    expect(stubCandidate(code, "wrapper")).toBeUndefined();
  });

  it.each([
    ["optional callee", `Object?.assign(sink, { trap: 1 });`],
    ["optional call", `Object.assign?.(sink, { trap: 1 });`],
    ["optional reflect", `Reflect?.set(sink, "trap", 1);`],
  ])(
    "refuses an optional builtin write (%s) that invokes a hidden setter",
    async (_label, write) => {
      const code = `
var sink = {};
Object.defineProperty(sink, "trap", {
  set: function (value) {
    Object.defineProperty(sink, "secret", { value: value });
  },
  configurable: true,
});
function wrapper() {
  ${write}
  const a = 1;
  const b = 2;
  const c = 3;
  return a + b + c;
}
wrapper();
sink.visible = 1;
"done";
`;
      await expectStaticRefusal(code, write);

      expect(stubCandidate(code, "wrapper")).toBeUndefined();
    }
  );

  it("registers __defineGetter__ installed through an optional member call", async () => {
    const code = `
var sink = {};
sink?.__defineGetter__("trap", function () {
  Object.defineProperty(sink, "secret", { value: 1 });
  return 2;
});
function wrapper() {
  const value = sink.trap;
  return value + 1;
}
wrapper();
sink.visible = 1;
"done";
`;
    await expectStaticRefusal(code, "const value = sink.trap;");

    expect(stubCandidate(code, "wrapper")).toBeUndefined();
  });
});

describe("verified reduction static aliases", () => {
  it("follows a simple alias to the accessor target", async () => {
    const code = `
var sink = {};
Object.defineProperty(sink, "trap", {
  set: function (value) {
    Object.defineProperty(sink, "secret", { value: value });
  },
  configurable: true,
});
var alias = sink;
var flag = 0;
if (flag) alias.trap = 1;
sink.visible = 1;
"done";
`;
    await expectStaticRefusal(code, "if (flag)");
  });

  it("resolves a descriptor held in a variable", async () => {
    const code = `
var sink = {};
var trapDescriptor = {
  set: function (value) {
    Object.defineProperty(sink, "secret", { value: value });
  },
  configurable: true,
};
Object.defineProperty(sink, "trap", trapDescriptor);
var flag = 0;
if (flag) sink.trap = 1;
sink.visible = 1;
"done";
`;
    await expectStaticRefusal(code, "if (flag)");
  });

  it("does not statically refuse an alias to a pure observable setter", async () => {
    const code = `
var sink = {};
Object.defineProperty(sink, "trap", {
  set: function (value) {
    sink.seen = value;
  },
  configurable: true,
});
var alias = sink;
var flag = 0;
if (flag) alias.trap = 1;
sink.visible = 1;
"done";
`;
    const result = await reduceVerified(code, { original: code });

    expect(result.audit.staticRefused).toBe(0);
    expect(result.code).toContain("if (flag)");
    expect(result.audit.attempts).toContainEqual(
      expect.objectContaining({
        kind: "unwrap-if-assignment",
        status: "rejected",
        reason: "different",
      })
    );
  });
});

describe("verified reduction limitations", () => {
  it("reports replay-only stub reachability for a Program-scope stub", async () => {
    const result = await reduceVerified(UNUSED_FUNCTION, {
      original: UNUSED_FUNCTION,
    });

    expect(result.audit.limitations).toContain("replay-only-stub-reachability");
  });

  it("reports unresolved hidden-effect edges reached from an accepted stub", async () => {
    const code = `
var sink = {};
var helpers = {
  install: function () {
    Object.defineProperty(sink, "secret", { value: 42 });
    return 0;
  },
  run: function () {
    return 1;
  },
};
function wrapper(api) {
  const value = api.run();
  return value + 1;
}
wrapper(helpers);
sink.visible = 1;
"done";
`;
    const result = await reduceVerified(code, { original: code });

    expect(result.audit.limitations).toContain("unresolved-hidden-effect-edge");
    expect(result.audit.limitations).toContain("replay-only-stub-reachability");
  });

  it("reports no limitations when only relocation rewrites are accepted", async () => {
    const code =
      "(function () { let x = 1; console.log(x); })(); var keep = 1; keep;";
    const result = await reduceVerified(code, { original: code });

    expect(result.audit.limitations).toEqual([]);
  });
});

describe("verified reduction statically resolvable hidden edges", () => {
  const wrapperCandidate = (code: string) =>
    collectCandidates(code).find(
      (candidate) =>
        candidate.kind === "stub-function-body" && candidate.label === "wrapper"
    );

  const readResult = `  const a = value + 1;
  const b = a + 2;
  const c = b + 3;
  return c;`;
  const writeResult = `  const a = 1;
  const b = 2;
  const c = 3;
  return a + b + c;`;

  function wrapperProgram(setup: string, body: string) {
    return `
var sink = {};
${setup ? `${setup}\n` : ""}function wrapper() {
${body}
}
wrapper();
sink.visible = 1;
"done";
`;
  }

  it("follows a function-valued call alias", async () => {
    const code = wrapperProgram(
      `function install() {
  Object.defineProperty(sink, "secret", { value: 42 });
  return 0;
}
var alias = install;`,
      `  const value = alias();
${readResult}`
    );

    expect(wrapperCandidate(code)).toBeUndefined();

    const result = await reduceVerified(code, { original: code });

    expect(result.audit.attempts).not.toContainEqual(
      expect.objectContaining({
        kind: "stub-function-body",
        label: "wrapper",
        status: "accepted",
      })
    );
  });

  it("follows a member call held in a variable", async () => {
    const code = wrapperProgram(
      `var helpers = {
  install: function () {
    Object.defineProperty(sink, "secret", { value: 42 });
    return 0;
  },
};
var install = helpers.install;`,
      `  const value = install();
${readResult}`
    );

    expect(wrapperCandidate(code)).toBeUndefined();
  });

  it("refuses an update expression that invokes a hidden setter", async () => {
    const code = wrapperProgram(
      `Object.defineProperty(sink, "trap", {
  get: function () {
    return 0;
  },
  set: function (value) {
    Object.defineProperty(sink, "secret", { value: value });
  },
  configurable: true,
});`,
      `  sink.trap++;
${writeResult}`
    );

    expect(wrapperCandidate(code)).toBeUndefined();
  });

  it("refuses a for-of write that invokes a hidden setter", async () => {
    const code = wrapperProgram(
      `Object.defineProperty(sink, "trap", {
  set: function (value) {
    Object.defineProperty(sink, "secret", { value: value });
  },
  configurable: true,
});`,
      `  for (sink.trap of [1]) {
    const value = 1;
    const a = value + 1;
    const b = a + 2;
    return b;
  }
  return 0;`
    );

    expect(wrapperCandidate(code)).toBeUndefined();
  });

  it("resolves a descriptor accessor held in a variable", async () => {
    const code = wrapperProgram(
      `var getter = function () {
  Object.defineProperty(sink, "secret", { value: 1 });
  return 2;
};
Object.defineProperty(sink, "trap", {
  get: getter,
  configurable: true,
});`,
      `  const value = sink.trap;
${readResult}`
    );

    expect(wrapperCandidate(code)).toBeUndefined();
  });

  it("resolves a descriptor accessor written as a method shorthand", async () => {
    const code = wrapperProgram(
      `Object.defineProperty(sink, "trap", {
  get() {
    Object.defineProperty(sink, "secret", { value: 1 });
    return 2;
  },
  configurable: true,
});`,
      `  const value = sink.trap;
${readResult}`
    );

    expect(wrapperCandidate(code)).toBeUndefined();
  });

  it("refuses a __proto__ replacement on an ordinary object", async () => {
    const code = wrapperProgram(
      ``,
      `  sink.__proto__ = { inherited: 1 };
${writeResult}`
    );

    expect(wrapperCandidate(code)).toBeUndefined();
  });

  it("refuses a hidden constructor invoked with new", async () => {
    const code = wrapperProgram(
      `function Hidden() {
  Object.defineProperty(sink, "secret", { value: 1 });
}`,
      `  new Hidden();
${writeResult}`
    );

    expect(wrapperCandidate(code)).toBeUndefined();
  });

  it("refuses an Object.assign write that invokes a hidden setter", async () => {
    const code = wrapperProgram(
      `Object.defineProperty(sink, "trap", {
  set: function (value) {
    Object.defineProperty(sink, "secret", { value: value });
  },
  configurable: true,
});`,
      `  Object.assign(sink, { trap: 1 });
${writeResult}`
    );

    expect(wrapperCandidate(code)).toBeUndefined();
  });

  it("refuses a Reflect.set write that invokes a hidden setter", async () => {
    const code = wrapperProgram(
      `Object.defineProperty(sink, "trap", {
  set: function (value) {
    Object.defineProperty(sink, "secret", { value: value });
  },
  configurable: true,
});`,
      `  Reflect.set(sink, "trap", 1);
${writeResult}`
    );

    expect(wrapperCandidate(code)).toBeUndefined();
  });

  it("refuses a destructuring read that invokes a hidden getter", async () => {
    const code = wrapperProgram(
      `Object.defineProperty(sink, "trap", {
  get: function () {
    Object.defineProperty(sink, "secret", { value: 1 });
    return 2;
  },
  configurable: true,
});`,
      `  const { trap } = sink;
  const a = trap + 1;
  const b = a + 2;
  const c = b + 3;
  return c;`
    );

    expect(wrapperCandidate(code)).toBeUndefined();
  });

  it("refuses a destructuring write that invokes a hidden setter", async () => {
    const code = wrapperProgram(
      `Object.defineProperty(sink, "trap", {
  set: function (value) {
    Object.defineProperty(sink, "secret", { value: value });
  },
  configurable: true,
});`,
      `  var source = { x: 1 };
  ({ x: sink.trap } = source);
  const a = 1;
  const b = 2;
  const c = 3;
  return a + b + c;`
    );

    expect(wrapperCandidate(code)).toBeUndefined();
  });

  it("refuses a for-in destructuring write that invokes a hidden setter", async () => {
    const code = wrapperProgram(
      `Object.defineProperty(sink, "trap", {
  set: function (value) {
    Object.defineProperty(sink, "secret", { value: value });
  },
  configurable: true,
});`,
      `  for ({ y: sink.trap } in { a: 1 }) {
    const a = 1;
    const b = 2;
    const c = 3;
    return a + b + c;
  }
  return 0;`
    );

    expect(wrapperCandidate(code)).toBeUndefined();
  });

  it("refuses a spread read that invokes a hidden getter", async () => {
    const code = wrapperProgram(
      `Object.defineProperty(sink, "trap", {
  get: function () {
    Object.defineProperty(sink, "secret", { value: 1 });
    return 2;
  },
  configurable: true,
});`,
      `  const copy = { ...sink };
  const a = copy.trap + 1;
  const b = a + 2;
  const c = b + 3;
  return c;`
    );

    expect(wrapperCandidate(code)).toBeUndefined();
  });

  it("does not link a computed accessor key to the identifier name", async () => {
    const code = wrapperProgram(
      `var key = "other";
var holder = {
  get [key]() {
    Object.defineProperty(sink, "secret", { value: 1 });
    return 2;
  },
};`,
      `  const value = holder.key;
${readResult}`
    );

    expect(wrapperCandidate(code)).toBeDefined();
  });

  it("does not report an unresolved edge for an unbound global call", async () => {
    const code = wrapperProgram(
      `function hidden() {
  Object.defineProperty(sink, "secret", { value: 1 });
}`,
      `  const value = parseInt("1");
${readResult}`
    );
    const result = await reduceVerified(code, { original: code });

    expect(result.audit.limitations).not.toContain(
      "unresolved-hidden-effect-edge"
    );
  });

  it("resolves a __defineGetter__ accessor", async () => {
    const code = wrapperProgram(
      `sink.__defineGetter__("trap", function () {
  Object.defineProperty(sink, "secret", { value: 1 });
  return 2;
});`,
      `  const value = sink.trap;
${readResult}`
    );

    expect(wrapperCandidate(code)).toBeUndefined();
  });

  it("resolves an accessor from Object.defineProperties", async () => {
    const code = wrapperProgram(
      `Object.defineProperties(sink, {
  trap: {
    get: function () {
      Object.defineProperty(sink, "secret", { value: 1 });
      return 2;
    },
    configurable: true,
  },
});`,
      `  const value = sink.trap;
${readResult}`
    );

    expect(wrapperCandidate(code)).toBeUndefined();
  });

  it("resolves an object-literal accessor", async () => {
    const code = wrapperProgram(
      `var holder = {
  get trap() {
    Object.defineProperty(sink, "secret", { value: 1 });
    return 2;
  },
};`,
      `  const value = holder.trap;
${readResult}`
    );

    expect(wrapperCandidate(code)).toBeUndefined();
  });

  it("refuses a defineProperty call with a dynamic key", async () => {
    const code = wrapperProgram(
      `var key = "secret";`,
      `  Object.defineProperty(sink, key, { value: 1 });
${writeResult}`
    );

    expect(wrapperCandidate(code)).toBeUndefined();
  });

  it("follows a multi-hop alias to the accessor target", async () => {
    const code = wrapperProgram(
      `var first = sink;
var second = first;
Object.defineProperty(sink, "trap", {
  get: function () {
    Object.defineProperty(sink, "secret", { value: 1 });
    return 2;
  },
  configurable: true,
});`,
      `  const value = second.trap;
${readResult}`
    );

    expect(wrapperCandidate(code)).toBeUndefined();
  });

  it("does not follow a rebound object alias", async () => {
    const code = wrapperProgram(
      `Object.defineProperty(sink, "trap", {
  get: function () {
    Object.defineProperty(sink, "secret", { value: 1 });
    return 2;
  },
  configurable: true,
});
var alias = sink;
alias = {};`,
      `  const value = alias.trap;
${readResult}`
    );

    expect(wrapperCandidate(code)).toBeDefined();
  });

  it("does not treat a custom setPrototypeOf method as the builtin", async () => {
    const code = `
var lib = {
  setPrototypeOf: function () {
    return 0;
  },
};
function wrapper() {
  lib.setPrototypeOf();
  const a = 1;
  const b = 2;
  const c = 3;
  return a + b + c;
}
wrapper();
var keep = 1;
keep;
`;

    expect(wrapperCandidate(code)).toBeDefined();
  });

  it("resolves an enumerable descriptor held in a variable", async () => {
    const code = wrapperProgram(
      ``,
      `  var descriptor = { value: 7, enumerable: true };
  Object.defineProperty(sink, "shown", descriptor);
${writeResult}`
    );

    expect(wrapperCandidate(code)).toBeDefined();
  });

  it("resolves a class instance setter accessor", async () => {
    const code = wrapperProgram(
      `class Holder {
  set trap(value) {
    Object.defineProperty(sink, "secret", { value: value });
  }
}
var holder = new Holder();`,
      `  holder.trap = 1;
${writeResult}`
    );

    expect(wrapperCandidate(code)).toBeUndefined();
  });

  it("resolves a static class getter accessor", async () => {
    const code = wrapperProgram(
      `class Holder {
  static get trap() {
    Object.defineProperty(sink, "secret", { value: 1 });
    return 2;
  }
}`,
      `  const value = Holder.trap;
${readResult}`
    );

    expect(wrapperCandidate(code)).toBeUndefined();
  });

  it("resolves a class method call", async () => {
    const code = wrapperProgram(
      `class Holder {
  install() {
    Object.defineProperty(sink, "secret", { value: 1 });
  }
}
var holder = new Holder();`,
      `  holder.install();
${writeResult}`
    );

    expect(wrapperCandidate(code)).toBeUndefined();
  });

  it("resolves a class field callable target", async () => {
    const code = wrapperProgram(
      `class Holder {
  install = () => {
    Object.defineProperty(sink, "secret", { value: 1 });
  };
}
var holder = new Holder();`,
      `  holder.install();
${writeResult}`
    );

    expect(wrapperCandidate(code)).toBeUndefined();
  });

  it("links construction to a hidden instance field initializer call", async () => {
    const code = wrapperProgram(
      `function install() {
  Object.defineProperty(sink, "secret", { value: 1 });
}
class Holder {
  field = install();
}`,
      `  var holder = new Holder();
${writeResult}`
    );

    expect(wrapperCandidate(code)).toBeUndefined();
  });

  it("links construction to hidden methods reached through this", async () => {
    const code = wrapperProgram(
      `class Holder {
  constructor() {
    this.install();
  }
  install() {
    Object.defineProperty(sink, "secret", { value: 1 });
  }
}`,
      `  var holder = new Holder();
${writeResult}`
    );

    expect(wrapperCandidate(code)).toBeUndefined();
  });

  it("does not statically refuse a class with only observable accessors", async () => {
    const code = wrapperProgram(
      `class Holder {
  set trap(value) {
    sink.seen = value;
  }
}
var holder = new Holder();`,
      `  holder.trap = 1;
${writeResult}`
    );
    const result = await reduceVerified(code, { original: code });

    expect(result.audit.staticRefused).toBe(0);
    expect(wrapperCandidate(code)).toBeDefined();
  });

  it("does not link a computed class accessor key to the identifier name", async () => {
    const code = wrapperProgram(
      `var key = "other";
class Holder {
  get [key]() {
    Object.defineProperty(sink, "secret", { value: 1 });
    return 2;
  }
}
var holder = new Holder();`,
      `  const value = holder.key;
${readResult}`
    );

    expect(wrapperCandidate(code)).toBeDefined();
  });
});

describe("verified reduction integration", () => {
  it("fails closed through restoreProgram when reduction carries limitations", async () => {
    const result = await restoreProgram(UNUSED_FUNCTION, {
      reduce: true,
      replays: 2,
    });

    expect(result.audit.status).toBe("reverted");
    expect(result.audit.status).not.toBe("verified");
    expect(result.audit.state).toBe("degraded");
    expect(result.audit.complete).toBe(false);
    expect(result.audit.verified).toBe(false);
    expect(result.audit.rejection).toMatchObject({
      code: "reduction-incomplete",
      check: "reduction",
    });
    expect(reductionOf(result)?.status).toBe("unverified");
    expect(reductionOf(result)?.accepted).toBeGreaterThan(0);
    expect(result.audit.guarantees).not.toContain("verified-reduction");
    expect(reductionOf(result)?.limitations).toContain(
      "replay-only-stub-reachability"
    );
    expect(limitationsOf(result)).toContain("replay-only-stub-reachability");
    expect(result.code).toBe(UNUSED_FUNCTION);
  });

  it("skips reduction when verification is disabled", async () => {
    const result = await restoreProgram(UNUSED_FUNCTION, {
      reduce: true,
      verify: false,
    });

    expect(reductionOf(result)?.status).toBe("skipped");
    expect(reductionOf(result)?.reason).toBe("verification-disabled");
  });

  it("never lets rebuildBundle execute input for reduction", () => {
    expect(() => rebuildBundle(UNUSED_FUNCTION, { reduce: true })).toThrow(
      /never executes input/
    );
  });
});

describe("verified reduction dynamic scope", () => {
  it("fails closed on direct eval", async () => {
    const code = "eval('var z = 1'); var x = (function () { return 1; })(); x;";
    const result = await reduceVerified(code, { original: code });

    expect(result.changed).toBe(false);
    expect(result.audit.status).toBe("skipped");
    expect(reasonOf(result)).toBe("direct-eval");
    expect(result.audit.accepted).toBe(0);
  });

  it("fails closed on with statements", async () => {
    const code = "with ({}) { var x = (function () { return 1; })(); } x;";
    const result = await reduceVerified(code, {
      original: code,
      sourceType: "script",
    });

    expect(result.changed).toBe(false);
    expect(result.audit.status).toBe("skipped");
    expect(reasonOf(result)).toBe("with-statement");
    expect(result.audit.accepted).toBe(0);
  });

  it("skips reduction through restoreProgram when direct eval is present", async () => {
    const code = "eval('1'); var x = (function () { return 1; })(); x;";
    const result = await restoreProgram(code, { reduce: true, replays: 2 });

    expect(reductionOf(result)?.status).toBe("skipped");
    expect(reductionOf(result)?.reason).toBe("direct-eval");
  });
});

describe("verified reduction audit", () => {
  it("reports a genuine fixed point as converged", async () => {
    const code = "var keep = 1; keep;";
    const result = await reduceVerified(code, { original: code });

    expect(result.audit.converged).toBe(true);
    expect(result.audit.stopReason).toBe("fixed-point");
  });

  it("does not claim convergence when the round budget is exhausted", async () => {
    const result = await reduceVerified(UNUSED_FUNCTION, {
      original: UNUSED_FUNCTION,
      reduction: { maxRounds: 1 },
    });

    expect(result.audit.accepted).toBeGreaterThan(0);
    expect(result.audit.converged).toBe(false);
    expect(result.audit.stopReason).toBe("round-budget");
  });

  it("does not claim convergence when the candidate budget is exhausted", async () => {
    const result = await reduceVerified(UNUSED_FUNCTION, {
      original: UNUSED_FUNCTION,
      reduction: { maxCandidates: 1 },
    });

    expect(result.audit.candidatesTried).toBe(1);
    expect(result.audit.converged).toBe(false);
    expect(result.audit.stopReason).toBe("candidate-budget");
  });
});
