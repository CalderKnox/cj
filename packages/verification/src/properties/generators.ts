/* oxlint-disable eslint/default-case, jsdoc-js/require-jsdoc, sonarjs/no-inconsistent-returns, anti-slop/no-known-value-widening, sonarjs/max-union-size, landmines/no-explicit-return-types -- generated domain samples are small discriminated unions rendered exhaustively; extra JSDoc on every field adds no contract value */

import { generate } from "@babel/generator";
import { stringLiteral } from "@babel/types";
import type { CollectedConstraint } from "@cj/analysis/constraints.js";
import fc from "fast-check";

/** Emit one string literal for standalone verification scripts, not HTML. */
export function stringSource(value: string) {
  return generate(stringLiteral(value)).code;
}

/** 每条性质的固定随机种子（32 位非负整数）。 */
export const PROPERTY_SEEDS = {
  observableEquivalence: 0x5e_ed01,
  handleOwnership: 0x5e_ed02,
  asyncAttribution: 0x5e_ed03,
  worktreeIdentity: 0x5e_ed04,
  truncationDeductions: 0x5e_ed05,
  publicDeductions: 0x5e_ed06,
  writeCompletion: 0x5e_ed07,
  harnessSelfTest: 0x5e_ed08,
} as const;

// ---------------------------------------------------------------------------
// 1. Observable behavior equivalence (method shorthand / member injection)
// ---------------------------------------------------------------------------

export type ObservableInjection =
  | "direct"
  | "this-method"
  | "closure"
  | "conditional"
  | "unknown-return"
  | "alias"
  | "primitive"
  | "none";

export type ObservableCallOrder =
  | "inject-then-call"
  | "call-then-inject"
  | "twice";

export interface ObservableRewriteCase {
  readonly methodKey: string;
  readonly dataKey: string;
  readonly otherKey: string;
  readonly injection: ObservableInjection;
  readonly callOrder: ObservableCallOrder;
  readonly initial: number;
  readonly flag: boolean;
  readonly primitive: number;
}

export const observableRewriteArbitrary: fc.Arbitrary<ObservableRewriteCase> =
  fc.record({
    methodKey: fc.constantFrom("m", "n", "p"),
    dataKey: fc.constantFrom("x", "y", "z"),
    otherKey: fc.constantFrom("k", "q", "r"),
    injection: fc.constantFrom(
      "direct",
      "this-method",
      "closure",
      "conditional",
      "unknown-return",
      "alias",
      "primitive",
      "none"
    ),
    callOrder: fc.constantFrom("inject-then-call", "call-then-inject", "twice"),
    initial: fc.constantFrom(0, 1, 2),
    flag: fc.boolean(),
    primitive: fc.constantFrom(0, 1, 7),
  });

function wrapObservableBody(
  order: ObservableCallOrder,
  methodKey: string,
  inject: string,
  callInjected: string
) {
  switch (order) {
    case "inject-then-call": {
      return `${inject}\n  return ${callInjected};`;
    }
    case "call-then-inject": {
      return `const first = o.${methodKey}();\n  ${inject}\n  return first + ":" + ${callInjected};`;
    }
    case "twice": {
      return `${inject}\n  return ${callInjected} + ":" + ${callInjected};`;
    }
  }
}

/** 渲染显式调用 `run()` 的源程序；成员键、注入位置与调用顺序均由输入决定。 */
export function renderObservableRewriteCase(input: ObservableRewriteCase) {
  const { methodKey, dataKey, otherKey, injection, callOrder, initial, flag } =
    input;
  const method = `function () { return this.${dataKey}; }`;
  const injected = `function () { return !!this.${methodKey}.prototype; }`;
  const setMethod = `set: function () { this.${dataKey} = ${injected}; }`;
  const objectMembers = [
    `${dataKey}: ${initial}`,
    `${otherKey}: ${initial + 1}`,
    `${methodKey}: ${method}`,
    ...(injection === "this-method" ? [setMethod] : []),
  ].join(", ");
  let body: string;

  switch (injection) {
    case "direct": {
      body = wrapObservableBody(
        callOrder,
        methodKey,
        `o.${dataKey} = ${injected};`,
        `o.${dataKey}()`
      );
      break;
    }
    case "this-method": {
      body = wrapObservableBody(
        callOrder,
        methodKey,
        "o.set();",
        `o.${dataKey}()`
      );
      break;
    }
    case "closure": {
      body = wrapObservableBody(
        callOrder,
        methodKey,
        `const inject = function () { o.${dataKey} = ${injected}; };\n  inject();`,
        `o.${dataKey}()`
      );
      break;
    }
    case "conditional": {
      if (callOrder === "call-then-inject") {
        body = `const first = o.${methodKey}();\n  if (${String(flag)}) {\n    o.${dataKey} = ${injected};\n    return first + ":" + o.${dataKey}();\n  }\n  return first;`;
      } else if (callOrder === "twice") {
        body = `if (${String(flag)}) {\n    o.${dataKey} = ${injected};\n    return o.${dataKey}() + ":" + o.${dataKey}();\n  }\n  return o.${methodKey}();`;
      } else {
        body = `if (${String(flag)}) {\n    o.${dataKey} = ${injected};\n    return o.${dataKey}();\n  }\n  return o.${methodKey}();`;
      }
      break;
    }
    case "unknown-return": {
      body = wrapObservableBody(
        callOrder,
        methodKey,
        `function make() { return ${injected}; }\n  o.${dataKey} = make();`,
        `o.${dataKey}()`
      );
      break;
    }
    case "alias": {
      body = wrapObservableBody(
        callOrder,
        methodKey,
        `const p = o;\n  p.${dataKey} = ${injected};`,
        `p.${dataKey}()`
      );
      break;
    }
    case "primitive": {
      body = wrapObservableBody(
        callOrder,
        methodKey,
        `o.${dataKey} = ${String(input.primitive)};`,
        `o.${dataKey}`
      );
      break;
    }
    case "none": {
      if (callOrder === "twice") {
        body = `return o.${methodKey}() + ":" + o.${methodKey}();`;
      } else if (callOrder === "call-then-inject") {
        body = `const first = o.${methodKey}();\n  return first;`;
      } else {
        body = `return o.${methodKey}();`;
      }
      break;
    }
  }

  return `function run() {\n  const o = { ${objectMembers} };\n  ${body}\n}`;
}

// ---------------------------------------------------------------------------
// 2. Handle ownership (source / target / backend / dispose order)
// ---------------------------------------------------------------------------

export type RuntimeBackend = "vm" | "quickjs";
export type HandleKind = "captured" | "forged-function" | "forged-object";
export type DisposePlan =
  | "none"
  | "other-only"
  | "owner-only"
  | "owner-then-other"
  | "other-then-owner";
export type InvocationTarget = "none" | "owner" | "other";

export interface HandleOwnershipCase {
  readonly ownerBackend: RuntimeBackend;
  readonly otherBackend: RuntimeBackend;
  readonly handleKind: HandleKind;
  readonly firstTarget: Exclude<InvocationTarget, "none">;
  readonly disposePlan: DisposePlan;
  readonly afterDisposeTarget: InvocationTarget;
}

export const handleOwnershipArbitrary: fc.Arbitrary<HandleOwnershipCase> =
  fc.record({
    ownerBackend: fc.constantFrom("vm", "quickjs"),
    otherBackend: fc.constantFrom("vm", "quickjs"),
    handleKind: fc.constantFrom("captured", "forged-function", "forged-object"),
    firstTarget: fc.constantFrom("other", "owner"),
    disposePlan: fc.constantFrom(
      "none",
      "other-only",
      "owner-only",
      "owner-then-other",
      "other-then-owner"
    ),
    afterDisposeTarget: fc.constantFrom("none", "owner", "other"),
  });

// ---------------------------------------------------------------------------
// 3. Async attribution stability (QuickJS rejection identity)
// ---------------------------------------------------------------------------

export type AsyncAttributionKind =
  | "mutate-before-catch"
  | "catch-then-mutate"
  | "same-message-other-promise"
  | "same-message-both-caught"
  | "different-message-one-caught"
  | "multiple-unhandled"
  | "single-unhandled";

export interface AsyncAttributionCase {
  readonly kind: AsyncAttributionKind;
  readonly messageA: string;
  readonly messageB: string;
  readonly catchWhich: "first" | "second";
  readonly count: number;
}

function distinctMessagePair(messageA: string, messageB: string) {
  if (messageA !== messageB) {
    return messageB;
  }

  return messageA === "a" ? "b" : "a";
}

export const asyncAttributionArbitrary: fc.Arbitrary<AsyncAttributionCase> = fc
  .record({
    kind: fc.constantFrom(
      "mutate-before-catch",
      "catch-then-mutate",
      "same-message-other-promise",
      "same-message-both-caught",
      "different-message-one-caught",
      "multiple-unhandled",
      "single-unhandled"
    ),
    messageA: fc.constantFrom("a", "b", "c"),
    messageB: fc.constantFrom("b", "c", "a"),
    catchWhich: fc.constantFrom("first", "second"),
    count: fc.integer({ min: 2, max: 3 }),
  })
  .map((input) =>
    input.kind === "different-message-one-caught"
      ? {
          ...input,
          messageB: distinctMessagePair(input.messageA, input.messageB),
        }
      : input
  );

export interface AsyncAttributionExpectation {
  readonly mode: "clean" | "visible";
  readonly message?: string;
  readonly requireTruncated?: boolean;
  readonly forbidTruncated?: boolean;
}

/** 渲染 QuickJS 异步归因样例，并给出计划要求的可观察预期。 */
export function renderAsyncAttributionCase(input: AsyncAttributionCase): {
  readonly source: string;
  readonly expectation: AsyncAttributionExpectation;
} {
  const { kind, messageA, messageB, catchWhich, count } = input;
  const a = stringSource(messageA);
  const b = stringSource(messageB);
  const firstCatch = catchWhich === "first";

  switch (kind) {
    case "mutate-before-catch": {
      return {
        source: `let e = Error(${a}); let p = Promise.reject(e); e.message = ${b}; p.catch(() => {}); 0;`,
        expectation: { mode: "clean", forbidTruncated: true },
      };
    }
    case "catch-then-mutate": {
      return {
        source: `let e = Error(${a}); let p = Promise.reject(e); p.catch(() => {}); e.message = ${b}; 0;`,
        expectation: { mode: "clean", forbidTruncated: true },
      };
    }
    case "same-message-other-promise": {
      return {
        source: `let p1 = Promise.reject(Error(${a})); let p2 = Promise.reject(Error(${a})); ${firstCatch ? "p1" : "p2"}.catch(() => {}); 0;`,
        expectation: { mode: "visible", message: messageA },
      };
    }
    case "same-message-both-caught": {
      return {
        source: `let p1 = Promise.reject(Error(${a})); let p2 = Promise.reject(Error(${a})); p1.catch(() => {}); p2.catch(() => {}); 0;`,
        expectation: { mode: "clean" },
      };
    }
    case "different-message-one-caught": {
      return {
        source: `let p1 = Promise.reject(Error(${a})); let p2 = Promise.reject(Error(${b})); ${firstCatch ? "p1" : "p2"}.catch(() => {}); 0;`,
        expectation: {
          mode: "visible",
          message: firstCatch ? messageB : messageA,
        },
      };
    }
    case "multiple-unhandled": {
      const rejections = [
        `Promise.reject(Error(${a}));`,
        ...Array.from(
          { length: Math.max(1, count - 1) },
          () => `Promise.reject(Error(${b}));`
        ),
      ].join(" ");

      return {
        source: `${rejections} 0;`,
        expectation: {
          mode: "visible",
          message: messageA,
          requireTruncated: true,
        },
      };
    }
    case "single-unhandled": {
      return {
        source: `Promise.reject(Error(${a})); 0;`,
        expectation: {
          mode: "visible",
          message: messageA,
          requireTruncated: true,
        },
      };
    }
  }
}

// ---------------------------------------------------------------------------
// 4. Worktree identity (entry types, link text, file bytes)
// ---------------------------------------------------------------------------

export type WorktreeContentMode =
  | "legacy-collision"
  | "literal"
  | "empty"
  | "multiline";

export interface WorktreeIdentityCase {
  readonly pathName: string;
  readonly linkText: string;
  readonly contentMode: WorktreeContentMode;
  readonly literalContent: string;
  readonly initialKind: "file" | "symlink";
  readonly swapKind: boolean;
  readonly outsideTarget: boolean;
}

export const worktreeIdentityArbitrary: fc.Arbitrary<WorktreeIdentityCase> =
  fc.record({
    pathName: fc.constantFrom("entry.js", "nested/entry.js", "a.js"),
    linkText: fc.constantFrom("x", "target.js", "symlink:y", "link-name"),
    contentMode: fc.constantFrom(
      "legacy-collision",
      "literal",
      "empty",
      "multiline"
    ),
    literalContent: fc.constantFrom("data", "0", "abc"),
    initialKind: fc.constantFrom("file", "symlink"),
    swapKind: fc.boolean(),
    outsideTarget: fc.boolean(),
  });

export function worktreeFileContent(
  input: WorktreeIdentityCase,
  effectiveLinkText: string
) {
  switch (input.contentMode) {
    case "legacy-collision": {
      return `symlink:${effectiveLinkText}`;
    }
    case "literal": {
      return input.literalContent;
    }
    case "empty": {
      return "";
    }
    case "multiline": {
      return `${input.literalContent}\nline2\n`;
    }
  }
}

// ---------------------------------------------------------------------------
// 5. Conservative deductions under truncation
// ---------------------------------------------------------------------------

export type UnknownPosition = "none" | "before" | "after" | "middle";

export interface ConstraintObservationCase {
  readonly values: readonly number[];
  readonly unknownPosition: UnknownPosition;
  readonly collectionTruncated: boolean;
  readonly maxDeductions: number;
}

export const constraintObservationArbitrary: fc.Arbitrary<ConstraintObservationCase> =
  fc.record({
    values: fc.array(fc.constantFrom(0, 1, 2), {
      minLength: 1,
      maxLength: 3,
    }),
    unknownPosition: fc.constantFrom("none", "before", "after", "middle"),
    collectionTruncated: fc.boolean(),
    maxDeductions: fc.integer({ min: 1, max: 3 }),
  });

function xSymbol() {
  return {
    kind: "symbol" as const,
    id: "b:x",
    name: "x",
    bindingKey: "x",
  };
}

/** 把生成的观察序列转换为同一绑定上的抽象约束（可含 unknown 观察）。 */
export function constraintObservationsFor(
  input: ConstraintObservationCase
): CollectedConstraint[] {
  const observations: CollectedConstraint[] = input.values.map(
    (value, index) => ({
      id: `c${String(index)}`,
      source: "abstract",
      definite: false,
      cfgId: 0,
      pathId: null,
      nodeId: index + 1,
      kind: "eq",
      left: xSymbol(),
      right: { kind: "constant", value },
      text: `x == ${String(value)}`,
    })
  );
  const unknown: CollectedConstraint = {
    id: "u0",
    source: "abstract",
    definite: false,
    cfgId: 0,
    pathId: null,
    nodeId: 99,
    kind: "unknown",
    left: xSymbol(),
    text: "x is unknown",
  };

  switch (input.unknownPosition) {
    case "none": {
      break;
    }
    case "before": {
      observations.unshift(unknown);
      break;
    }
    case "after": {
      observations.push(unknown);
      break;
    }
    case "middle": {
      observations.splice(Math.floor(observations.length / 2), 0, unknown);
      break;
    }
  }

  return observations;
}

export type DeductionProgramKind = "const" | "reassign" | "conditional";

export interface PublicDeductionCase {
  readonly programKind: DeductionProgramKind;
  readonly variable: string;
  readonly constant: number;
  readonly secondConstant: number;
  readonly maxConstraints: number;
  readonly maxDeductions: number;
}

export const publicDeductionArbitrary: fc.Arbitrary<PublicDeductionCase> =
  fc.record({
    programKind: fc.constantFrom("const", "reassign", "conditional"),
    variable: fc.constantFrom("x", "answer", "value"),
    constant: fc.integer({ min: 0, max: 4 }),
    secondConstant: fc.integer({ min: 0, max: 4 }),
    maxConstraints: fc.constantFrom(1, 2, 3, 4, 8, 64),
    maxDeductions: fc.constantFrom(1, 2, 4, 1000),
  });

/** 渲染公开 investigate() 报告使用的恒值 / 重赋值 / 条件程序。 */
export function renderPublicDeductionCase(input: PublicDeductionCase) {
  const { programKind, variable, constant, secondConstant } = input;

  switch (programKind) {
    case "const": {
      return `function f() { const ${variable} = ${String(constant)}; return ${variable}; }`;
    }
    case "reassign": {
      return `function f() { let ${variable} = ${String(constant)}; ${variable} = ${String(secondConstant)}; return ${variable}; }`;
    }
    case "conditional": {
      return `function f(flag) { let ${variable} = ${String(constant)}; if (flag) { ${variable} = ${String(secondConstant)}; } return ${variable}; }`;
    }
  }
}

// ---------------------------------------------------------------------------
// 6. Write completion by protocol
// ---------------------------------------------------------------------------

export type WriteFamily =
  | "explicit-sync"
  | "explicit-promise"
  | "explicit-callback"
  | "legacy-sync"
  | "legacy-promise"
  | "legacy-callback"
  | "legacy-event-error";

export type WriteArity = "one" | "rest" | "two" | "three";
export type WriteOutcome =
  | "success"
  | "throw"
  | "reject"
  | "callback-error"
  | "event-error";
export type ArrivalTiming = "sync" | "microtask" | "timer";

export interface WriteCompletionCase {
  readonly family: WriteFamily;
  readonly arity: WriteArity;
  readonly outcome: WriteOutcome;
  readonly timing: ArrivalTiming;
  readonly withAudit: boolean;
  readonly preexistingAudit: boolean;
  readonly returnValue: "true" | "undefined";
}

export const writeCompletionArbitrary: fc.Arbitrary<WriteCompletionCase> =
  fc.record({
    family: fc.constantFrom(
      "explicit-sync",
      "explicit-promise",
      "explicit-callback",
      "legacy-sync",
      "legacy-promise",
      "legacy-callback",
      "legacy-event-error"
    ),
    arity: fc.constantFrom("rest", "one", "two", "three"),
    outcome: fc.constantFrom(
      "success",
      "throw",
      "reject",
      "callback-error",
      "event-error"
    ),
    timing: fc.constantFrom("sync", "microtask", "timer"),
    withAudit: fc.boolean(),
    preexistingAudit: fc.boolean(),
    returnValue: fc.constantFrom("true", "undefined"),
  });

export type WriteWriterKind = "sync" | "promise" | "callback" | "event-error";

export interface RenderedWriteCase {
  readonly input: WriteCompletionCase;
  readonly protocol: "sync" | "promise" | "callback" | undefined;
  readonly writerKind: WriteWriterKind;
  readonly arity: WriteArity;
  readonly outcome: WriteOutcome;
  readonly timing: ArrivalTiming;
  readonly returnValue: boolean | undefined;
  readonly withAudit: boolean;
  readonly preexistingAudit: boolean;
}

/**
 * 把生成的协议维度收敛为可执行且语义明确的场景：
 * - 显式协议按声明分派（sync / promise / callback）；
 * - 未声明协议只覆盖既有明确形状（单参数同步、Promise、2/3/rest 回调、
 *   事件流异步错误），不把同步 rest 歧义当作契约。
 */
export function renderWriteCompletionCase(
  input: WriteCompletionCase
): RenderedWriteCase {
  const { family, outcome, timing, withAudit, preexistingAudit } = input;
  const returnValue = input.returnValue === "true" ? true : undefined;
  let protocol: RenderedWriteCase["protocol"];
  let writerKind: WriteWriterKind;
  let arity = input.arity;
  let effectiveOutcome = outcome;
  let effectiveTiming = timing;

  switch (family) {
    case "explicit-sync": {
      protocol = "sync";
      writerKind = "sync";
      effectiveOutcome = outcome === "throw" ? "throw" : "success";
      effectiveTiming = "sync";
      break;
    }
    case "explicit-promise": {
      protocol = "promise";
      writerKind = "promise";
      effectiveOutcome =
        outcome === "reject"
          ? "reject"
          : outcome === "throw"
            ? "throw"
            : "success";
      break;
    }
    case "explicit-callback": {
      protocol = "callback";
      writerKind = "callback";
      arity = arity === "one" ? "two" : arity;
      effectiveOutcome =
        outcome === "callback-error"
          ? "callback-error"
          : outcome === "throw"
            ? "throw"
            : "success";
      break;
    }
    case "legacy-sync": {
      protocol = undefined;
      writerKind = "sync";
      arity = "one";
      effectiveOutcome = outcome === "throw" ? "throw" : "success";
      effectiveTiming = "sync";
      break;
    }
    case "legacy-promise": {
      protocol = undefined;
      writerKind = "promise";
      effectiveOutcome =
        outcome === "reject"
          ? "reject"
          : outcome === "throw"
            ? "throw"
            : "success";
      break;
    }
    case "legacy-callback": {
      protocol = undefined;
      writerKind = "callback";
      arity = arity === "one" ? "two" : arity;
      effectiveOutcome =
        outcome === "callback-error"
          ? "callback-error"
          : outcome === "throw"
            ? "throw"
            : "success";
      break;
    }
    case "legacy-event-error": {
      protocol = undefined;
      writerKind = "event-error";
      arity = "one";
      effectiveOutcome = "event-error";
      effectiveTiming = "microtask";
      break;
    }
  }

  return {
    input,
    protocol,
    writerKind,
    arity,
    outcome: effectiveOutcome,
    timing: effectiveTiming,
    returnValue,
    withAudit,
    preexistingAudit: withAudit && preexistingAudit,
  };
}
