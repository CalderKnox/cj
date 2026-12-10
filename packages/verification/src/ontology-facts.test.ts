import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { OptionSpec } from "cj/cli/options.js";
import { OPTION_SPECS } from "cj/cli/options.js";
import { describe, expect, it } from "vitest";

import { CHECK_LANES } from "./vv/checks/index.js";
import { TEST_LANES } from "./vv/test-lanes/index.js";
import { VALIDATE_LANES } from "./vv/validate/index.js";

/**
 * 本体事实引用的标识符必须仍然存在于源码。
 *
 * `check/ontology` 只校验 `cj:sourceFile` 路径存在、SHACL 与 ASK 不变量；
 * 它无法发现"路径还在，但事实登记的导出名 / 原因码 / 选项已被改名或删除"，
 * 也无法发现新增 pass 没有登记事实。这里把"事实必须有源码证据"变成漂移检查。
 */

interface Fact {
  readonly body: string;
  readonly subject: string;
}

interface PackageManifest {
  readonly scripts?: Record<string, string>;
}

const root = process.cwd();
const factsFile = "ontology/facts/cj-facts.ttl";
const deobfuscateFile = "packages/restore/src/deobfuscate.ts";

/**
 * `buildPlugins()` 尚未在 ontology 中登记为 `cj:TransformPass` 的既有 pass。
 * 新增 pass 时把工厂名登记到 facts；只有确认不需要登记的 pass 才能加到这里，
 * 并且加进来的名字必须仍被 `buildPlugins()` 调用。
 */
const UNREGISTERED_PASSES = new Set([
  "convertExpressionsToIf",
  "decodeStringLiterals",
  "desugarRegExp",
  "foldDecoderCalls",
  "foldLocalConstants",
  "foldRightHandSides",
  "normalizeSingleBindings",
  "parenthesizeConditions",
  "resolveMemberAccess",
]);

/** 按语句切分 Turtle：顶层主体行开始，以 ` .` 结束的行结束。 */
function readFacts(relative: string) {
  const facts: Fact[] = [];
  let lines: string[] = [];

  for (const line of fs
    .readFileSync(path.join(root, relative), "utf-8")
    .split("\n")) {
    const text = line.trim();

    if (!text || text.startsWith("#")) {
      continue;
    }

    lines.push(line);

    if (text.endsWith(" .")) {
      const [subject = "", ...body] = lines;

      facts.push({ body: body.join("\n"), subject: subject.trim() });
      lines = [];
    }
  }

  return facts;
}

/** 取出某条事实上指定谓词（如 `rdfs:label`、`cliFlag`）的全部字符串字面量。 */
function literals(fact: Fact, predicate: string) {
  return Array.from(
    fact.body.matchAll(new RegExp(`(?:cj:)?${predicate}\\s+"([^"]*)"`, "g")),
    (match) => match[1]
  ).filter((value): value is string => Boolean(value));
}

function readSource(relative: string) {
  return fs.readFileSync(path.join(root, relative), "utf-8");
}

/** 从 `./transformer/` 导入的具名绑定。 */
function transformerImports(source: string) {
  const names = new Set<string>();
  const statements = source.split('from "./transformer/').slice(0, -1);

  for (const statement of statements) {
    const clause = statement.slice(statement.lastIndexOf("import {"));

    for (const name of clause.slice("import {".length).split(",")) {
      // `import { a, b as c }` records the exported name only.
      const [exported] = name.trim().split(/\s+/);

      if (exported) {
        names.add(exported);
      }
    }
  }

  return names;
}

/** `buildPlugins()` 实际使用的 pass 工厂：从 `./transformer/` 导入并在函数体内出现的名字。 */
function passFactories() {
  const source = readSource(deobfuscateFile);
  const start = source.indexOf("export function buildPlugins(");
  const end = source.indexOf("\nfunction transformOptions(", start);

  if (start < 0 || end < 0) {
    throw new Error("buildPlugins() or transformOptions() not found");
  }

  const body = source.slice(start, end).replaceAll(/\/\/[^\n]*/g, "");

  return new Set(
    Array.from(transformerImports(source)).filter((name) =>
      new RegExp(`\\b${name}\\b`).test(body)
    )
  );
}

function packageScripts() {
  const manifests = [
    "package.json",
    ...fs
      .readdirSync(path.join(root, "packages"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `packages/${entry.name}/package.json`),
  ];

  return new Set(
    manifests.flatMap((file) => {
      // SAFETY: workspace manifests are parsed only for their optional `scripts` map.
      const { scripts } = JSON.parse(
        fs.readFileSync(path.join(root, file), "utf-8")
      ) as PackageManifest;

      return Object.keys(scripts ?? {});
    })
  );
}

describe("ontology facts cite existing source", () => {
  const facts = readFacts(factsFile);
  const registered = new Set(
    facts
      .filter((fact) => / a cj:TransformPass ;/.test(fact.subject))
      .flatMap((fact) => literals(fact, "rdfs:label"))
  );

  it("registers every pass factory that buildPlugins() runs", () => {
    const factories = passFactories();

    expect(Array.from(factories)).toEqual(
      expect.arrayContaining([...UNREGISTERED_PASSES])
    );
    expect(
      Array.from(factories).filter(
        (name) => !registered.has(name) && !UNREGISTERED_PASSES.has(name)
      )
    ).toEqual([]);
    // The allowance stays exact: register or remove a pass instead of growing it.
    expect(
      Array.from(UNREGISTERED_PASSES).filter((name) => !factories.has(name))
    ).toEqual([]);
    expect(
      Array.from(UNREGISTERED_PASSES).filter((name) => registered.has(name))
    ).toEqual([]);
  });

  it("keeps code literals named by facts present in their cited source", () => {
    const drifted = facts.flatMap((fact) =>
      ["reasonCode", "statusValue", "effectId"].flatMap((predicate) =>
        literals(fact, predicate)
          .filter((code) => {
            const sources = literals(fact, "sourceFile").map(readSource);

            return !sources.some((source) => source.includes(code));
          })
          .map((code) => `${fact.subject} cj:${predicate} "${code}"`)
      )
    );

    expect(drifted).toEqual([]);
  });

  it("names real exports for every recorded public interface", async () => {
    const missing: string[] = [];

    for (const fact of facts) {
      const [file] = literals(fact, "implementationFile");

      if (!file) {
        continue;
      }

      const namespace = await import(pathToFileURL(path.join(root, file)).href);
      const exported = new Set(Object.keys(namespace));

      for (const name of literals(fact, "exportName")) {
        if (!exported.has(name)) {
          missing.push(`${file} does not export ${name}`);
        }
      }
    }

    expect(missing).toEqual([]);
  });

  it("records exactly the V&V lanes that are wired", () => {
    const wired = new Set(
      [...CHECK_LANES, ...TEST_LANES, ...VALIDATE_LANES].map((lane) => lane.id)
    );
    const recorded = new Set(facts.flatMap((fact) => literals(fact, "laneId")));

    expect(Array.from(recorded).filter((id) => !wired.has(id))).toEqual([]);
    expect(Array.from(wired).filter((id) => !recorded.has(id))).toEqual([]);
  });

  it("records only CLI flags that the option registry defines", () => {
    const flags = new Set(
      OPTION_SPECS.flatMap((spec: OptionSpec) => spec.flags)
    );
    const unknown = facts.flatMap((fact) =>
      literals(fact, "cliFlag")
        .filter((flag) => !flags.has(flag))
        .map((flag) => `${fact.subject} cj:cliFlag "${flag}"`)
    );

    expect(unknown).toEqual([]);
  });

  it("records only scripts and module paths that exist", () => {
    const scripts = packageScripts();
    const unknown = facts.flatMap((fact) => [
      ...literals(fact, "npmScript")
        .filter((script) => !scripts.has(script))
        .map((script) => `${fact.subject} cj:npmScript "${script}"`),
      ...literals(fact, "modulePath")
        .filter((directory) => !fs.existsSync(path.join(root, directory)))
        .map((directory) => `${fact.subject} cj:modulePath "${directory}"`),
    ]);

    expect(unknown).toEqual([]);
  });
});
