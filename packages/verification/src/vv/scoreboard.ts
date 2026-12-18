#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import type { ParserPlugin } from "@babel/parser";
import { parse } from "@babel/parser";
import type { Binding, NodePath } from "@babel/traverse";
import traverseModule from "@babel/traverse";
import * as t from "@babel/types";
import {
  staticMemberKey,
  staticObjectPropertyName,
} from "@cj/core/utils/globals-alias-values.js";
import { collectGlobalTaint } from "@cj/core/utils/globals.js";
import { cleanBundle } from "@cj/restore/clean.js";
import type { DeobfuscateOptions } from "@cj/restore/deobfuscate.js";
import { deobfuscate } from "@cj/restore/deobfuscate.js";
import { rebuildBundle } from "@cj/restore/rebuild.js";

import { analyzeCode } from "./harness/static-analysis.js";

const traverse = traverseModule;

/** 这些键直接对应“混淆器留下的语法脚手架”，用于覆盖率 / 深度评分。 */
export const OBFUSCATION_KEYS = Object.freeze([
  "hexLiterals",
  "escapedStrings",
  "negatedBooleans",
  "voidZero",
  "bracketStringMembers",
  "templateLiterals",
  "unaryCoercions",
  "literalMemberAccess",
  "stringTables",
  "tableEntries",
  "stringTableLookups",
  "resolvedTableLookups",
  "decoderFunctions",
  "decoderCalls",
  "dispatchers",
  "dispatcherStates",
  "opaquePredicates",
  "iifeWrappers",
  "sequenceExpressions",
  "uninitializedDeclarators",
] as const);

/** 一份源码里各类混淆形态的计数。 */
export type ObfuscationKey = (typeof OBFUSCATION_KEYS)[number];

const BASE64_CHARSET =
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/=";

const DECODER_MEMBER_SIGNALS = new Set([
  "charCodeAt",
  "codePointAt",
  "fromCharCode",
  "fromCodePoint",
]);

const DECODER_CALL_SIGNALS = new Set([
  "atob",
  "btoa",
  "decodeURIComponent",
  "unescape",
]);

const MODES = new Set(["rebuild", "deobfuscate", "clean", "clean-sandbox"]);

/** 解析 / 分析选项；与去混淆 API 的字段保持一致。 */
interface MarkerOptions {
  sourceType?: "script" | "module" | "unambiguous";
  parserPlugins?: readonly string[];
}

interface LiteralTable {
  readonly keys: ReadonlySet<string>;
  readonly stable: boolean;
}

/** 解析器接受的 case 形状。 */
export interface ScoreboardCase {
  id: string;
  code: string;
  options?: DeobfuscateOptions;
}

/** 成功 / 失败两态的变换结果。 */
type TransformOutcome =
  | { ok: true; code: string }
  | { ok: false; code: string; error: string };

/** 运行 scoreboard 的选项。 */
interface ScoreboardOptions {
  mode?: string;
  threshold?: number;
  highLimits?: boolean;
}

/** 单个 case 的重建结果。 */
interface ScoreboardCaseResult {
  id: string;
  mode: string;
  ok: boolean;
  error: string | null;
  code: string;
  metrics: ReturnType<typeof compareReconstruction> | null;
}

/** CLI 解析出的参数。 */
interface ScoreboardArgs {
  mode: string;
  threshold: number;
  inputs: string[];
  highLimits: boolean;
  json: boolean;
  out: string | null;
  help?: boolean;
}

type MarkerCounts = ReturnType<typeof createMarkerCounts>;

/**
 * 统计一份源码里的“混淆形态”。
 *
 * 这不是普通的语法频次统计：只有能绑定到具体字符串表 / 解码函数 / 分派器
 * 的节点才计入，避免把真实业务代码里的 `new RegExp` 或 `switch` 误判为
 * 混淆残留。计数结果是确定性的，可直接进入 V&V 证据。
 */
export function collectObfuscationMarkers(
  code: string,
  options: MarkerOptions = {}
) {
  // SAFETY: V&V options carry Babel plugin names; ParserPlugin is the parser's
  // same string-literal plugin union.
  const parserPlugins = [...(options.parserPlugins ?? [])] as ParserPlugin[];

  const ast = parse(code, {
    sourceType: options.sourceType ?? "unambiguous",
    plugins: parserPlugins,
    allowReturnOutsideFunction: true,
    attachComment: false,
  });

  let hasDynamicScope = false;

  traverse(ast, {
    Program(path) {
      const taint = collectGlobalTaint(path);
      hasDynamicScope =
        taint.hasDirectEval || taint.hasDynamicCode || taint.hasWith;
      path.stop();
    },
  });

  const tables = new Map<Binding, LiteralTable>();
  const decoders = new Set<Binding>();
  const counts = createMarkerCounts();
  let nodes = 0;

  traverse(ast, {
    VariableDeclarator(path) {
      const { id, init } = path.node;
      if (!t.isIdentifier(id) || init == null) return;

      const binding = path.scope.getBinding(id.name);
      if (!binding) return;

      const keys = literalTableKeys(init);
      if (keys) {
        tables.set(binding, {
          keys,
          stable: !hasDynamicScope && isStableLiteralTable(binding),
        });
        counts.stringTables += 1;
        counts.tableEntries += keys.size;
      }

      // SAFETY: VariableDeclarator.init is a single expression path here.
      if (isDecoderFunction(path.get("init") as NodePath | null)) {
        decoders.add(binding);
        counts.decoderFunctions += 1;
      }
    },
    FunctionDeclaration(path) {
      if (!path.node.id || !isDecoderFunction(path)) {
        return;
      }

      const binding = path.parentPath?.scope.getBinding(path.node.id.name);

      if (binding) {
        decoders.add(binding);
        counts.decoderFunctions += 1;
      }
    },
  });

  traverse(ast, {
    enter() {
      nodes += 1;
    },
    NumericLiteral(path) {
      const raw = path.node.extra?.raw;

      if (typeof raw === "string" && /^0[xXbBoO]/.test(raw)) {
        counts.hexLiterals += 1;
      }
    },
    StringLiteral(path) {
      const raw = path.node.extra?.raw;

      if (typeof raw === "string" && /\\(?:[xu])/.test(raw)) {
        counts.escapedStrings += 1;
      }
    },
    UnaryExpression(path) {
      countUnary(path, counts);
    },
    MemberExpression(path) {
      countMember(path, counts, tables);
    },
    OptionalMemberExpression(path) {
      countMember(path, counts, tables);
    },
    CallExpression(path) {
      countCall(path, counts, decoders);
    },
    NewExpression(path) {
      if (
        t.isFunctionExpression(path.node.callee) ||
        t.isArrowFunctionExpression(path.node.callee)
      ) {
        counts.iifeWrappers += 1;
      }
    },
    SwitchStatement(path) {
      if (isDispatcher(path)) {
        counts.dispatchers += 1;
        counts.dispatcherStates += path.node.cases.length;
      }
    },
    IfStatement(path) {
      if (isConstantTest(path.node.test)) {
        counts.opaquePredicates += 1;
      }
    },
    TemplateLiteral() {
      counts.templateLiterals += 1;
    },
    SequenceExpression() {
      counts.sequenceExpressions += 1;
    },
    VariableDeclarator(path) {
      if (path.node.init == null) {
        counts.uninitializedDeclarators += 1;
      }
    },
  });

  return {
    counts,
    nodes,
    residue: sumResidue(counts),
  };
}

/** 单份源码的深度指标：压缩字节与 AST 节点数。 */
export function measureDepth(code: string, options: MarkerOptions = {}) {
  // SAFETY: V&V options carry Babel plugin names; ParserPlugin is the parser's
  // same string-literal plugin union.
  const parserPlugins = [...(options.parserPlugins ?? [])] as ParserPlugin[];
  const analysis = analyzeCode(code, {
    sourceType: options.sourceType,
    parserPlugins,
  });
  const collected = collectObfuscationMarkers(code, options);

  return {
    bytes: analysis.bytes,
    compactBytes: analysis.compactBytes,
    nodes: collected.nodes,
    markers: collected.counts,
    residue: collected.residue,
  };
}

/**
 * 比较输入与输出：混淆残留消除率、残留倍数与深度变化。
 *
 * `residueRatio` 用“输入残留 / 输出残留”表达，便于把 1000× 目标写成
 * 一个可验收的数字；输出完全清零时 `residueZero` 为 true。
 */
export function compareReconstruction(
  input: string,
  output: string,
  options: MarkerOptions = {}
) {
  const before = measureDepth(input, options);
  const after = measureDepth(output, options);
  const residueZero = after.residue === 0;

  return {
    residue: {
      before: before.residue,
      after: after.residue,
      eliminated: Math.max(0, before.residue - after.residue),
      reductionRate:
        before.residue > 0
          ? 1 - after.residue / before.residue
          : after.residue === 0
            ? 1
            : 0,
      residueRatio: residueZero
        ? null
        : before.residue / Math.max(after.residue, 1),
      residueZero,
    },
    depth: {
      bytes: {
        input: before.bytes,
        output: after.bytes,
        reduction: reduction(before.bytes, after.bytes),
      },
      compactBytes: {
        input: before.compactBytes,
        output: after.compactBytes,
        reduction: reduction(before.compactBytes, after.compactBytes),
      },
      nodes: {
        input: before.nodes,
        output: after.nodes,
        reduction: reduction(before.nodes, after.nodes),
      },
    },
    markers: {
      before: before.markers,
      after: after.markers,
    },
  };
}

/**
 * 在语料上运行一次重建并汇总分数。
 */
export async function runScoreboard(
  cases: readonly ScoreboardCase[],
  options: ScoreboardOptions = {}
) {
  const mode = options.mode ?? "rebuild";
  const threshold = options.threshold ?? 1000;

  if (!MODES.has(mode)) {
    throw new Error(
      `unknown mode: ${mode} (expected ${[...MODES].join(", ")})`
    );
  }

  if (!Number.isFinite(threshold) || threshold < 0) {
    throw new Error("threshold must be a non-negative finite number");
  }

  const results: ScoreboardCaseResult[] = [];

  for (const testCase of cases) {
    const output = await transformCase(testCase, mode, options.highLimits);
    results.push({
      id: testCase.id,
      mode,
      ok: output.ok,
      error: output.ok ? null : output.error,
      code: output.code,
      metrics: output.ok
        ? compareReconstruction(testCase.code, output.code, testCase.options)
        : null,
    });
  }

  return {
    mode,
    threshold,
    cases: results,
    summary: summarize(results, threshold),
  };
}

async function transformCase(
  testCase: ScoreboardCase,
  mode: string,
  highLimits = false
) {
  const options = {
    ...testCase.options,
    filename: testCase.id,
  };

  try {
    if (mode === "rebuild") {
      return {
        ok: true,
        code: rebuildBundle(testCase.code, options).code,
      } satisfies TransformOutcome;
    }

    if (mode === "deobfuscate") {
      return {
        ok: true,
        code: deobfuscate(testCase.code, options),
      } satisfies TransformOutcome;
    }

    if (mode === "clean") {
      const result = await cleanBundle(testCase.code, options);

      return {
        ok: true,
        code: result.code,
      } satisfies TransformOutcome;
    }

    const result = await cleanBundle(testCase.code, {
      ...options,
      sandbox: true,
      replays: 2,
      ...(highLimits ? { sandboxOptions: SANDBOX_HIGH_LIMITS } : {}),
    });

    return {
      ok: true,
      code: result.code,
    } satisfies TransformOutcome;
  } catch (error) {
    return {
      ok: false,
      code: testCase.code,
      error: error instanceof Error ? error.message : String(error),
    } satisfies TransformOutcome;
  }
}

const SANDBOX_HIGH_LIMITS = Object.freeze({
  timeoutMs: 5000,
  maxStringLength: 2_000_000,
  maxSourceLength: 300_000,
  maxReplaySourceLength: 300_000,
  maxReplayExecutions: 128,
  maxReplayTotalBytes: 32_000_000,
});

function summarize(
  results: readonly ScoreboardCaseResult[],
  threshold: number
) {
  let residueBefore = 0;
  let residueAfter = 0;
  let bytesBefore = 0;
  let bytesAfter = 0;
  let nodesBefore = 0;
  let nodesAfter = 0;
  let failed = 0;
  let zero = 0;

  for (const result of results) {
    if (!result.ok || !result.metrics) {
      failed += 1;
      continue;
    }

    residueBefore += result.metrics.residue.before;
    residueAfter += result.metrics.residue.after;
    bytesBefore += result.metrics.depth.compactBytes.input ?? 0;
    bytesAfter += result.metrics.depth.compactBytes.output ?? 0;
    nodesBefore += result.metrics.depth.nodes.input;
    nodesAfter += result.metrics.depth.nodes.output;

    if (result.metrics.residue.residueZero) {
      zero += 1;
    }
  }

  const ratio =
    residueAfter === 0 ? null : residueBefore / Math.max(residueAfter, 1);

  return {
    cases: results.length,
    failed,
    residueBefore,
    residueAfter,
    residueRatio: ratio,
    residueZero: residueAfter === 0,
    threshold,
    meetsThreshold:
      results.length > 0 &&
      failed === 0 &&
      (residueAfter === 0 || (ratio != null && ratio >= threshold)),
    depth: {
      compactBytesReduction: reduction(bytesBefore, bytesAfter),
      nodeReduction: reduction(nodesBefore, nodesAfter),
      bytes: { before: bytesBefore, after: bytesAfter },
      nodes: { before: nodesBefore, after: nodesAfter },
    },
    zeroCases: zero,
  };
}

function createMarkerCounts() {
  return {
    hexLiterals: 0,
    escapedStrings: 0,
    negatedBooleans: 0,
    voidZero: 0,
    bracketStringMembers: 0,
    templateLiterals: 0,
    unaryCoercions: 0,
    literalMemberAccess: 0,
    stringTables: 0,
    tableEntries: 0,
    stringTableLookups: 0,
    resolvedTableLookups: 0,
    decoderFunctions: 0,
    decoderCalls: 0,
    dispatchers: 0,
    dispatcherStates: 0,
    opaquePredicates: 0,
    iifeWrappers: 0,
    sequenceExpressions: 0,
    uninitializedDeclarators: 0,
  };
}

function sumResidue(counts: MarkerCounts) {
  return OBFUSCATION_KEYS.reduce((total, key) => total + counts[key], 0);
}

function reduction(
  before: number | null | undefined,
  after: number | null | undefined
) {
  if (before == null || after == null || before === 0) {
    return null;
  }

  return 1 - after / before;
}

function isTableValue(node: t.Node) {
  return t.isStringLiteral(node) || t.isNumericLiteral(node);
}

/** 只记录初始化器的自有字面量键；匹配不代表运行时表项未被改写。 */
function literalTableKeys(node: t.Node | null | undefined) {
  if (!t.isArrayExpression(node) && !t.isObjectExpression(node)) {
    return null;
  }

  const keys = new Set<string>();
  if (t.isArrayExpression(node)) {
    for (const [index, element] of node.elements.entries()) {
      if (element == null) continue;
      if (!isTableValue(element)) return null;
      keys.add(String(index));
    }
  } else {
    for (const property of node.properties) {
      if (!t.isObjectProperty(property) || !isTableValue(property.value)) {
        return null;
      }

      const key = staticObjectPropertyName(property);
      if (key === null || key === "__proto__" || keys.has(key)) {
        return null;
      }
      keys.add(key);
    }
  }

  return keys.size >= 2 ? keys : null;
}

function isStableLiteralTable(binding: Binding) {
  if (!binding.constant || !binding.path.isVariableDeclarator()) {
    return false;
  }

  const init = binding.path.node.init;
  const initEnd = init?.end;

  if (!init || initEnd == null) {
    return false;
  }

  return binding.referencePaths.every((reference) => {
    if (reference.node.start == null || reference.node.start < initEnd) {
      return false;
    }

    const member = reference.parentPath;

    if (
      (!member?.isMemberExpression() &&
        !member?.isOptionalMemberExpression()) ||
      member.node.object !== reference.node
    ) {
      return false;
    }

    const consumer = member.parentPath;

    if (!consumer) {
      return true;
    }

    if (
      (consumer.isAssignmentExpression() &&
        consumer.node.left === member.node) ||
      consumer.isUpdateExpression() ||
      (consumer.isUnaryExpression({ operator: "delete" }) &&
        consumer.node.argument === member.node) ||
      (consumer.isCallExpression() && consumer.node.callee === member.node) ||
      (consumer.isOptionalCallExpression() &&
        consumer.node.callee === member.node) ||
      isPatternMemberWrite(member)
    ) {
      return false;
    }

    return true;
  });
}

function isPatternMemberWrite(
  member: NodePath<t.MemberExpression | t.OptionalMemberExpression>
) {
  let target: NodePath = member;
  let parent: NodePath | null = target.parentPath;

  while (
    parent &&
    (parent.isArrayPattern() ||
      parent.isObjectPattern() ||
      parent.isObjectProperty() ||
      parent.isAssignmentPattern() ||
      parent.isRestElement())
  ) {
    target = parent;
    parent = target.parentPath;
  }

  return (
    (parent?.isAssignmentExpression() && parent.node.left === target.node) ||
    ((parent?.isForInStatement() || parent?.isForOfStatement()) &&
      parent.node.left === target.node)
  );
}

function isDecoderFunction(functionPath: NodePath | null | undefined) {
  if (!functionPath?.node) {
    return false;
  }

  if (
    !t.isFunctionExpression(functionPath.node) &&
    !t.isArrowFunctionExpression(functionPath.node) &&
    !t.isFunctionDeclaration(functionPath.node)
  ) {
    return false;
  }

  let signals = 0;

  functionPath.traverse({
    MemberExpression(path) {
      if (
        !path.node.computed &&
        t.isIdentifier(path.node.property) &&
        DECODER_MEMBER_SIGNALS.has(path.node.property.name)
      ) {
        signals += 1;
      }
    },
    CallExpression(path) {
      const { callee } = path.node;

      if (t.isIdentifier(callee) && DECODER_CALL_SIGNALS.has(callee.name)) {
        signals += 1;
      }
    },
    StringLiteral(path) {
      if (path.node.value.includes(BASE64_CHARSET)) {
        signals += 1;
      }
    },
  });

  return signals >= 2;
}

function countUnary(path: NodePath<t.UnaryExpression>, counts: MarkerCounts) {
  const { operator, argument } = path.node;

  if (operator === "!" && t.isNumericLiteral(argument)) {
    if (argument.value === 0 || argument.value === 1) {
      counts.negatedBooleans += 1;
    }
  }

  if (operator === "void" && t.isNumericLiteral(argument, { value: 0 })) {
    counts.voidZero += 1;
  }

  if (
    (operator === "!" || operator === "+" || operator === "~") &&
    (t.isArrayExpression(argument) || t.isObjectExpression(argument))
  ) {
    counts.unaryCoercions += 1;
  }
}

function countMember(
  path: NodePath<t.MemberExpression | t.OptionalMemberExpression>,
  counts: MarkerCounts,
  tables: Map<Binding, LiteralTable>
) {
  const { node } = path;

  if (node.computed && t.isStringLiteral(node.property)) {
    counts.bracketStringMembers += 1;
  }

  if (
    t.isArrayExpression(node.object) ||
    t.isObjectExpression(node.object) ||
    t.isStringLiteral(node.object)
  ) {
    counts.literalMemberAccess += 1;
  }

  if (!t.isIdentifier(node.object)) {
    return;
  }

  const binding = path.scope.getBinding(node.object.name);

  if (!binding) {
    return;
  }

  const table = tables.get(binding);

  if (!table) {
    return;
  }

  counts.stringTableLookups += 1;

  const key = staticMemberKey(node);
  if (key !== null && table.stable && table.keys.has(key)) {
    counts.resolvedTableLookups += 1;
  }
}

function countCall(
  path: NodePath<t.CallExpression>,
  counts: MarkerCounts,
  decoders: Set<Binding>
) {
  const { callee } = path.node;

  if (t.isIdentifier(callee)) {
    const binding = path.scope.getBinding(callee.name);

    if (binding && decoders.has(binding)) {
      counts.decoderCalls += 1;
    }

    return;
  }

  if (t.isFunctionExpression(callee) || t.isArrowFunctionExpression(callee)) {
    counts.iifeWrappers += 1;
  }
}

function isDispatcher(path: NodePath<t.SwitchStatement>) {
  const loop = path.findParent(
    (parent) =>
      parent.isWhileStatement() ||
      parent.isDoWhileStatement() ||
      parent.isForStatement()
  );

  if (!loop) {
    return false;
  }

  const loopNode = loop.node;
  const test =
    t.isWhileStatement(loopNode) ||
    t.isDoWhileStatement(loopNode) ||
    t.isForStatement(loopNode)
      ? loopNode.test
      : null;

  if (test != null && !t.isBooleanLiteral(test, { value: true })) {
    return false;
  }

  const discriminant = path.node.discriminant;
  let transitions = 0;

  for (const branch of path.node.cases) {
    for (const statement of branch.consequent) {
      if (
        t.isExpressionStatement(statement) &&
        t.isAssignmentExpression(statement.expression) &&
        t.isIdentifier(statement.expression.left) &&
        t.isIdentifier(discriminant) &&
        statement.expression.left.name === discriminant.name
      ) {
        transitions += 1;
      }
    }
  }

  return transitions >= 2;
}

function isConstantTest(node: t.Node | null | undefined) {
  if (t.isBooleanLiteral(node) || t.isNumericLiteral(node)) {
    return true;
  }

  if (
    t.isUnaryExpression(node, { operator: "!" }) &&
    t.isNumericLiteral(node.argument)
  ) {
    return node.argument.value === 0 || node.argument.value === 1;
  }

  return false;
}

function parseArgs(argv: readonly string[]) {
  const options: ScoreboardArgs = {
    mode: "rebuild",
    threshold: 1000,
    inputs: [],
    highLimits: false,
    json: false,
    out: null,
  };

  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];

    if (argument === undefined) {
      break;
    }

    if (argument === "--mode") {
      options.mode = readValue(argv, ++index, argument);
      continue;
    }

    if (argument === "--threshold") {
      const threshold = Number(readValue(argv, ++index, argument));

      if (!Number.isFinite(threshold) || threshold < 0) {
        throw new Error("--threshold requires a non-negative number");
      }

      options.threshold = threshold;
      continue;
    }

    if (argument === "--input") {
      options.inputs.push(readValue(argv, ++index, argument));
      continue;
    }

    if (argument === "--high-limits") {
      options.highLimits = true;
      continue;
    }

    if (argument === "--json") {
      options.json = true;
      continue;
    }

    if (argument === "--out") {
      options.out = readValue(argv, ++index, argument);
      continue;
    }

    if (argument === "--help" || argument === "-h") {
      options.help = true;
      continue;
    }

    throw new Error(`unknown argument: ${argument}`);
  }

  return options;
}

function readValue(argv: readonly string[], index: number, flag: string) {
  const value = argv[index];

  if (value === undefined) {
    throw new Error(`${flag} requires a value`);
  }

  return value;
}

function loadCases(inputs: readonly string[], cwd: string) {
  const targets =
    inputs.length > 0
      ? inputs
      : fs
          .readdirSync(path.join(cwd, "sample"))
          .filter((name) => name.endsWith(".js"))
          .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
          .map((name) => path.join(cwd, "sample", name));
  const absolutes = targets.map((target) => path.resolve(cwd, target));
  const basenames = absolutes.map((absolute) => path.basename(absolute));
  const basenameCounts = new Map<string, number>();

  for (const name of basenames) {
    basenameCounts.set(name, (basenameCounts.get(name) ?? 0) + 1);
  }

  const usedIds = new Set<string>();

  return absolutes.map((absolute, index) => {
    const basename = basenames[index] ?? path.basename(absolute);
    const collided = (basenameCounts.get(basename) ?? 0) > 1;
    const relative = path.relative(cwd, absolute);
    const candidate = collided
      ? normalizeCaseId(
          relative && !relative.startsWith("..") ? relative : absolute
        )
      : basename;
    let id = candidate;
    let suffix = 2;

    while (usedIds.has(id)) {
      id = `${candidate}#${suffix}`;
      suffix += 1;
    }

    usedIds.add(id);

    return {
      id,
      code: fs.readFileSync(absolute, "utf-8"),
    } satisfies ScoreboardCase;
  });
}

function normalizeCaseId(value: string) {
  return value.split(path.sep).join("/");
}

function renderTable(
  summary: ReturnType<typeof summarize>,
  results: readonly ScoreboardCaseResult[]
) {
  const lines = [
    "id".padEnd(24),
    "residue".padStart(16),
    "ratio".padStart(10),
    "depth".padStart(10),
    "status".padStart(8),
  ].join(" ");

  const rows = results.map((result) => {
    if (!result.ok || !result.metrics) {
      return `${result.id.padEnd(24)} ${"-".padStart(16)} ${"-".padStart(10)} ${"-".padStart(10)} ${"error".padStart(8)}`;
    }

    const { residue, depth } = result.metrics;
    const ratio =
      residue.residueRatio == null ? "∞" : residue.residueRatio.toFixed(2);
    const depthValue =
      depth.compactBytes.reduction == null
        ? "-"
        : `${(depth.compactBytes.reduction * 100).toFixed(1)}%`;
    const status = residue.residueZero ? "zero" : "open";

    return `${result.id.padEnd(24)} ${`${residue.before}->${residue.after}`.padStart(16)} ${ratio.padStart(10)} ${depthValue.padStart(10)} ${status.padStart(8)}`;
  });

  const summaryLine = `total residue ${summary.residueBefore} -> ${summary.residueAfter}, ratio ${summary.residueRatio == null ? "∞" : summary.residueRatio.toFixed(2)}x, compact bytes ${((summary.depth.compactBytesReduction ?? 0) * 100).toFixed(1)}% smaller, threshold ${summary.threshold}x: ${summary.meetsThreshold ? "PASS" : "OPEN"}`;

  return [lines, ...rows, "", summaryLine].join("\n");
}

/** CLI 输出注入点；默认写入 `process.stdout`。 */
export interface ScoreboardCliIo {
  stdout?: { write: (chunk: string) => void };
  cwd?: string;
}

/**
 * 运行 scoreboard CLI 并返回退出码。
 *
 * `--json` 与表格输出共享同一失败退出码，避免脚本模式静默通过。
 */
export async function runScoreboardCli(
  argv: readonly string[],
  io: ScoreboardCliIo = {}
) {
  const stdout = io.stdout ?? process.stdout;
  const cwd = io.cwd ?? process.cwd();
  const options = parseArgs(argv);

  if (options.help) {
    stdout.write(
      "Usage: node packages/verification/dist/vv/scoreboard.js [--mode rebuild|deobfuscate|clean|clean-sandbox] [--input file] [--threshold n] [--high-limits] [--json] [--out file]\n"
    );

    return 0;
  }

  const cases = loadCases(options.inputs, cwd);
  const report = await runScoreboard(cases, options);
  const serialized = JSON.stringify(report, null, 2);
  const exitCode = report.summary.meetsThreshold ? 0 : 1;

  if (options.out) {
    fs.writeFileSync(path.resolve(cwd, options.out), serialized);
  }

  if (options.json) {
    stdout.write(`${serialized}\n`);

    return exitCode;
  }

  stdout.write(`${renderTable(report.summary, report.cases)}\n`);

  return exitCode;
}

async function main(argv: readonly string[]) {
  const exitCode = await runScoreboardCli(argv);

  if (exitCode !== 0) {
    process.exitCode = exitCode;
  }
}

const entry = process.argv[1];

if (entry && import.meta.url === pathToFileURL(path.resolve(entry)).href) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error?.stack ?? error}\n`);
    process.exitCode = 2;
  });
}
