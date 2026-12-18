import type { TargetedMutation } from "./harness.js";

/**
 * WP11 first batch of non-equivalent targeted mutations.
 *
 * Each entry edits production / ontology enforcement code in the isolated
 * temporary workspace only and names the exact regression assertion that must
 * fail. Expected messages are pinned so build, transform or unrelated failures
 * cannot be mistaken for detection.
 */
export const TARGETED_MUTATIONS: readonly TargetedMutation[] = [
  {
    id: "wp01-allow-unknown-member-assignment",
    description:
      "Allow unknown member assignment on object bindings (WP01 identity observation)",
    files: [
      "packages/restore/src/transformer/syntax/es6/shorthand-properties.ts",
    ],
    edits: [
      {
        file: "packages/restore/src/transformer/syntax/es6/shorthand-properties.ts",
        find: `      if (
        usePath.node.operator === "=" &&
        isStaticPrimitiveAssignmentValue(usePath.node.right, usePath)
      ) {
        continue;
      }`,
        replace: `      if (usePath.node.operator === "=") {
        continue;
      }`,
      },
    ],
    targetedTests: ["packages/verification/src/restore/es6-syntax.test.ts"],
    expectedFailure: {
      file: "packages/verification/src/restore/es6-syntax.test.ts",
      testName: /refuses member assignment injects an unknown call result/,
      message: /expected 0 to be greater than 0/,
    },
    rationale:
      "WP01 refuses member assignments whose right-hand side is not a statically proven primitive so method shorthand conversion cannot expose a function identity; allowing every simple assignment must fail the identity observation refusal.",
  },
  {
    id: "wp02-remove-captured-handle-ownership",
    description:
      "Remove captured handle ownership validation for QuickJS and vm (WP02 cross-instance invocation)",
    files: [
      "packages/engine/src/runtime/quickjs.ts",
      "packages/engine/src/runtime/vm.ts",
    ],
    edits: [
      {
        file: "packages/engine/src/runtime/quickjs.ts",
        find: `function ownedQuickJSHandle(session: QuickJSSession, handle: EngineHandle) {
  if (typeof handle !== "object" || handle === null) {
    return null;
  }
  // SAFETY: EngineHandle is opaque; object handles returned to callers are
  // JSValueHandles validated by VM identity, disposal, and capture ownership.
  const candidate = handle as JSValueHandle;
  // Check WeakSet membership first so hostile getters / Proxy traps on forged
  // objects are never consulted.
  if (!session.ownedHandles.has(candidate)) {
    return null;
  }
  if (candidate.vm !== session.vm || candidate.disposed) {
    return null;
  }
  return candidate;
}`,
        replace: `function ownedQuickJSHandle(session: QuickJSSession, handle: EngineHandle) {
  void session;
  if (typeof handle !== "object" || handle === null) {
    return null;
  }
  return handle as JSValueHandle;
}`,
      },
      {
        file: "packages/engine/src/runtime/vm.ts",
        find: `function ownedGuestFunction(session: VmSession, handle: EngineHandle) {
  if (typeof handle !== "function") {
    return null;
  }
  // SAFETY: the typeof guard above establishes a callable guest function.
  const fn = handle as GuestFunction;
  return session.ownedHandles.has(fn) ? fn : null;
}`,
        replace: `function ownedGuestFunction(session: VmSession, handle: EngineHandle) {
  void session;
  if (typeof handle !== "function") {
    return null;
  }
  // SAFETY: the typeof guard above establishes a callable guest function.
  return handle as GuestFunction;
}`,
      },
    ],
    targetedTests: ["packages/verification/src/wave6-engine-runtime.test.ts"],
    expectedFailure: {
      file: "packages/verification/src/wave6-engine-runtime.test.ts",
      testName: /refuses live foreign handles without executing them/,
      message: /expected true to be false|invalid/,
    },
    rationale:
      "WP02 records capture ownership in a private WeakSet and refuses live foreign / cross-instance handles before execution; removing those checks must fail the shared vm/quickjs contract with unchanged side-effect counters.",
  },
  {
    id: "wp03-match-rejections-by-message",
    description:
      "Match handled rejections by error message instead of Promise identity (WP03 renamed error / same-message other Promise)",
    files: [
      "packages/engine/src/runtime/quickjs.ts",
      "packages/engine/src/runtime/quickjs-async.ts",
    ],
    edits: [
      {
        file: "packages/engine/src/runtime/quickjs.ts",
        find: `        if (isHandled) {
          clearHandledQuickJSAsyncError(
            state,
            readQuickJSPromiseIdentity(promise)
          );
          return;
        }`,
        replace: `        if (isHandled) {
          let describedHandled: DescribedThrown | null = null;
          try {
            describedHandled = describeHandle(reason, limits.maxStringLength);
          } catch (describeError) {
            void describeError;
          }
          clearHandledQuickJSAsyncError(
            state,
            readQuickJSPromiseIdentity(promise),
            describedHandled?.message ?? null
          );
          return;
        }`,
      },
      {
        file: "packages/engine/src/runtime/quickjs-async.ts",
        find: `export function clearHandledQuickJSAsyncError(
  state: QuickJSAsyncState,
  promiseIdentity: number | null
) {`,
        replace: `export function clearHandledQuickJSAsyncError(
  state: QuickJSAsyncState,
  promiseIdentity: number | null,
  message: string | null = null
) {`,
      },
      {
        file: "packages/engine/src/runtime/quickjs-async.ts",
        find: `  const index = state.pendingErrors.findIndex(
    (entry) =>
      entry.promise !== null && entry.promise.identity === promiseIdentity
  );`,
        replace: `  const index = state.pendingErrors.findIndex(
    (entry) =>
      message !== null && entry.description.message === message
  );`,
      },
    ],
    targetedTests: [
      "packages/verification/src/wave8-engine-quickjs-vm.test.ts",
    ],
    expectedFailure: {
      file: "packages/verification/src/wave8-engine-quickjs-vm.test.ts",
      testName:
        /clears a handled rejection by promise identity after its message mutates/,
      message: /expected \{ name: 'Error', message: 'a'/,
    },
    rationale:
      "WP03 attributes handled notifications strictly by Promise handle identity and treats descriptions as diagnostic only; matching by message must fail the renamed-reason clearing regression. The same-message other-Promise fixture remains observationally identical when both pending descriptions match, so the renamed-error case is the discriminating assertion.",
  },
  {
    id: "wp04-delete-worktree-digest-entry-kind",
    description:
      "Delete worktree digest entry kind and restore legacy symlink: prefix hashing (WP04 same-path file/symlink swap)",
    files: ["packages/verification/src/vv/harness/environment.ts"],
    edits: [
      {
        file: "packages/verification/src/vv/harness/environment.ts",
        find: `        const entry: WorktreeEntry = {
          path: relative,
          kind: "symlink",
          hash: sha256Bytes(Buffer.from(link, "utf-8")),
        };`,
        replace: `        const entry: WorktreeEntry = {
          path: relative,
          hash: sha256Bytes(Buffer.from(\`symlink:\${link}\`, "utf-8")),
        };`,
      },
      {
        file: "packages/verification/src/vv/harness/environment.ts",
        find: `      const entry: WorktreeEntry = {
        path: relative,
        kind: "file",
        hash: sha256Bytes(content),
      };`,
        replace: `      const entry: WorktreeEntry = {
        path: relative,
        hash: sha256Bytes(content),
      };`,
      },
      {
        file: "packages/verification/src/vv/harness/environment.ts",
        find: `  const entry: WorktreeEntry = {
    path: relative,
    kind: "issue",
    hash: null,
    reason,
  };`,
        replace: `  const entry: WorktreeEntry = {
    path: relative,
    hash: null,
    reason,
  };`,
      },
    ],
    targetedTests: [
      "packages/verification/src/wave8-vv-harness-residual.test.ts",
    ],
    expectedFailure: {
      file: "packages/verification/src/wave8-vv-harness-residual.test.ts",
      testName: /distinguishes a file containing symlink:x from a symlink to x/,
      message: /expected .* not to be/,
    },
    rationale:
      "WP04 binds each digest entry to its file type and hashes leaf symlinks by raw link text. Existing same-path swap fixtures specifically exercise the legacy `symlink:` prefix collision, so deleting the kind field alone remains distinct from raw link text; the mutation removes the kind field and restores the legacy prefix to reproduce the pre-WP04 ambiguity.",
  },
  {
    id: "wp05-continue-deductions-after-truncation",
    description:
      "Continue global deductions after collection truncation (WP05 missing observation)",
    files: ["packages/analysis/src/constraints.ts"],
    edits: [
      {
        file: "packages/analysis/src/constraints.ts",
        find: `  if (!collectionTruncated) {
    for (const key of [...globalFacts.keys()].sort(compareText)) {`,
        replace: `  if (collectionTruncated || !collectionTruncated) {
    for (const key of [...globalFacts.keys()].sort(compareText)) {`,
      },
    ],
    targetedTests: [
      "packages/verification/src/analysis/constraints-completeness.test.ts",
    ],
    expectedFailure: {
      file: "packages/verification/src/analysis/constraints-completeness.test.ts",
      testName:
        /refuses every global deduction when collection is truncated while retaining evidence/,
      message: /expected .* to deeply equal \[\]|deeply equal/,
    },
    rationale:
      "WP05 fails closed on incomplete collection because a missing observation can contradict any global deduction; removing the guard must make the truncated deduction refusal fail.",
  },
  {
    id: "wp06-allow-multiple-default-commands",
    description:
      "Allow multiple default commands in the ontology uniqueness invariant (WP08 default mode uniqueness)",
    files: ["ontology/shapes/cj-invariants.sparql"],
    edits: [
      {
        file: "ontology/shapes/cj-invariants.sparql",
        find: "  FILTER (?defaults = 1)",
        replace: "  FILTER (?defaults >= 1)",
      },
    ],
    targetedTests: ["packages/verification/src/ontology-facts.test.ts"],
    expectedFailure: {
      file: "packages/verification/src/ontology-facts.test.ts",
      testName:
        /keeps the Command defaultMode SHACL constraints and uniqueness invariant/,
      message: /expected .* to match|to match/,
    },
    rationale:
      "WP08 enforces exactly one default CLI command through INV-14 and the CommandShape defaultMode constraints; relaxing the invariant to accept one or more defaults must fail the ontology regression test.",
  },
];
