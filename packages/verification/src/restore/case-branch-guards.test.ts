import { parse } from "@babel/parser";
import traverse from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import {
  failCase,
  parseSwitchCases,
} from "@cj/restore/transformer/control-flow/case-parser.js";
import {
  JUMP_CODES,
  JUMP_REASONS,
  resolveIndirectJump,
} from "@cj/restore/transformer/control-flow/indirect-jump.js";
import type {
  JumpFacts,
  LoopNode,
} from "@cj/restore/transformer/control-flow/indirect-jump/guards.js";
import { readStateAssignment } from "@cj/restore/transformer/control-flow/state-assignment.js";
import { switchKey } from "@cj/restore/transformer/control-flow/state-key.js";
import { describe, expect, it } from "vitest";

interface PathHolder<T extends t.Node> {
  path: NodePath<T> | null;
}

function switchPathOf(source: string) {
  const ast = parse(source, { sourceType: "script" });
  const holder: PathHolder<t.SwitchStatement> = { path: null };

  traverse(ast, {
    SwitchStatement(path) {
      holder.path = path;
      path.stop();
    },
  });

  if (!holder.path) {
    throw new Error("expected a switch statement");
  }

  return holder.path;
}

function loopPathOf(source: string) {
  const ast = parse(source, { sourceType: "script" });
  const holder: PathHolder<LoopNode> = { path: null };

  traverse(ast, {
    "WhileStatement|ForStatement"(path) {
      holder.path = path;
      path.stop();
    },
  });

  if (!holder.path) {
    throw new Error("expected a loop");
  }

  return holder.path;
}

function readBranchTarget(expression: t.Expression) {
  const assignment = readStateAssignment(expression, "state");
  const target = assignment && switchKey(assignment.value);

  return target == null
    ? failCase("unsupported-shape", "unsupported-transition")
    : {
        ok: true as const,
        value: { target, transitionNode: expression },
      };
}

function parseSwitch(source: string) {
  return parseSwitchCases(switchPathOf(source), readBranchTarget);
}

function resolveIndirect(source: string, facts: JumpFacts = {}) {
  return resolveIndirectJump(loopPathOf(source), {
    snapshotId: "case-branch-guards",
    ...facts,
  });
}

function expectParseRefusal(source: string, code: string) {
  const parsed = parseSwitch(source);

  expect(parsed).toMatchObject({
    ok: false,
    stage: "case",
    reason: "unsupported-shape",
    code,
  });
}

function expectIndirectRefusal(source: string, code: string) {
  const resolution = resolveIndirect(source);

  expect(resolution.ok).toBe(false);

  if (resolution.ok) {
    throw new Error("expected an indirect-jump refusal");
  }

  expect(resolution).toMatchObject({
    reason: JUMP_REASONS.UNSUPPORTED_STRUCTURE,
    target: null,
    evidence: {
      stage: "case",
      code,
    },
  });
}

describe("shared case-branch guard: accept", () => {
  it("keeps shared-tail and branch-local assignments parseable", () => {
    const parsed = parseSwitch(`
      function run(flag) {
        var state = 0;
        while (true) {
          switch (state) {
            case 0:
              if (flag) state = 1;
              else state = 2;
              continue;
            case 1:
              if (flag) { state = 2; continue; }
              else { state = 3; break; }
            case 2:
              return "two";
            case 3:
              return "three";
          }
        }
      }
    `);

    expect(parsed.ok).toBe(true);

    if (!parsed.ok) {
      throw new Error("expected direct switch parsing to succeed");
    }

    expect(parsed.value.list.get("n:0")).toMatchObject({
      kind: "branch",
      consequent: { target: "n:1" },
      alternate: { target: "n:2" },
    });
    expect(parsed.value.list.get("n:1")).toMatchObject({
      kind: "branch",
      consequent: { target: "n:2" },
      alternate: { target: "n:3" },
    });
  });

  it("keeps a branch transition through the indirect-jump analysis path", () => {
    const resolution = resolveIndirect(`
      function run(flag) {
        const J = [1, 2, 3];
        var state = 0;
        while (true) {
          switch (J[state]) {
            case 1:
              if (flag) state = 2;
              else state = 1;
              continue;
            case 2:
              state = 2;
              continue;
            case 3:
              return "done";
          }
        }
      }
    `);

    expect(resolution.ok).toBe(true);

    if (!resolution.ok) {
      throw new Error("expected indirect-jump analysis to succeed");
    }

    expect(resolution.target.cases.list).toEqual([
      { key: "n:1", kind: "branch", targets: ["n:3", "n:2"] },
      { key: "n:2", kind: "jump", targets: ["n:3"] },
      { key: "n:3", kind: "terminal", targets: [] },
    ]);
    expect(resolution.evidence.stage).toBe("resolved");
  });
});

describe("shared case-branch guard: refuse direct switches", () => {
  it.each([
    [
      "await",
      `
        async function run(flag) {
          var state = 0;
          while (true) {
            switch (state) {
              case 0:
                if (await Promise.resolve(flag)) state = 1;
                else state = 2;
                continue;
              case 1: return 1;
              case 2: return 2;
            }
          }
        }
      `,
    ],
    [
      "yield",
      `
        function* run(flag) {
          var state = 0;
          while (true) {
            switch (state) {
              case 0:
                if (yield flag) state = 1;
                else state = 2;
                continue;
              case 1: return 1;
              case 2: return 2;
            }
          }
        }
      `,
    ],
    [
      "dynamic import()",
      `
        async function run() {
          var state = 0;
          while (true) {
            switch (state) {
              case 0:
                if (import("./next.js")) state = 1;
                else state = 2;
                continue;
              case 1: return 1;
              case 2: return 2;
            }
          }
        }
      `,
    ],
  ])("refuses an %s condition", (_label, source) => {
    expectParseRefusal(source, "unsupported-branch");
  });

  it.each([
    [
      "labeled continue",
      `
        function run(flag) {
          var state = 0;
          outer: while (true) {
            switch (state) {
              case 0:
                if (flag) { state = 1; continue outer; }
                else { state = 2; continue; }
              case 1: return 1;
              case 2: return 2;
            }
          }
        }
      `,
    ],
    [
      "labeled break",
      `
        function run(flag) {
          var state = 0;
          outer: while (true) {
            switch (state) {
              case 0:
                if (flag) { state = 1; break outer; }
                else { state = 2; continue; }
              case 1: return 1;
              case 2: return 2;
            }
          }
        }
      `,
    ],
  ])("refuses a %s in a branch arm", (_label, source) => {
    expectParseRefusal(source, "labeled-jump");
  });
});

describe("shared case-branch guard: refuse indirect-jump cases", () => {
  it.each([
    [
      "await",
      `
        async function run(flag) {
          const J = [1, 2, 3];
          var state = 0;
          while (true) {
            switch (J[state]) {
              case 1:
                if (await Promise.resolve(flag)) state = 2;
                else state = 1;
                continue;
              case 2: state = 2; continue;
              case 3: return "done";
            }
          }
        }
      `,
    ],
    [
      "yield",
      `
        function* run(flag) {
          const J = [1, 2, 3];
          var state = 0;
          while (true) {
            switch (J[state]) {
              case 1:
                if (yield flag) state = 2;
                else state = 1;
                continue;
              case 2: state = 2; continue;
              case 3: return "done";
            }
          }
        }
      `,
    ],
    [
      "dynamic import()",
      `
        async function run() {
          const J = [1, 2, 3];
          var state = 0;
          while (true) {
            switch (J[state]) {
              case 1:
                if (import("./next.js")) state = 2;
                else state = 1;
                continue;
              case 2: state = 2; continue;
              case 3: return "done";
            }
          }
        }
      `,
    ],
  ])("refuses an %s branch condition", (_label, source) => {
    expectIndirectRefusal(source, JUMP_CODES.UNSUPPORTED_BRANCH);
  });
});
