import type {
  AnalysisError,
  ConcolicResult,
  DynamicObservations,
  ProgramCFGResult,
  ResolvedAnalysisBudgets,
} from "./analysis-types.js";
import { executeConcolically } from "./symbolic-concolic.js";

type ConcolicSafeRunner = <T>(
  analysis: string,
  errors: AnalysisError[],
  fn: () => T
) => T | null;

/**
 * 用观察到的具体输入运行 concolic 路径预测。
 *
 * 只对显式提供了输入的 Program / 函数运行；没有输入时不产生证据，避免把
 * “没有具体值”误当作“已经验证”。
 */
export function runConcolicAnalyses(
  programCFG: ProgramCFGResult,
  observations: DynamicObservations | null,
  budgets: ResolvedAnalysisBudgets,
  errors: AnalysisError[],
  runSafely: ConcolicSafeRunner
) {
  const results = new Map<number, ConcolicResult>();
  const inputs = observations?.inputs;

  if (!inputs) {
    return results;
  }

  if (Object.keys(inputs.globals ?? {}).length > 0) {
    const result = runSafely("concolic", errors, () =>
      executeConcolically(programCFG.program, {
        inputs: { globals: inputs.globals },
        budgets,
      })
    );

    if (result) {
      results.set(programCFG.program.id, result);
    }
  }

  for (const cfg of programCFG.functions) {
    if (cfg.kind !== "function") {
      continue;
    }

    const entry =
      ownFunctionInput(inputs.functions, cfg.id) ??
      (cfg.name ? ownFunctionInput(inputs.functions, cfg.name) : undefined);

    if (!entry) {
      continue;
    }

    const args = Array.isArray(entry)
      ? entry
      : typeof entry === "object" && entry !== null
        ? Object.hasOwn(entry, "args")
          ? Reflect.get(entry, "args")
          : undefined
        : undefined;

    if (!Array.isArray(args)) {
      continue;
    }

    const result = runSafely("concolic", errors, () =>
      executeConcolically(cfg, { inputs: { args }, budgets })
    );

    if (result) {
      results.set(cfg.id, result);
    }
  }

  return results;
}

type DynamicFunctionInputs = NonNullable<
  DynamicObservations["inputs"]
>["functions"];

function ownFunctionInput(
  functions: DynamicFunctionInputs | null | undefined,
  key: string | number
) {
  const property = String(key);

  return functions &&
    typeof functions === "object" &&
    !Array.isArray(functions) &&
    Object.hasOwn(functions, property)
    ? Reflect.get(functions, property)
    : undefined;
}
