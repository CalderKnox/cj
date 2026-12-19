/** Plain JSON object accepted by deterministic evidence hashes. */
export interface JsonObject {
  [key: string]: JsonSerializable | undefined;
}

/** JSON value accepted by deterministic evidence hashes. */
export type JsonSerializable =
  | string
  | number
  | boolean
  | null
  | readonly JsonSerializable[]
  | JsonObject;

/** CLI operation selected on the command line. */
export type CliMode =
  | "deobfuscate"
  | "rebuild"
  | "restore"
  | "clean"
  | "analyze";

/** Parser source type forwarded to the Babel frontend. */
export type SourceType = "script" | "module" | "unambiguous";

/** Stderr error reporting format. */
export type ErrorFormat = "text" | "json";

interface DiagnosticsOptions {
  errorFormat: ErrorFormat;
  eventLogPath: string | null;
}

interface MetaOptions {
  help: boolean;
  version: boolean;
}

interface ParserOptions {
  sourceType: SourceType;
  plugins: string[];
}

interface FormatOptions {
  compact: boolean;
}

interface AnalysisOptions {
  layers?: string[];
  dynamicPath: string | null;
  dynamic?: JsonObject;
  cpg: boolean;
  insight: boolean;
  tracePath: string | null;
  trace?: JsonObject;
}

interface EngineOptions {
  maxPasses?: number;
  maxRounds?: number;
  timerHorizonMs?: number;
}

interface SandboxOptions {
  enabled: boolean;
  timeoutMs?: number;
}

interface VerificationOptions {
  strict?: boolean;
  replays?: number;
  auditPath: string | null;
}

interface EvidenceOptions {
  runtimeTrace: boolean;
  fuzz: boolean;
  decisions: boolean;
}

interface ReductionOptions {
  enabled: boolean;
  maxCandidates?: number;
  maxRounds?: number;
}

interface TransformOptions {
  decodeStrings: boolean;
}

/** Normalized CLI model shared by parser, adapters, and the CLI runner. */
export interface CliModel {
  input: string | null;
  output: string | null;
  mode: CliMode;
  meta: MetaOptions;
  parser: ParserOptions;
  format: FormatOptions;
  analysis: AnalysisOptions;
  engine: EngineOptions;
  sandbox: SandboxOptions;
  verification: VerificationOptions;
  evidence: EvidenceOptions;
  reduction: ReductionOptions;
  transform: TransformOptions;
  diagnostics: DiagnosticsOptions;
}

/** Result of argument parsing: either a help request or the normalized model. */
export type ParsedCliArgs = { help: true; model?: CliModel } | CliModel;

/** Minimal writable stream contract used by the CLI runner. */
export interface CliOutput {
  // oxlint-disable-next-line anti-slop/no-unknown-returns -- injected stream writes may return void, backpressure boolean, or a promise
  write: (chunk: string) => unknown;
  completion?: "sync" | "promise" | "callback";
}

/** Injectable streams so the CLI runner stays testable. */
export interface CliIO {
  stdout?: CliOutput;
  stderr?: CliOutput;
}
