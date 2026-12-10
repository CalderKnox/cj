import fs from "node:fs";

import {
  classifyExpression,
  classifyExpressionEffects,
  isPureExpression,
} from "@cj/analysis/effect-model.js";
import { rebuildBundle } from "@cj/restore/rebuild.js";
import { describe, expect, it } from "vitest";

import { parseExpression } from "./helpers.js";

const ROOT = new URL("../../../../", import.meta.url);

/** 无副作用重建的全部实现文件（restore 层内化布局）。 */
const REBUILD_FILES = [
  "packages/restore/src/rebuild.ts",
  "packages/analysis/src/effect-model.ts",
  "packages/analysis/src/eff.ts",
  "packages/analysis/src/op-ast.ts",
  "packages/analysis/src/op-symbol.ts",
  "packages/analysis/src/call-shape.ts",
  "packages/analysis/src/call-op.ts",
  "packages/analysis/src/call-resolve.ts",
  "packages/restore/src/model/contract.ts",
  "packages/restore/src/model/stats.ts",
  "packages/restore/src/transformer/statement/pure-statements.ts",
  "packages/restore/src/transformer/statement/dead-branches.ts",
  "packages/restore/src/transformer/declaration/dead-bindings.ts",
];

/**
 * 工具纯度（I2）的静态证据。
 *
 * `rebuildBundle()` 的“无副作用”不仅是变换语义层面的，也是工具自身的：
 * 它不能执行输入、不能读写文件、不能启动子进程。这里直接扫描实现文件，
 * 把依赖约束变成会失败的测试，而不是只写在文档里。
 */
function readSource(name: string) {
  const direct = new URL(name, ROOT);

  if (fs.existsSync(direct)) {
    return { name, source: fs.readFileSync(direct, "utf-8") };
  }

  const typescriptName = name.replace(/\.js$/, ".ts");
  const typescript = new URL(typescriptName, ROOT);

  if (fs.existsSync(typescript)) {
    return {
      name: typescriptName,
      source: fs.readFileSync(typescript, "utf-8"),
    };
  }

  throw new Error(`missing source: ${name}`);
}

describe("tool purity: no execution or IO dependencies", () => {
  const files = REBUILD_FILES.map(readSource);

  it("ships at least one implementation file", () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it.each([
    [/from\s+["']node:vm["']/, "node:vm"],
    [/from\s+["']node:child_process["']/, "node:child_process"],
    [/from\s+["']node:fs["']/, "node:fs"],
    [/from\s+["']node:worker_threads["']/, "node:worker_threads"],
  ])("does not import %s", (pattern, label) => {
    for (const file of files) {
      expect(pattern.test(file.source), `${file.name} imports ${label}`).toBe(
        false
      );
    }
  });

  it("does not construct code at runtime", () => {
    for (const file of files) {
      expect(/\bnew\s+Function\s*\(/.test(file.source), file.name).toBe(false);
      expect(/\bvm\.runIn\w+/.test(file.source), file.name).toBe(false);
      expect(/\brequire\s*\(/.test(file.source), file.name).toBe(false);
    }
  });

  it("does not import the engine's execution sandbox", () => {
    for (const file of files) {
      expect(/engine\/(runtime|sandbox)/.test(file.source), file.name).toBe(
        false
      );
    }
  });

  it("remains deterministic across repeated calls", () => {
    const input =
      '(function () { var unused; 0; if (false) { log.push("dead"); } return 1; })();';

    const outputs = Array.from({ length: 3 }, () => rebuildBundle(input));

    expect(new Set(outputs.map((entry) => entry.code)).size).toBe(1);
    expect(new Set(outputs.map((entry) => entry.audit.outputHash)).size).toBe(
      1
    );
  });
});

describe("analysis purity: effect model is read-only and deterministic", () => {
  it("does not mutate the AST it classifies", () => {
    const node = parseExpression("({ [k]: f(), a: 1, get b() { return 1; } })");
    const before = JSON.stringify(node);

    classifyExpression(node);
    classifyExpressionEffects(node);
    isPureExpression(node);

    expect(JSON.stringify(node)).toBe(before);
  });

  it("returns the same classification for the same AST", () => {
    const node = parseExpression("1 + { valueOf() { return 1; } }");

    expect(classifyExpression(node)).toBe("call");
    expect(classifyExpression(node)).toBe(classifyExpression(node));
    expect(classifyExpressionEffects(node)).toEqual(
      classifyExpressionEffects(node)
    );
  });
});
