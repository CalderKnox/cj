import { ANALYSIS_IDS } from "@cj/analysis";

import type { CliMode, CliModel, ParsedCliArgs } from "./model.js";

/**
 * CLI 参数的唯一事实源。
 *
 * 每个选项只登记一次：flag / 类别 / 类型 / 归一化落点 / 适用模式 / 依赖。
 * `parseArgs()`、`validateOptions()` 与 `HELP` 都由这张表派生，避免
 * parser、校验与帮助文本三处漂移。
 */

/** 显式模式；未选择时由 `resolveMode()` 推断。 */
export const MODES: readonly CliMode[] = Object.freeze([
  "deobfuscate",
  "rebuild",
  "restore",
  "clean",
  "analyze",
]);

/** 默认入口：fail-closed 的一站式 clean。 */
export const DEFAULT_MODE: CliMode = "clean";

/** help 输出的稳定分组。 */
export const CATEGORIES = Object.freeze([
  { id: "mode", title: "Modes" },
  { id: "io", title: "Input / Output" },
  { id: "parser", title: "Parsing" },
  { id: "analysis", title: "Analysis" },
  { id: "budget", title: "Engine Budgets" },
  { id: "sandbox", title: "Sandbox" },
  { id: "verification", title: "Verification" },
  { id: "evidence", title: "Runtime Evidence" },
  { id: "reduction", title: "Verified Reduction" },
  { id: "transform", title: "Semantic Transforms" },
  { id: "diagnostics", title: "Diagnostics" },
  { id: "meta", title: "Meta" },
] as const);

type OptionType =
  | "mode"
  | "boolean"
  | "plugin"
  | "positive-int"
  | "path"
  | "enum"
  | "list"
  | "help";

/** Single source-of-truth option definition. */
export interface OptionSpec {
  id: string;
  flags: readonly string[];
  category: string;
  type: OptionType;
  target?: readonly string[];
  modes?: readonly CliMode[] | null;
  value?: string | boolean;
  choices?: readonly string[];
  valueName?: string;
  valueHint?: string;
  requires?: readonly string[];
  requiresVerb?: string;
  max?: number;
  modeError?: (mode: CliMode) => string | null;
  description: string;
}

const MAX_PASSES_LIMIT = 10_000;
const MAX_ROUNDS_LIMIT = 1_000;
const MAX_TIMEOUT_MS_LIMIT = 3_600_000;
const MAX_TIMER_HORIZON_MS_LIMIT = 86_400_000;
const MAX_REPLAYS_LIMIT = 1_000;
const MAX_CANDIDATES_LIMIT = 10_000;
const MAX_REDUCTION_ROUNDS_LIMIT = 1_000;
const FORBIDDEN_TARGET_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const ANALYSIS_LIST = ANALYSIS_IDS.join(", ");

function modeSpec(id: CliMode, description: string) {
  const spec: OptionSpec = {
    id,
    flags: [`--${id}`],
    category: "mode",
    type: "mode",
    modes: null,
    description,
  };

  return spec;
}
const MODE_SPECS: readonly OptionSpec[] = Object.freeze([
  modeSpec("deobfuscate", "Fast deobfuscation without rebuild/verification"),
  modeSpec(
    "rebuild",
    "Side-effect-free whole-program rebuild (fixpoint + audit)"
  ),
  modeSpec("restore", "Rebuild + closed-runtime equivalence verification"),
  modeSpec(
    "clean",
    "One-stop fail-closed clean (default; explicit form). Combine with --sandbox to run the deterministic sandbox pre-pass before rebuild + verification."
  ),
  modeSpec("analyze", "Static analysis only: write a JSON model report"),
]);

/**
 * 选项定义。字段含义：
 *
 * - `type`：`mode | boolean | plugin | positive-int | path | enum | list | help`
 * - `target`：归一化模型中的落点；`["output"]` 表示顶层字段
 * - `modes`：允许的已解析模式；`null` 表示全部
 * - `requires`：依赖的选项 id
 * - `modeError`：模式不匹配时的专用错误文案（返回 `null` 则回退到通用文案）
 */
export const OPTION_SPECS: readonly OptionSpec[] = Object.freeze([
  ...MODE_SPECS,

  // Input / Output
  {
    id: "output",
    flags: ["-o", "--output"],
    category: "io",
    type: "path",
    valueName: "file",
    valueHint: "a file path",
    target: ["output"],
    modes: null,
    description: "Write result to <file> (default: stdout)",
  },
  {
    id: "compact",
    flags: ["--compact"],
    category: "io",
    type: "boolean",
    target: ["format", "compact"],
    modes: null,
    description: "Generate compact output",
  },

  // Parsing
  {
    id: "source-type",
    flags: ["--source-type"],
    category: "parser",
    type: "enum",
    choices: ["script", "module", "unambiguous"],
    valueName: "type",
    valueHint: "a source type",
    target: ["parser", "sourceType"],
    modes: null,
    description: "script | module | unambiguous (default: unambiguous)",
  },
  {
    id: "jsx",
    flags: ["--jsx"],
    category: "parser",
    type: "plugin",
    value: "jsx",
    target: ["parser", "plugins"],
    modes: null,
    description: "Enable the JSX parser plugin",
  },
  {
    id: "typescript",
    flags: ["--typescript"],
    category: "parser",
    type: "plugin",
    value: "typescript",
    target: ["parser", "plugins"],
    modes: null,
    description: "Enable the TypeScript parser plugin",
  },

  // Analysis
  {
    id: "analyses",
    flags: ["--analyses"],
    category: "analysis",
    type: "list",
    choices: ANALYSIS_IDS,
    valueName: "list",
    valueHint: "a comma-separated analysis list",
    target: ["analysis", "layers"],
    modes: ["analyze"],
    modeError: () => "--analyses requires --analyze",
    description: `Comma-separated analyses for --analyze (${ANALYSIS_LIST}; default: all static)`,
  },
  {
    id: "dynamic",
    flags: ["--dynamic"],
    category: "analysis",
    type: "path",
    valueName: "file",
    valueHint: "a JSON file path",
    target: ["analysis", "dynamicPath"],
    modes: ["analyze"],
    modeError: () => "--dynamic requires --analyze",
    description:
      "Runtime observations JSON for hybrid static/dynamic cross-validation (--analyze only; never executes input)",
  },
  {
    id: "cpg",
    flags: ["--cpg"],
    category: "analysis",
    type: "boolean",
    target: ["analysis", "cpg"],
    modes: ["analyze"],
    modeError: () => "--cpg requires --analyze",
    description: "Emit the fused code property graph JSON (--analyze only)",
  },
  {
    id: "insight",
    flags: ["--insight"],
    category: "analysis",
    type: "boolean",
    target: ["analysis", "insight"],
    modes: ["analyze", "rebuild", "restore", "clean"],
    modeError: () =>
      "--insight requires --analyze, --rebuild, --restore, or --clean",
    description:
      "With --analyze: emit the insight engine JSON. With --rebuild/--restore/--clean: attach read-only audit.insight evidence (probes, candidates, contradictions); never changes transformation or equivalence decisions.",
  },
  {
    id: "trace",
    flags: ["--trace"],
    category: "analysis",
    type: "path",
    valueName: "file",
    valueHint: "a JSON file path",
    target: ["analysis", "tracePath"],
    modes: ["analyze", "rebuild", "restore", "clean"],
    requires: ["insight"],
    modeError: (mode) =>
      mode === "deobfuscate"
        ? "--trace is not supported on the fast deobfuscate path"
        : null,
    description:
      "Runtime trace JSON (calls / values / taint) for insight cross-validation; requires --insight",
  },

  // Engine budgets
  {
    id: "max-passes",
    flags: ["--max-passes"],
    category: "budget",
    type: "positive-int",
    valueName: "n",
    target: ["engine", "maxPasses"],
    modes: ["deobfuscate", "rebuild", "restore", "clean"],
    max: MAX_PASSES_LIMIT,
    description: "Maximum merge iterations (default: 10)",
  },
  {
    id: "max-rounds",
    flags: ["--max-rounds"],
    category: "budget",
    type: "positive-int",
    valueName: "n",
    target: ["engine", "maxRounds"],
    modes: ["deobfuscate", "rebuild", "restore", "clean"],
    max: MAX_ROUNDS_LIMIT,
    description:
      "Maximum whole-pipeline iterations (default: 4; --sandbox and rebuild/restore/clean: 8)",
  },

  // Sandbox
  {
    id: "sandbox",
    flags: ["--sandbox"],
    category: "sandbox",
    type: "boolean",
    target: ["sandbox", "enabled"],
    modes: ["deobfuscate", "clean"],
    modeError: (mode) =>
      mode === "analyze"
        ? null
        : "--sandbox is a semantics-changing option; only supported with --deobfuscate or --clean",
    description:
      "Execute decoders in the QuickJS sandbox, including deterministic prelude replay (implies --deobfuscate; combine with --clean for the sandbox pre-pass)",
  },
  {
    id: "sandbox-timeout",
    flags: ["--sandbox-timeout"],
    category: "sandbox",
    type: "positive-int",
    valueName: "ms",
    target: ["sandbox", "timeoutMs"],
    modes: ["deobfuscate", "clean"],
    requires: ["sandbox"],
    max: MAX_TIMEOUT_MS_LIMIT,
    description: "Sandbox timeout per call (default: 1000; requires --sandbox)",
  },

  // Verification
  {
    id: "timer-horizon",
    flags: ["--timer-horizon"],
    category: "verification",
    type: "positive-int",
    valueName: "ms",
    target: ["engine", "timerHorizonMs"],
    modes: ["restore", "clean"],
    max: MAX_TIMER_HORIZON_MS_LIMIT,
    description:
      "Closed-runtime virtual timer drain horizon for restore/clean modes (default: 600000)",
  },
  {
    id: "replays",
    flags: ["--replays"],
    category: "verification",
    type: "positive-int",
    valueName: "n",
    target: ["verification", "replays"],
    modes: ["restore", "clean"],
    max: MAX_REPLAYS_LIMIT,
    description:
      "Replay count per side for --restore/--clean (default 2; --restore requires >= 2)",
  },
  {
    id: "audit",
    flags: ["--audit"],
    category: "verification",
    type: "path",
    valueName: "file",
    valueHint: "a file path",
    target: ["verification", "auditPath"],
    modes: ["rebuild", "restore", "clean"],
    description: "Write the restore/rebuild/clean audit manifest",
  },
  {
    id: "no-strict",
    flags: ["--no-strict"],
    category: "verification",
    type: "boolean",
    value: false,
    target: ["verification", "strict"],
    modes: ["rebuild", "restore", "clean"],
    description:
      "Keep a rebuild/restore that failed verification (audited); --clean records an override and stays strict",
  },

  // Runtime evidence
  {
    id: "runtime-trace",
    flags: ["--runtime-trace"],
    category: "evidence",
    type: "boolean",
    target: ["evidence", "runtimeTrace"],
    modes: ["restore", "clean"],
    modeError: () =>
      "--runtime-trace require --restore or --clean (closed runtime)",
    description:
      "Restore/clean only: instrument an in-memory copy, execute it in the closed runtime, and record calls, branches, values and value-flow taint in audit.runtimeTrace",
  },
  {
    id: "fuzz",
    flags: ["--fuzz"],
    category: "evidence",
    type: "boolean",
    target: ["evidence", "fuzz"],
    modes: ["restore", "clean"],
    modeError: () => "--fuzz require --restore or --clean (closed runtime)",
    description:
      "Restore/clean only: execute the concolic fuzz campaign in the closed runtime and record crashes / coverage in audit.fuzz",
  },
  {
    id: "decisions",
    flags: ["--decisions"],
    category: "evidence",
    type: "boolean",
    target: ["evidence", "decisions"],
    modes: ["rebuild", "restore", "clean"],
    description:
      "Rebuild/restore/clean only: emit every adjudication decision in audit.adjudication; the default emits only the summary",
  },

  // Verified reduction
  {
    id: "reduce",
    flags: ["--reduce"],
    category: "reduction",
    type: "boolean",
    target: ["reduction", "enabled"],
    modes: ["restore", "clean"],
    modeError: (mode) =>
      mode === "analyze"
        ? null
        : "--reduce requires the closed-runtime path: use --restore or --clean",
    description:
      "Closed-runtime verified reduction: delete / stub unobserved code, accept only replayed equivalence",
  },
  {
    id: "reduce-candidates",
    flags: ["--reduce-candidates"],
    category: "reduction",
    type: "positive-int",
    valueName: "n",
    target: ["reduction", "maxCandidates"],
    modes: ["restore", "clean"],
    requires: ["reduce"],
    requiresVerb: "require",
    max: MAX_CANDIDATES_LIMIT,
    description:
      "Maximum reduction candidates to try (default 48; requires --reduce)",
  },
  {
    id: "reduce-rounds",
    flags: ["--reduce-rounds"],
    category: "reduction",
    type: "positive-int",
    valueName: "n",
    target: ["reduction", "maxRounds"],
    modes: ["restore", "clean"],
    requires: ["reduce"],
    requiresVerb: "require",
    max: MAX_REDUCTION_ROUNDS_LIMIT,
    description: "Maximum reduction rounds (default 8; requires --reduce)",
  },

  // Semantic transforms
  {
    id: "decode-strings",
    flags: ["--decode-strings"],
    category: "transform",
    type: "boolean",
    target: ["transform", "decodeStrings"],
    modes: ["deobfuscate"],
    modeError: (mode) =>
      mode === "analyze"
        ? null
        : "--decode-strings is a semantics-changing option; only supported on the fast deobfuscate path",
    description:
      "Enable heuristic Base64/URL/HTML decoding (implies --deobfuscate)",
  },

  // Diagnostics
  {
    id: "error-format",
    flags: ["--error-format"],
    category: "diagnostics",
    type: "enum",
    choices: ["text", "json"],
    valueName: "format",
    valueHint: "text or json",
    target: ["diagnostics", "errorFormat"],
    modes: null,
    description:
      "Error output format on stderr: text (default) or a sorted JSON error envelope",
  },
  {
    id: "event-log",
    flags: ["--event-log"],
    category: "diagnostics",
    type: "path",
    valueName: "file",
    valueHint: "a file path",
    target: ["diagnostics", "eventLogPath"],
    modes: null,
    description:
      "Write redacted, deterministically sorted event/metrics JSONL to <file> (default: off)",
  },

  // Meta
  {
    id: "help",
    flags: ["-h", "--help"],
    category: "meta",
    type: "help",
    modes: null,
    description: "Show this help",
  },
  {
    id: "version",
    flags: ["-v", "--version"],
    category: "meta",
    type: "boolean",
    target: ["meta", "version"],
    modes: null,
    description: "Print the cj version",
  },
]);

/** flag / alias -> spec。 */
export const FLAG_INDEX: ReadonlyMap<string, OptionSpec> = new Map(
  OPTION_SPECS.flatMap((spec) =>
    spec.flags.map((flag) => [flag, spec] as const)
  )
);

const HELP_FLAGS = new Set(["-h", "--help"]);

/** 归一化模型的初始值；未出现的选项保留其“未设置”语义。 */
function createDefaultState() {
  const state: CliModel = {
    input: null,
    output: null,
    mode: DEFAULT_MODE,
    meta: { help: false, version: false },
    parser: { sourceType: "unambiguous", plugins: [] },
    format: { compact: false },
    analysis: {
      layers: undefined,
      dynamicPath: null,
      dynamic: undefined,
      cpg: false,
      insight: false,
      tracePath: null,
      trace: undefined,
    },
    engine: {
      maxPasses: undefined,
      maxRounds: undefined,
      timerHorizonMs: undefined,
    },
    sandbox: { enabled: false, timeoutMs: undefined },
    verification: {
      strict: undefined,
      replays: undefined,
      auditPath: null,
    },
    evidence: { runtimeTrace: false, fuzz: false, decisions: false },
    reduction: {
      enabled: false,
      maxCandidates: undefined,
      maxRounds: undefined,
    },
    transform: { decodeStrings: false },
    diagnostics: { errorFormat: "text", eventLogPath: null },
  };

  return state;
}

/**
 * 解析 CLI 参数。纯函数：不产生 IO / 进程退出副作用。
 *
 * 返回值是归一化模型：`input` / `output` / `mode` 加按用途分组的选项。
 * `--help` 仍先完成参数解析与选项校验；仅含 `--help` 时返回 `{ help: true }`，
 * 与其他参数组合时附带归一化 `model` 供入口做冲突检查且不写任何产物。
 */
export function parseArgs(argv: readonly string[]) {
  const state = createDefaultState();
  const seen = new Set<string>();
  const explicitModes: CliMode[] = [];
  const tokens = splitTokens(argv);
  let helpRequested = false;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];

    if (token === undefined || token.separator) {
      continue;
    }

    const arg = token.value;

    if (token.positional) {
      setInput(state, arg);
      continue;
    }

    if (HELP_FLAGS.has(arg)) {
      helpRequested = true;
      continue;
    }

    const spec = FLAG_INDEX.get(arg);

    if (!spec) {
      if (arg.startsWith("-") && arg !== "-") {
        throw new Error(`Unknown option: ${arg}`);
      }

      setInput(state, arg);
      continue;
    }

    if (
      (spec.type === "positive-int" ||
        spec.type === "path" ||
        spec.type === "enum" ||
        spec.type === "list") &&
      seen.has(spec.id)
    ) {
      throw new Error(`duplicate option: ${arg} (specified more than once)`);
    }

    seen.add(spec.id);

    if (spec.type === "mode") {
      // SAFETY: mode option ids are exactly CliMode literals by construction.
      explicitModes.push(spec.id as CliMode);
      continue;
    }

    if (spec.type === "boolean") {
      setTarget(state, requireTarget(spec), spec.value ?? true);
      continue;
    }

    if (spec.type === "plugin") {
      state.parser.plugins.push(String(spec.value));
      continue;
    }

    if (spec.type === "positive-int") {
      setTarget(
        state,
        requireTarget(spec),
        parsePositiveInteger(tokens, ++i, arg, spec.max)
      );
      continue;
    }

    const raw = readValue(tokens, ++i, arg, spec);

    setTarget(state, requireTarget(spec), parseValue(spec, raw, arg));
  }

  state.parser.plugins = [...new Set(state.parser.plugins)];

  if (helpRequested) {
    state.mode = resolveMode(explicitModes, state);
    validateOptions(state, seen);

    if (state.meta.version) {
      validateVersionCombination(state, explicitModes, seen, true);
    }

    return state.input !== null || seen.size > 0
      ? ({ help: true, model: state } satisfies ParsedCliArgs)
      : ({ help: true } satisfies ParsedCliArgs);
  }

  if (state.meta.version) {
    validateVersionCombination(state, explicitModes, seen, false);
  }

  if (!state.input && !state.meta.version) {
    throw new Error("Missing input file");
  }

  state.mode = resolveMode(explicitModes, state);
  validateOptions(state, seen);

  return state;
}

function validateVersionCombination(
  state: CliModel,
  explicitModes: readonly CliMode[],
  seen: ReadonlySet<string>,
  helpRequested: boolean
) {
  if (
    state.input !== null ||
    explicitModes.length > 0 ||
    seen.size > 1 ||
    helpRequested
  ) {
    throw new Error("--version cannot be combined with other arguments");
  }
}

interface ParsedToken {
  value: string;
  inline: boolean;
  separator?: boolean;
  positional?: boolean;
}

function splitTokens(argv: readonly string[]) {
  const tokens: ParsedToken[] = [];
  let optionsEnded = false;

  // 支持 `--` 结束选项解析（其后的 token 全部作为位置参数，可包含以 `-`
  // 开头的路径）；支持 `--option=value`（与 `--option value` 等价）；只拆分
  // 长选项，值里可以继续包含 `=`。内联值显式属于选项，可以以 `-` 开头。
  for (const token of argv) {
    if (optionsEnded) {
      tokens.push({ value: token, inline: false, positional: true });
      continue;
    }

    if (token === "--") {
      optionsEnded = true;
      tokens.push({ value: token, inline: false, separator: true });
      continue;
    }

    const inline = /^(--[^=]+)=(.*)$/s.exec(token);

    const flag = inline?.[1];
    const value = inline?.[2];

    if (flag !== undefined && value !== undefined) {
      const spec = FLAG_INDEX.get(flag);

      if (spec && ["mode", "boolean", "plugin", "help"].includes(spec.type)) {
        throw new Error(`${flag} does not accept a value`);
      }

      tokens.push({ value: flag, inline: false }, { value, inline: true });
    } else {
      tokens.push({ value: token, inline: false });
    }
  }

  return tokens;
}

function setInput(state: CliModel, arg: string) {
  if (state.input !== null) {
    throw new Error(`Unexpected argument: ${arg}`);
  }

  if (arg.length === 0) {
    throw new Error("Missing input file");
  }

  state.input = arg;
}

type TargetValue = string | number | boolean | null | undefined | string[];
interface TargetGroup {
  [key: string]: TargetValue | TargetGroup;
}

function setTarget(
  state: CliModel,
  target: readonly string[],
  value: TargetValue
) {
  // OptionSpec targets are validated by CLI tests and always name an existing
  // nested group inside CliModel; navigate dynamically without widening the
  // model itself to an index signature.
  let cursor: object = state;

  for (let index = 0; index < target.length - 1; index++) {
    const key = target[index];

    if (
      key === undefined ||
      FORBIDDEN_TARGET_KEYS.has(key) ||
      !Object.hasOwn(cursor, key)
    ) {
      throw new Error(`option target does not exist: ${target.join(".")}`);
    }

    const next = Reflect.get(cursor, key);

    if (!isTargetGroup(next)) {
      throw new Error(`option target does not exist: ${target.join(".")}`);
    }

    cursor = next;
  }

  const leaf = target.at(-1);

  if (
    !leaf ||
    FORBIDDEN_TARGET_KEYS.has(leaf) ||
    !Object.hasOwn(cursor, leaf)
  ) {
    throw new Error(`option target does not exist: ${target.join(".")}`);
  }

  Reflect.set(cursor, leaf, value);
}

function isTargetGroup(
  value: TargetValue | TargetGroup | undefined
): value is TargetGroup {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function requireTarget(spec: OptionSpec) {
  if (!spec.target) {
    throw new Error(`option ${spec.id} has no target`);
  }

  return spec.target;
}

function readValue(
  tokens: readonly ParsedToken[],
  index: number,
  flag: string,
  spec: OptionSpec
) {
  const token = tokens[index];

  if (token === undefined || token.separator || token.positional) {
    throw new Error(`${flag} requires ${spec.valueHint ?? "a value"}`);
  }

  const value = token.value;

  if (!token.inline && value.startsWith("-") && value !== "-") {
    throw new Error(`${flag} requires ${spec.valueHint ?? "a value"}`);
  }

  return value;
}

function parsePositiveInteger(
  tokens: readonly ParsedToken[],
  index: number,
  flag: string,
  max?: number
) {
  const token = tokens[index];

  if (token === undefined || token.separator || token.positional) {
    throw new Error(`${flag} requires a positive integer`);
  }

  const raw = token.value;

  if (!/^[0-9]+$/.test(raw)) {
    throw new Error(`${flag} requires a positive integer`);
  }

  const value = Number(raw);

  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${flag} requires a positive integer`);
  }

  if (max !== undefined && value > max) {
    throw new Error(`${flag} must be a positive integer at most ${max}`);
  }

  return value;
}

function parseValue(spec: OptionSpec, raw: string, flag: string) {
  if (spec.type === "path") {
    if (raw.length === 0) {
      throw new Error(`${flag} requires ${spec.valueHint ?? "a value"}`);
    }

    return raw;
  }

  if (spec.type === "enum") {
    const choices = spec.choices ?? [];

    if (!choices.includes(raw)) {
      throw new Error(`${flag} must be one of: ${choices.join(", ")}`);
    }

    return raw;
  }

  if (spec.type === "list") {
    return parseList(spec, raw, flag);
  }

  throw new Error(`Unsupported option type: ${spec.type}`);
}

function parseList(spec: OptionSpec, raw: string, flag: string) {
  const values = [
    ...new Set(
      raw
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean)
    ),
  ];

  if (values.length === 0) {
    throw new Error(`${flag} requires at least one analysis`);
  }

  const choices = spec.choices ?? [];
  const unknown = values.filter((entry) => !choices.includes(entry));

  if (unknown.length > 0) {
    throw new Error(
      `${flag} has unknown analyses: ${unknown.join(", ")} (expected ${choices.join(", ")})`
    );
  }

  return values;
}

/**
 * 模式解析是校验与分派共用的唯一入口。
 *
 * 1. 显式模式必须互斥；
 * 2. 无显式模式时，`--sandbox` / `--decode-strings` 隐含快速去混淆路径；
 * 3. 否则使用默认的 fail-closed clean。
 */
function resolveMode(explicitModes: readonly CliMode[], state: CliModel) {
  const modes = [...new Set(explicitModes)];

  if (modes.length > 1) {
    if (modes.includes("analyze")) {
      const others = modes
        .filter((mode) => mode !== "analyze")
        .map((mode) => `--${mode}`);

      throw new Error(`--analyze cannot be combined with ${others.join(", ")}`);
    }

    throw new Error(
      `mutually exclusive modes: ${modes.map((mode) => `--${mode}`).join(", ")}`
    );
  }

  const mode = modes[0];

  if (mode) {
    return mode;
  }

  if (state.sandbox.enabled || state.transform.decodeStrings) {
    return "deobfuscate" satisfies CliMode;
  }

  return DEFAULT_MODE satisfies CliMode;
}

function validateOptions(state: CliModel, seen: ReadonlySet<string>) {
  for (const spec of OPTION_SPECS) {
    if (spec.type === "mode" || spec.type === "help") {
      continue;
    }

    if (!seen.has(spec.id)) {
      continue;
    }

    if (spec.modes && !spec.modes.includes(state.mode)) {
      throw modeError(spec, state.mode);
    }

    for (const required of spec.requires ?? []) {
      if (!seen.has(required)) {
        throw new Error(
          `${primaryFlag(spec)} ${spec.requiresVerb ?? "requires"} --${required}`
        );
      }
    }
  }

  if (state.mode === "restore" && (state.verification.replays ?? 2) < 2) {
    throw new Error("--replays must be at least 2 for --restore");
  }
}

function modeError(spec: OptionSpec, mode: CliMode) {
  const custom = spec.modeError?.(mode);

  if (custom) {
    return new Error(custom);
  }

  if (mode === "analyze") {
    return new Error(`--analyze cannot be combined with ${primaryFlag(spec)}`);
  }

  const modes = spec.modes ?? [];
  return new Error(
    `${primaryFlag(spec)} only applies to ${modes
      .map((entry) => `--${entry}`)
      .join(", ")} (current mode: --${mode})`
  );
}

function primaryFlag(spec: OptionSpec) {
  return spec.flags.join(", ");
}

function formatLabel(spec: OptionSpec) {
  const flags = spec.flags.join(", ");

  return spec.valueName ? `${flags} <${spec.valueName}>` : flags;
}

function wrapText(text: string, width: number) {
  if (!text) {
    return [""];
  }

  const lines = [];
  let current = "";

  for (const word of text.split(/\s+/)) {
    if (current && current.length + 1 + word.length > width) {
      lines.push(current);
      current = word;
    } else {
      current = current ? `${current} ${word}` : word;
    }
  }

  if (current) {
    lines.push(current);
  }

  return lines.length > 0 ? lines : [""];
}

const HELP_WIDTH = 30;

function formatOption(spec: OptionSpec) {
  const label = `  ${formatLabel(spec)}`;
  const indent = " ".repeat(HELP_WIDTH);
  const wrapped = wrapText(spec.description ?? "", 80 - HELP_WIDTH);

  if (label.length >= HELP_WIDTH) {
    return [label, ...wrapped.map((line) => `${indent}${line}`)];
  }

  return [
    `${label.padEnd(HELP_WIDTH)}${wrapped[0]}`,
    ...wrapped.slice(1).map((line) => `${indent}${line}`),
  ];
}

/** 按类别生成帮助文本；与 parser 使用同一张表。 */
export function formatHelp() {
  const lines = [
    "Usage: cj <input.js> [options]",
    "",
    "Clean or deobfuscate a JavaScript bundle.",
    "",
    "By default runs the one-stop fail-closed clean pipeline: strict rebuild +",
    "closed-runtime equivalence verification (>= 2 replays) + output lint gate.",
    "Use --deobfuscate for the fast, unverified transform.",
    "",
    "At most one mode may be selected; the default is --clean.",
    "Use -- to end option parsing before a path that begins with -.",
    "",
  ];

  for (const category of CATEGORIES) {
    const specs = OPTION_SPECS.filter((spec) => spec.category === category.id);

    if (specs.length === 0) {
      continue;
    }

    lines.push(`${category.title}:`);

    for (const spec of specs) {
      lines.push(...formatOption(spec));
    }

    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export const HELP = formatHelp();
