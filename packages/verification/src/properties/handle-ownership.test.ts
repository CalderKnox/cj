import { createSandbox } from "@cj/engine";
import type { EngineHandle } from "@cj/engine/runtime/contracts.js";
import { describe, it } from "vitest";

import { handleOwnershipArbitrary, PROPERTY_SEEDS } from "./generators.js";
import type { HandleOwnershipCase } from "./generators.js";
import { propertyRequire, runProperty } from "./harness.js";

const LIMITS = { timeoutMs: 500 };

type Sandbox = Awaited<ReturnType<typeof createSandbox>>;

function numericValueOf(sandbox: Sandbox) {
  const observation = sandbox.evaluate("globalThis.__cj_invocations");
  const value = observation.value;

  return typeof value === "number" ? value : 0;
}

async function disposeOnce(state: { disposed: boolean }, sandbox: Sandbox) {
  if (state.disposed) {
    return;
  }

  state.disposed = true;
  await sandbox.dispose();
}

async function checkOwnershipCase(input: HandleOwnershipCase) {
  const owner = await createSandbox({
    runtime: input.ownerBackend,
    limits: LIMITS,
  });
  const ownerState = { disposed: false };
  const otherState = { disposed: false };
  let other: Sandbox | null = null;

  try {
    const otherSandbox = await createSandbox({
      runtime: input.otherBackend,
      limits: LIMITS,
    });

    other = otherSandbox;
    owner.evaluate(
      "globalThis.__cj_invocations = 0; globalThis.__cj_probe = function () { globalThis.__cj_invocations += 1; return 7; }; 0"
    );
    const hostState = { calls: 0 };
    const forgedFunction = () => {
      hostState.calls += 1;
      return 11;
    };
    let handle: EngineHandle;

    if (input.handleKind === "captured") {
      handle = owner.captureGlobal("__cj_probe");
    } else if (input.handleKind === "forged-function") {
      const forgedFunctionHandle: EngineHandle = Object.assign(forgedFunction, {
        __engineHandleBrand: undefined,
      });

      handle = forgedFunctionHandle;
    } else {
      const forgedObjectHandle: EngineHandle = {};

      handle = forgedObjectHandle;
    }

    const assertInvocation = (
      phase: string,
      target: "owner" | "other",
      expectedSuccess: boolean
    ) => {
      const sandbox = target === "owner" ? owner : otherSandbox;
      const ownerBefore = numericValueOf(owner);
      const hostBefore = hostState.calls;
      const result = sandbox.invokeCaptured(handle);
      const ownerAfter = numericValueOf(owner);
      const hostAfter = hostState.calls;
      const label = `${phase} target=${target} ${JSON.stringify(input)}`;

      if (expectedSuccess) {
        propertyRequire(
          result.ok === true,
          `${label}: expected success, got ${JSON.stringify(result)}`
        );
        propertyRequire(
          result.value === 7,
          `${label}: expected value 7, got ${JSON.stringify(result.value)}`
        );
        propertyRequire(
          ownerAfter === ownerBefore + 1,
          `${label}: expected owner side effect ${String(ownerBefore + 1)}, got ${String(ownerAfter)}`
        );
        propertyRequire(
          hostAfter === hostBefore,
          `${label}: host function must not run, calls ${String(hostBefore)} -> ${String(hostAfter)}`
        );
        return;
      }

      propertyRequire(
        result.ok === false,
        `${label}: expected refusal, got ${JSON.stringify(result)}`
      );
      propertyRequire(
        ownerAfter === ownerBefore,
        `${label}: refusal must not run guest function, invocations ${String(ownerBefore)} -> ${String(ownerAfter)}`
      );
      propertyRequire(
        hostAfter === hostBefore,
        `${label}: refusal must not run host function, calls ${String(hostBefore)} -> ${String(hostAfter)}`
      );
      propertyRequire(
        result.value === undefined,
        `${label}: refusal must not leak a value, got ${JSON.stringify(result.value)}`
      );
      propertyRequire(
        result.error !== null && result.error !== undefined,
        `${label}: refusal must carry an explicit error, got ${JSON.stringify(result)}`
      );
      // Every refusal (live or disposed, vm or quickjs) is an incomplete
      // observation and must fail closed with truncated=true.
      propertyRequire(
        result.truncated === true,
        `${label}: refusal must fail closed with truncated=true, got ${JSON.stringify(result)}`
      );
    };

    assertInvocation(
      "before-dispose",
      input.firstTarget,
      input.handleKind === "captured" && input.firstTarget === "owner"
    );

    switch (input.disposePlan) {
      case "none": {
        break;
      }
      case "other-only": {
        await disposeOnce(otherState, otherSandbox);
        break;
      }
      case "owner-only": {
        await disposeOnce(ownerState, owner);
        break;
      }
      case "owner-then-other": {
        await disposeOnce(ownerState, owner);
        await disposeOnce(otherState, otherSandbox);
        break;
      }
      case "other-then-owner": {
        await disposeOnce(otherState, otherSandbox);
        await disposeOnce(ownerState, owner);
        break;
      }
      default: {
        throw new Error(`unhandled dispose plan: ${String(input.disposePlan)}`);
      }
    }

    if (input.afterDisposeTarget !== "none") {
      const target = input.afterDisposeTarget;
      const targetDisposed =
        target === "owner" ? ownerState.disposed : otherState.disposed;
      const expectedSuccess =
        input.handleKind === "captured" &&
        target === "owner" &&
        !targetDisposed;

      assertInvocation("after-dispose", target, expectedSuccess);
    }
  } finally {
    await disposeOnce(ownerState, owner);

    if (other !== null) {
      await disposeOnce(otherState, other);
    }
  }
}

describe("property: handle ownership", () => {
  it("allows only live owning instances to invoke captured handles", async () => {
    await runProperty({
      name: "handle-ownership",
      seed: PROPERTY_SEEDS.handleOwnership,
      arbitrary: handleOwnershipArbitrary,
      sampleTimeoutMs: 4_000,
      totalBudgetMs: 90_000,
      predicate: checkOwnershipCase,
    });
  }, 120_000);
});
