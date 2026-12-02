import { sha256, verifyEquivalence } from "../engine/index.js";
import { assertTestHookAllowed } from "../utils/test-hooks.js";
import { rebuildBundle } from "./rebuild.js";

const FORCED_EQUIVALENCE_VALUES = new Set(["different", "unstable"]);

/**
 * 代码还原入口：无副作用重建 + 封闭运行时等价验证。
 *
 * 流程：
 * 1. `rebuildBundle()` 做固定点重建（静态契约 / 幂等 / 失败回退）；
 * 2. 在封闭运行时（默认 quickjs，固定 seed 与虚拟时钟）中分别重放原程序
 *    与还原程序；
 * 3. 两侧稳定且指纹相同才判定 `equivalent`；
 * 4. `strict`（默认）下任何失败都返回原始输入并标记 `reverted`。
 *
 * `__forceEquivalence` 是**测试专用钩子**（clean-spec §5 S5）：它把等价结论
 * 强制改写为 `different` / `unstable`，只允许在测试进程中传入；生产调用会
 * 直接抛错，避免它被当作可用的“跳过验证”开关。
 *
 * @param {string} code
 * @param {{
 *   sourceType?: "script" | "module" | "unambiguous",
 *   transforms?: object,
 *   maxPasses?: number,
 *   maxRounds?: number,
 *   strict?: boolean,
 *   verify?: boolean,
 *   replays?: number,
 *   runtime?: "quickjs" | "vm",
 *   profile?: string,
 *   seed?: number | string,
 *   clock?: object,
 *   limits?: object,
 *   filename?: string,
 *   __forceEquivalence?: "different" | "unstable",
 * }} [options]
 * @returns {Promise<{
 *   code: string,
 *   changed: boolean,
 *   audit: object,
 * }>}
 */
export async function restoreProgram(code, options = {}) {
  if (typeof code !== "string") {
    throw new TypeError("restoreProgram() expects source code as a string");
  }

  if (options.runtime && options.runtime !== "quickjs") {
    throw new Error(
      "restoreProgram() requires the quickjs runtime for a closed-runtime claim"
    );
  }

  validateTestHooks(options);

  const strict = options.strict ?? true;

  let rebuild;

  try {
    rebuild = rebuildBundle(code, options);
  } catch (error) {
    if (error instanceof SyntaxError || error?.name === "SyntaxError") {
      return rejectedInput(code, error);
    }

    throw error;
  }

  const rebuildVerified = rebuild.audit.status === "verified";
  const callerSkipped = options.verify === false;
  const moduleUnverifiable = rebuild.audit.resolvedSourceType === "module";
  const candidateDiffers = rebuild.code !== code;

  const shouldVerify =
    !callerSkipped && !moduleUnverifiable && candidateDiffers;

  let equivalence;
  let verificationError = null;

  if (shouldVerify) {
    try {
      equivalence = await verifyEquivalence(code, rebuild.code, options);
    } catch (error) {
      verificationError = error;
      equivalence = {
        status: "error",
        replays: 0,
        runtime: null,
        message: error?.message ?? String(error),
      };
    }
  } else {
    equivalence = {
      status: "skipped",
      replays: 0,
      runtime: null,
      reason:
        moduleUnverifiable && candidateDiffers
          ? "module-source-not-executable"
          : callerSkipped
            ? "verification-disabled"
            : rebuildVerified
              ? "no-candidate-changes"
              : "rebuild-not-verified",
    };
  }

  if (shouldVerify && !verificationError && options.__forceEquivalence) {
    equivalence = {
      ...equivalence,
      status: options.__forceEquivalence,
      forced: true,
    };
  }

  const behaviorVerified = callerSkipped
    ? false
    : candidateDiffers
      ? shouldVerify && equivalence.status === "equivalent"
      : true;

  let status;
  let rejection;

  if (!rebuildVerified) {
    status = strict ? "reverted" : "unverified";
    rejection = rebuild.audit.rejection;
  } else if (callerSkipped) {
    status = "unverified";
    rejection = {
      code: "verification-skipped",
      check: "equivalence",
      message: "closed-runtime verification was disabled",
    };
  } else if (behaviorVerified) {
    status = "verified";
    rejection = null;
  } else {
    status = strict ? "reverted" : "unverified";
    rejection = verificationError
      ? {
          code: "runtime-error",
          check: "equivalence",
          message: verificationError?.message ?? String(verificationError),
        }
      : {
          code: "behavior-mismatch",
          check: "equivalence",
          message: `closed-runtime equivalence is ${equivalence.status}`,
        };
  }

  const finalCode = status === "reverted" ? code : rebuild.code;

  return {
    code: finalCode,
    changed: finalCode !== code,
    audit: {
      schemaVersion: 1,
      tool: "cj-restore",
      status,
      rejection,
      inputHash: sha256(code),
      outputHash: sha256(finalCode),
      runtime: equivalence.runtime ?? null,
      equivalence,
      rebuild: rebuild.audit,
      guarantees:
        status === "verified"
          ? [
              ...rebuild.audit.guarantees,
              ...(candidateDiffers
                ? [
                    "closed-runtime-determinism",
                    "behavioral-equivalence",
                    ...(equivalence.replays >= 2 ? ["replay-stability"] : []),
                  ]
                : ["no-change-identity"]),
            ]
          : [],
      limitations: [
        ...new Set([
          ...(rebuild.audit.limitations ?? []),
          ...(shouldVerify
            ? [
                "timers-observed-within-bounded-horizon",
                "timers-beyond-horizon-not-observed",
                "function-values-opaque",
                "accessor-values-opaque",
                "non-enumerable-state-not-observed",
                "prototype-identity-not-observed",
                "array-holes-not-preserved",
                "environment-internals-not-observed",
                "deep-log-preview-truncation-unflagged",
                "log-text-ending-in-ellipsis-inconclusive",
                "non-error-throw-values-partially-observed",
                "guest-serialization-tags-spoofable",
                "symbol-identity-not-observed",
              ]
            : []),
        ]),
      ],
    },
  };
}

function validateTestHooks(options) {
  if (options.__forceEquivalence === undefined) {
    return;
  }

  assertTestHookAllowed("__forceEquivalence");

  if (!FORCED_EQUIVALENCE_VALUES.has(options.__forceEquivalence)) {
    throw new Error('__forceEquivalence must be "different" or "unstable"');
  }
}

function rejectedInput(code, error) {
  const hash = sha256(code);

  return {
    code,
    changed: false,
    audit: {
      schemaVersion: 1,
      tool: "cj-restore",
      status: "reverted",
      rejection: {
        code: "input-error",
        check: "parse",
        message: error?.message ?? String(error),
      },
      inputHash: hash,
      outputHash: hash,
      runtime: null,
      equivalence: { status: "skipped", replays: 0, runtime: null },
      rebuild: null,
      guarantees: [],
    },
  };
}
