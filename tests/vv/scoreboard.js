#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { parse } from "@babel/parser";
import traverseModule from "@babel/traverse";
import * as t from "@babel/types";

import { cleanBundle } from "../../src/restore/clean.js";
import { rebuildBundle } from "../../src/restore/rebuild.js";
import { deobfuscate } from "../../src/utils/deobfuscate.js";
import { analyzeCode } from "./harness/static-analysis.js";

const traverse = traverseModule.default ?? traverseModule;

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
]);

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

/**
 * 统计一份源码里的“混淆形态”。
 *
 * 这不是普通的语法频次统计：只有能绑定到具体字符串表 / 解码函数 / 分派器
 * 的节点才计入，避免把真实业务代码里的 `new RegExp` 或 `switch` 误判为
 * 混淆残留。计数结果是确定性的，可直接进入 V&V 证据。
 *
 * @param {string} code
 * @param {{ sourceType?: string, parserPlugins?: string[] }} [options]
 */
export function collectObfuscationMarkers(code, options = {}) {
  const ast = parse(code, {
    sourceType: options.sourceType ?? "unambiguous",
    plugins: options.parserPlugins ?? [],
    allowReturnOutsideFunction: true,
    attachComment: false,
  });

  const tables = new Map();
  const decoders = new Set();
  const counts = createMarkerCounts();
  let nodes = 0;

  traverse(ast, {
    VariableDeclarator(path) {
      const table = describeTable(path.node.init);

      if (table && t.isIdentifier(path.node.id)) {
        const binding = path.scope.getBinding(path.node.id.name);

        if (binding) {
          tables.set(binding, table);
          counts.stringTables += 1;
          counts.tableEntries += table.entries;
        }
      }

      if (
        t.isIdentifier(path.node.id) &&
        isDecoderFunction(path.get("init")) &&
        path.get("init").node
      ) {
        const binding = path.scope.getBinding(path.node.id.name);

        if (binding) {
          decoders.add(binding);
          counts.decoderFunctions += 1;
        }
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
export function measureDepth(code, options = {}) {
  const analysis = analyzeCode(code, options);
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
export function compareReconstruction(input, output, options = {}) {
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
 *
 * @param {Array<{ id: string, code: string, options?: object }>} cases
 * @param {{ mode?: string, threshold?: number, highLimits?: boolean }} [options]
 */
export async function runScoreboard(cases, options = {}) {
  const mode = options.mode ?? "rebuild";
  const threshold = options.threshold ?? 1000;

  if (!MODES.has(mode)) {
    throw new Error(
      `unknown mode: ${mode} (expected ${[...MODES].join(", ")})`
    );
  }

  const results = [];

  for (const testCase of cases) {
    const output = await transformCase(testCase, mode, options.highLimits);
    results.push({
      id: testCase.id,
      mode,
      ok: output.ok,
      error: output.error ?? null,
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

async function transformCase(testCase, mode, highLimits) {
  const options = {
    ...testCase.options,
    filename: testCase.id,
  };

  try {
    if (mode === "rebuild") {
      return { ok: true, code: rebuildBundle(testCase.code, options).code };
    }

    if (mode === "deobfuscate") {
      return { ok: true, code: deobfuscate(testCase.code, options) };
    }

    if (mode === "clean") {
      const result = await cleanBundle(testCase.code, options);

      return { ok: true, code: result.code };
    }

    const result = await cleanBundle(testCase.code, {
      ...options,
      sandbox: true,
      replays: 2,
      ...(highLimits ? { sandboxOptions: SANDBOX_HIGH_LIMITS } : {}),
    });

    return { ok: true, code: result.code };
  } catch (error) {
    return {
      ok: false,
      code: testCase.code,
      error: error?.message ?? String(error),
    };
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

function summarize(results, threshold) {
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
  return Object.fromEntries(OBFUSCATION_KEYS.map((key) => [key, 0]));
}

function sumResidue(counts) {
  return OBFUSCATION_KEYS.reduce((total, key) => total + counts[key], 0);
}

function reduction(before, after) {
  if (before == null || after == null || before === 0) {
    return null;
  }

  return 1 - after / before;
}

function describeTable(node) {
  if (t.isArrayExpression(node)) {
    const values = node.elements.filter((element) => element != null);
    const literal = values.every(
      (element) => t.isStringLiteral(element) || t.isNumericLiteral(element)
    );

    if (literal && values.length >= 2) {
      return { kind: "array", entries: values.length };
    }

    return null;
  }

  if (t.isObjectExpression(node)) {
    const properties = node.properties.filter(
      (property) => t.isObjectProperty(property) && !property.computed
    );

    const literal = properties.every(
      (property) =>
        t.isStringLiteral(property.value) || t.isNumericLiteral(property.value)
    );

    if (literal && properties.length >= 2) {
      return { kind: "object", entries: properties.length };
    }
  }

  return null;
}

function isDecoderFunction(functionPath) {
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

function countUnary(path, counts) {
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

function countMember(path, counts, tables) {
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

  if (!binding || !tables.has(binding)) {
    return;
  }

  counts.stringTableLookups += 1;

  if (resolveTableEntry(tables.get(binding), node)) {
    counts.resolvedTableLookups += 1;
  }
}

function resolveTableEntry(table, member) {
  if (table.kind === "array" && member.computed) {
    return t.isNumericLiteral(member.property);
  }

  if (table.kind === "object") {
    return (
      t.isStringLiteral(member.property) || t.isIdentifier(member.property)
    );
  }

  return false;
}

function countCall(path, counts, decoders) {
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

function isDispatcher(path) {
  const loop = path.findParent(
    (parent) =>
      parent.isWhileStatement() ||
      parent.isDoWhileStatement() ||
      parent.isForStatement()
  );

  if (!loop) {
    return false;
  }

  const test = loop.node.test;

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

function isConstantTest(test) {
  if (t.isBooleanLiteral(test) || t.isNumericLiteral(test)) {
    return true;
  }

  if (
    t.isUnaryExpression(test, { operator: "!" }) &&
    t.isNumericLiteral(test.argument)
  ) {
    return test.argument.value === 0 || test.argument.value === 1;
  }

  return false;
}

function parseArgs(argv) {
  const options = {
    mode: "rebuild",
    threshold: 1000,
    inputs: [],
    highLimits: false,
    json: false,
    out: null,
  };

  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];

    if (argument === "--mode") {
      options.mode = argv[++index];
      continue;
    }

    if (argument === "--threshold") {
      options.threshold = Number(argv[++index]);
      continue;
    }

    if (argument === "--input") {
      options.inputs.push(argv[++index]);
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
      options.out = argv[++index];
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

function loadCases(inputs, cwd) {
  const targets =
    inputs.length > 0
      ? inputs
      : fs
          .readdirSync(path.join(cwd, "sample"))
          .filter((name) => name.endsWith(".js"))
          .map((name) => path.join(cwd, "sample", name));

  return targets.map((target) => {
    const absolute = path.resolve(cwd, target);

    return {
      id: path.basename(absolute),
      code: fs.readFileSync(absolute, "utf-8"),
    };
  });
}

function renderTable(summary, results) {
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
    const ratio = residue.residueZero ? "∞" : residue.residueRatio.toFixed(2);
    const depthValue =
      depth.compactBytes.reduction == null
        ? "-"
        : `${(depth.compactBytes.reduction * 100).toFixed(1)}%`;
    const status = residue.residueZero ? "zero" : "open";

    return `${result.id.padEnd(24)} ${`${residue.before}->${residue.after}`.padStart(16)} ${ratio.padStart(10)} ${depthValue.padStart(10)} ${status.padStart(8)}`;
  });

  const summaryLine = `total residue ${summary.residueBefore} -> ${summary.residueAfter}, ratio ${summary.residueRatio == null ? "∞" : summary.residueRatio.toFixed(2)}x, compact bytes ${(summary.depth.compactBytesReduction * 100).toFixed(1)}% smaller, threshold ${summary.threshold}x: ${summary.meetsThreshold ? "PASS" : "OPEN"}`;

  return [lines, ...rows, "", summaryLine].join("\n");
}

async function main(argv) {
  const options = parseArgs(argv);

  if (options.help) {
    process.stdout.write(
      "Usage: node tests/vv/scoreboard.js [--mode rebuild|deobfuscate|clean|clean-sandbox] [--input file] [--threshold n] [--high-limits] [--json] [--out file]\n"
    );
    return;
  }

  const cases = loadCases(options.inputs, process.cwd());
  const report = await runScoreboard(cases, options);
  const serialized = JSON.stringify(report, null, 2);

  if (options.out) {
    fs.writeFileSync(path.resolve(options.out), serialized);
  }

  if (options.json) {
    process.stdout.write(`${serialized}\n`);
    return;
  }

  process.stdout.write(`${renderTable(report.summary, report.cases)}\n`);

  if (!report.summary.meetsThreshold) {
    process.exitCode = 1;
  }
}

const entry = process.argv[1];

if (entry && import.meta.url === pathToFileURL(path.resolve(entry)).href) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error?.stack ?? error}\n`);
    process.exitCode = 2;
  });
}
