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
 * `check/ontology` 校验 `cj:sourceFile` 路径存在、SHACL 与 ASK 不变量；这里还校验
 * `cj:evidence` 中可识别的源码 / 测试路径，并核对事实登记的导出名、原因码 /
 * 状态值 / 效果 id / 校验码、对象引用、CLI flag、npm script、modulePath、
 * wired lane 与默认命令，避免路径还在但登记值漂移。
 * 它不校验 evidence 描述里的测试标题或任意符号名，也无法发现未被事实引用的
 * 行为变化；这里把"事实必须有源码证据"变成可执行的路径 / 登记值漂移检查。
 */

interface Fact {
  readonly body: string;
  readonly subject: string;
}

interface PackageManifest {
  readonly scripts?: Record<string, string>;
}

interface ApiEntry {
  readonly type?: unknown;
  readonly arity?: unknown;
}

interface ApiBaseline {
  readonly surfaces?: {
    readonly library?: Record<string, ApiEntry>;
  };
}

const OBJECT_PROPERTIES = [
  "hasModule",
  "hasLayer",
  "hasComponent",
  "implementsTransform",
  "dependsOn",
  "dependsOnLayer",
  "hasEntryPoint",
  "exportsInterface",
  "exportedFrom",
  "hasGuard",
  "hasEffectCategory",
  "hasAnalysisLayer",
  "hasVerifierRule",
  "usesRuntime",
  "hasStage",
  "hasLaneSet",
  "hasLane",
  "precedes",
  "producesArtifact",
  "verifiedBy",
  "verifiedByStage",
  "coveredBy",
  "documentedIn",
] as const;

const root = process.cwd();
const factsFile = "ontology/facts/cj-facts.ttl";
const deobfuscateFile = "packages/restore/src/deobfuscate.ts";
const EVIDENCE_FILE_SUFFIXES = [
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".md",
  ".json",
  ".ttl",
  ".yml",
  ".yaml",
  ".toml",
  ".py",
] as const;
const REPOSITORY_SKIP_DIRS = new Set([
  ".git",
  ".claude",
  ".orca",
  "node_modules",
  "dist",
  "build",
  "coverage",
  "reports",
]);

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
function parseFacts(source: string) {
  const facts: Fact[] = [];
  let lines: string[] = [];

  for (const line of source.split("\n")) {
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

function readFacts(relative: string) {
  return parseFacts(readSource(relative));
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

function factSubject(fact: Fact) {
  return fact.subject.trim().split(/\s+/)[0] ?? "";
}

function ontologyFacts(source: string) {
  return parseFacts(source).filter((fact) =>
    factSubject(fact).startsWith("cj:")
  );
}

function integerLiterals(fact: Fact, predicate: string) {
  return Array.from(
    `${fact.subject}\n${fact.body}`.matchAll(
      new RegExp(`(?:cj:)?${predicate}\\s+(\\d+)`, "g")
    ),
    (match) => match[1] ?? ""
  );
}

function sourceFilePattern() {
  const constraints = readSource("ontology/shapes/cj-shapes.ttl");
  const match =
    /cj:KnowledgeEntityShape[\s\S]*?sh:pattern "((?:[^"\\]|\\.)*)"/.exec(
      constraints
    );

  if (!match?.[1]) {
    throw new Error("KnowledgeEntityShape sourceFile pattern not found");
  }

  // SAFETY: the captured Turtle string literal is trusted repository input;
  // JSON decoding resolves its escapes before constructing the RegExp.
  const decoded = JSON.parse(`"${match[1]}"`) as string;

  return new RegExp(decoded);
}

function sourceFileErrors(source: string) {
  const sourceFacts = ontologyFacts(source);
  const files = repositoryFiles();
  const pattern = sourceFilePattern();

  return sourceFacts.flatMap((fact) => {
    const values = literals(fact, "sourceFile");

    if (values.length !== 1) {
      return [
        `${fact.subject} has ${values.length} sourceFile values (expected 1)`,
      ];
    }

    return values.flatMap((token) => {
      if (!pattern.test(token)) {
        return [
          `${fact.subject} sourceFile ${token} is outside the SHACL source-file schema`,
        ];
      }

      return sourceFileMatches(files, token)
        ? []
        : [`${fact.subject} sourceFile ${token} does not resolve`];
    });
  });
}

function objectReferenceErrors(source: string) {
  const sourceFacts = ontologyFacts(source);
  const subjects = new Set(sourceFacts.map(factSubject));
  const errors: string[] = [];

  for (const fact of sourceFacts) {
    for (const property of OBJECT_PROPERTIES) {
      const pattern = new RegExp(`cj:${property}\\s+([^;]*)`, "g");

      for (const match of fact.body.matchAll(pattern)) {
        for (const ref of (match[1] ?? "").matchAll(/cj:[A-Za-z0-9_]+/g)) {
          const name = ref[0];

          if (!subjects.has(name)) {
            errors.push(
              `${factSubject(fact)} cj:${property} references undeclared ${name}`
            );
          }
        }
      }
    }
  }

  return errors;
}

function pathErrors(source: string) {
  const files = repositoryFiles();

  return ontologyFacts(source).flatMap((fact) => {
    const sourceFiles = literals(fact, "sourceFile");
    const evidenceFiles = literals(fact, "evidence").flatMap(
      evidencePathTokens
    );

    return [
      ...sourceFiles.flatMap((token) =>
        sourceFileMatches(files, token)
          ? []
          : [`${fact.subject} sourceFile ${token}`]
      ),
      ...evidenceFiles.flatMap((token) =>
        evidencePathMatches(files, token, sourceFiles[0]).length > 0
          ? []
          : [`${fact.subject} evidence path ${token}`]
      ),
    ];
  });
}

function testReferenceErrors(source: string) {
  const files = repositoryFiles();
  const errors: string[] = [];

  for (const fact of ontologyFacts(source)) {
    const sourceFiles = literals(fact, "sourceFile");
    const testTokens = literals(fact, "evidence")
      .flatMap(evidencePathTokens)
      .filter((token) => token.includes(".test.ts"));

    for (const token of testTokens) {
      const matches = evidencePathMatches(files, token, sourceFiles[0]);

      if (matches.length === 0) {
        errors.push(`${fact.subject} test reference ${token} does not resolve`);
        continue;
      }

      for (const file of matches) {
        if (!file.endsWith(".test.ts")) {
          errors.push(
            `${fact.subject} test reference ${token} matched ${file}`
          );
          continue;
        }

        const content = readSource(file);

        if (!(
          content.includes("describe(") ||
          content.includes("it(") ||
          content.includes("test(") ||
          content.includes("it.each(") ||
          content.includes("test.each(")
        )) {
          errors.push(`${fact.subject} test reference ${file} has no tests`);
        }
      }
    }
  }

  return errors;
}

function codeLiteralSourceFiles(fact: Fact, files: readonly string[]) {
  const sourceFiles = literals(fact, "sourceFile");
  const evidenceSources = literals(fact, "evidence")
    .flatMap(evidencePathTokens)
    .filter(
      (token) =>
        !token.includes(".test.") && /\.(?:ts|tsx|js|jsx|mjs|cjs)$/u.test(token)
    )
    .flatMap((token) => evidencePathMatches(files, token, sourceFiles[0]));

  return [...new Set([...sourceFiles, ...evidenceSources])];
}

function codeLiteralErrors(source: string) {
  const errors: string[] = [];
  const files = repositoryFiles();

  for (const fact of ontologyFacts(source)) {
    const sourceTexts = codeLiteralSourceFiles(fact, files).map(readSource);

    for (const predicate of [
      "reasonCode",
      "statusValue",
      "effectId",
      "verifierCode",
    ]) {
      for (const code of literals(fact, predicate)) {
        if (!sourceTexts.some((sourceText) => sourceText.includes(code))) {
          errors.push(`${fact.subject} cj:${predicate} "${code}"`);
        }
      }
    }
  }

  return errors;
}

const CALL_RESOLVE_FILE = "packages/analysis/src/call-resolve.ts";
const DYNAMIC_SCOPE_FILE = "packages/analysis/src/reference-dynamic-scope.ts";

function skipTrivia(source: string, index: number) {
  let current = index;

  while (current < source.length) {
    const char = source[current] ?? "";
    const next = source[current + 1] ?? "";

    if (/\s/u.test(char)) {
      current++;
      continue;
    }

    if (char === "/" && next === "/") {
      const newline = source.indexOf("\n", current + 2);

      current = newline < 0 ? source.length : newline + 1;
      continue;
    }

    if (char === "/" && next === "*") {
      const close = source.indexOf("*/", current + 2);

      current = close < 0 ? source.length : close + 2;
      continue;
    }

    break;
  }

  return current;
}

function skipQuoted(source: string, index: number) {
  const quote = source[index] ?? "";
  let current = index + 1;

  while (current < source.length) {
    const char = source[current] ?? "";

    if (char === "\\") {
      current += 2;
      continue;
    }

    if (char === quote) {
      return current + 1;
    }

    current++;
  }

  return current;
}

function matchingDelimiter(
  source: string,
  openIndex: number,
  open: string,
  close: string
) {
  let depth = 0;
  let current = openIndex;

  while (current < source.length) {
    current = skipTrivia(source, current);

    if (current >= source.length) {
      break;
    }

    const char = source[current] ?? "";

    if (char === '"' || char === "'" || char === "`") {
      current = skipQuoted(source, current);
      continue;
    }

    if (char === open) {
      depth++;
    } else if (char === close) {
      depth--;

      if (depth === 0) {
        return current;
      }
    }

    current++;
  }

  throw new Error(`unterminated ${open} at offset ${openIndex}`);
}

function firstArgumentEnd(source: string, start: number, end: number) {
  let depth = 0;
  let current = start;

  while (current < end) {
    current = skipTrivia(source, current);

    if (current >= end) {
      break;
    }

    const char = source[current] ?? "";

    if (char === '"' || char === "'" || char === "`") {
      current = skipQuoted(source, current);
      continue;
    }

    if (char === "(" || char === "[" || char === "{") {
      depth++;
    } else if (char === ")" || char === "]" || char === "}") {
      depth--;
    } else if (char === "," && depth === 0) {
      return current;
    }

    current++;
  }

  return end;
}

function decodeLiteralBody(body: string) {
  // SAFETY: the matched text is a trusted repository string literal body.
  return JSON.parse(`"${body}"`) as string;
}

function stringLiterals(text: string) {
  return Array.from(text.matchAll(/"((?:[^"\\]|\\.)*)"/gu), (match) =>
    decodeLiteralBody(match[1] ?? "")
  );
}

function callFirstArgumentReasons(source: string, callName: string) {
  const reasons: string[] = [];
  const pattern = new RegExp(`\\b${callName}\\s*\\(`, "gu");

  for (const match of source.matchAll(pattern)) {
    const openIndex = (match.index ?? 0) + match[0].length - 1;
    const closeIndex = matchingDelimiter(source, openIndex, "(", ")");
    const end = firstArgumentEnd(source, openIndex + 1, closeIndex);

    reasons.push(...stringLiterals(source.slice(openIndex + 1, end)));
  }

  return reasons;
}

function functionBody(source: string, name: string) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`, "u").exec(source);

  if (!match) {
    throw new Error(`function ${name} not found`);
  }

  const paramsOpen = source.indexOf("(", match.index);
  const paramsClose = matchingDelimiter(source, paramsOpen, "(", ")");
  const bodyOpen = source.indexOf("{", paramsClose);

  if (bodyOpen < 0) {
    throw new Error(`function ${name} body not found`);
  }

  const bodyClose = matchingDelimiter(source, bodyOpen, "{", "}");

  return source.slice(bodyOpen + 1, bodyClose);
}

function returnedStringLiterals(body: string) {
  return Array.from(
    body.matchAll(/\breturn\s+"((?:[^"\\]|\\.)*)"/gu),
    (match) => decodeLiteralBody(match[1] ?? "")
  );
}

function emittedReasonCodes() {
  const callResolve = readSource(CALL_RESOLVE_FILE);
  const dynamicScope = readSource(DYNAMIC_SCOPE_FILE);

  return new Set([
    ...["unresolved", "dynamic", "objectResolutionFailure"].flatMap((name) =>
      callFirstArgumentReasons(callResolve, name)
    ),
    ...returnedStringLiterals(
      functionBody(callResolve, "describeNonFunctionBinding")
    ),
    ...returnedStringLiterals(functionBody(dynamicScope, "dynamicScopeReason")),
  ]);
}

function registeredReasonCodes(source: string) {
  return new Set(
    ontologyFacts(source)
      .filter((fact) => / a cj:ResolutionReason ;/u.test(fact.subject))
      .flatMap((fact) => literals(fact, "reasonCode"))
  );
}

function unregisteredReasonErrors(source: string) {
  const registered = registeredReasonCodes(source);

  return Array.from(emittedReasonCodes())
    .filter((code) => !registered.has(code))
    .sort();
}

function staleReasonErrors(source: string) {
  const emitted = emittedReasonCodes();

  return Array.from(registeredReasonCodes(source))
    .filter((code) => !emitted.has(code))
    .sort();
}

async function exportNameErrors(source: string) {
  const missing: string[] = [];

  for (const fact of ontologyFacts(source)) {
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

  return missing;
}

function publicInterfaceBaselineErrors(source: string, baseline: ApiBaseline) {
  const library = baseline.surfaces?.library ?? {};
  const errors: string[] = [];

  for (const fact of ontologyFacts(source)) {
    if (!/ a cj:PublicInterface ;/.test(fact.subject)) {
      continue;
    }

    const names = literals(fact, "exportName");
    const arities = integerLiterals(fact, "arity");

    if (names.length !== 1) {
      errors.push(`${fact.subject} has ${names.length} exportName values`);
      continue;
    }

    if (arities.length !== 1) {
      errors.push(`${fact.subject} has ${arities.length} arity values`);
      continue;
    }

    const [name = ""] = names;
    const arity = Number(arities[0]);
    const entry = library[name];

    if (!entry) {
      errors.push(`${fact.subject} exportName ${name} is absent from api.json`);
      continue;
    }

    if (entry.type !== "function") {
      errors.push(
        `${fact.subject} ${name} api.json type ${String(entry.type)} is not function`
      );
    }

    if (entry.arity !== arity) {
      errors.push(
        `${fact.subject} ${name} arity ${arity} does not match api.json ${String(entry.arity)}`
      );
    }
  }

  return errors;
}

function laneErrors(source: string, wired: readonly string[]) {
  const sourceFacts = ontologyFacts(source);
  const errors: string[] = [];
  const known = new Set(wired);
  const laneFacts = new Map<string, string>();
  const counts = new Map<string, number>();

  for (const fact of sourceFacts) {
    const [laneId] = literals(fact, "laneId");

    if (!laneId) {
      continue;
    }

    laneFacts.set(factSubject(fact), laneId);
    counts.set(laneId, (counts.get(laneId) ?? 0) + 1);

    if (!known.has(laneId)) {
      errors.push(`${factSubject(fact)} has unknown laneId ${laneId}`);
    }
  }

  for (const [laneId, count] of counts) {
    if (count > 1) {
      errors.push(`laneId ${laneId} is recorded ${count} times`);
    }
  }

  for (const laneId of known) {
    if (!counts.has(laneId)) {
      errors.push(`wired laneId ${laneId} is not recorded in facts`);
    }
  }

  for (const fact of sourceFacts) {
    if (!/ a cj:LaneSet ;/.test(fact.subject)) {
      continue;
    }

    const subject = factSubject(fact);
    const [countText] = integerLiterals(fact, "laneCount");
    const hasLaneIndex = fact.body.indexOf("cj:hasLane");
    const hasLaneTail =
      hasLaneIndex >= 0
        ? fact.body.slice(hasLaneIndex + "cj:hasLane".length)
        : "";
    const semicolon = hasLaneTail.indexOf(";");
    const hasLaneSegment =
      semicolon >= 0 ? hasLaneTail.slice(0, semicolon) : hasLaneTail;
    const refs = Array.from(
      hasLaneSegment.matchAll(/cj:[A-Za-z0-9_]+/g),
      (match) => match[0]
    );

    if (countText === undefined || Number(countText) !== refs.length) {
      errors.push(
        `${subject} laneCount ${countText ?? "(missing)"} does not match ${refs.length} hasLane refs`
      );
    }

    const expectedPrefix =
      subject === "cj:checkLaneSet"
        ? "check/"
        : subject === "cj:testLaneSet"
          ? "test/"
          : subject === "cj:validateLaneSet"
            ? "validate/"
            : null;

    for (const ref of refs) {
      const laneId = laneFacts.get(ref);

      if (!laneId) {
        errors.push(`${subject} hasLane ${ref} is not a declared lane fact`);
        continue;
      }

      if (expectedPrefix && !laneId.startsWith(expectedPrefix)) {
        errors.push(
          `${subject} hasLane ${ref} laneId ${laneId} is outside ${expectedPrefix}`
        );
      }
    }
  }

  return errors;
}

const optionsFile = "packages/cj/src/cli/options.ts";

function defaultModeFromSource() {
  const match = /export const DEFAULT_MODE:\s*CliMode\s*=\s*"([^"]+)"/.exec(
    readSource(optionsFile)
  );

  return match?.[1] ?? null;
}

interface DefaultModeValue {
  readonly raw: string;
  readonly validType: boolean;
  readonly value: boolean;
}

interface CommandRecord {
  readonly cliFlags: readonly string[];
  readonly defaultModes: readonly DefaultModeValue[];
  readonly subject: string;
}

function parseBooleanToken(raw: string) {
  if (raw === "true" || raw === "false") {
    return { raw, validType: true, value: raw === "true" };
  }

  const typed = /^"(true|false)"\^\^xsd:boolean$/.exec(raw);

  if (typed) {
    return { raw, validType: true, value: typed[1] === "true" };
  }

  return { raw, validType: false, value: false };
}

function defaultModeValues(fact: Fact) {
  return Array.from(
    `${fact.subject}\n${fact.body}`.matchAll(/cj:defaultMode\s+([^\s;]+)/g),
    (match) => parseBooleanToken((match[1] ?? "").replace(/\.$/, ""))
  );
}

function commandRecords(source: string) {
  return parseFacts(source)
    .filter((fact) => / a cj:Command ;/.test(fact.subject))
    .map((fact) => ({
      cliFlags: literals(fact, "cliFlag"),
      defaultModes: defaultModeValues(fact),
      subject: fact.subject.replace(/ a cj:Command ;.*$/, ""),
    }));
}

function factRange(source: string, subject: string) {
  const start = source.search(new RegExp(`^${subject} `, "m"));

  if (start < 0) {
    throw new Error(`fact not found: ${subject}`);
  }

  const end = source.indexOf(" .", start);

  if (end < 0) {
    throw new Error(`unterminated fact: ${subject}`);
  }

  return { end: end + 2, start };
}

function editFact(
  source: string,
  subject: string,
  edit: (block: string) => string
) {
  const { end, start } = factRange(source, subject);

  return `${source.slice(0, start)}${edit(source.slice(start, end))}${source.slice(end)}`;
}

function removeFact(source: string, subject: string) {
  const { end, start } = factRange(source, subject);

  return `${source.slice(0, start)}${source.slice(end)}`;
}

function defaultCommandErrors(source: string, expectedMode: string) {
  const errors: string[] = [];
  const defaults: CommandRecord[] = [];

  for (const command of commandRecords(source)) {
    if (command.defaultModes.length > 1) {
      errors.push(
        `${command.subject} has ${command.defaultModes.length} defaultMode values`
      );
    }

    for (const mode of command.defaultModes) {
      if (!mode.validType) {
        errors.push(
          `${command.subject} defaultMode ${mode.raw} is not xsd:boolean`
        );
      }
    }

    if (command.defaultModes.some((mode) => mode.validType && mode.value)) {
      defaults.push(command);
    }
  }

  if (defaults.length !== 1) {
    errors.push(
      `expected exactly one default command, found ${defaults.length}`
    );
    return errors;
  }

  const [defaultCommand] = defaults;
  const flag = defaultCommand?.cliFlags[0];

  if (flag !== `--${expectedMode}`) {
    errors.push(
      `default command ${defaultCommand?.subject} cliFlag ${flag ?? "(none)"} does not match --${expectedMode}`
    );
  }

  return errors;
}

function repositoryFiles() {
  const files: string[] = [];

  function visit(directory: string) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (REPOSITORY_SKIP_DIRS.has(entry.name) || entry.isSymbolicLink()) {
        continue;
      }

      const absolute = path.join(directory, entry.name);

      if (entry.isDirectory()) {
        visit(absolute);
      } else if (entry.isFile()) {
        files.push(path.relative(root, absolute));
      }
    }
  }

  visit(root);
  return files;
}

function evidencePathTokens(text: string) {
  const trimLeadingChars = new Set([
    "(",
    "[",
    "{",
    "`",
    '"',
    "'",
    ")",
    "]",
    ",",
    ";",
    ":",
  ]);
  const trimTrailingChars = new Set([...trimLeadingChars, ".", "。"]);

  return text
    .split(/\s+/)
    .map((token) => {
      let start = 0;
      let end = token.length;

      while (start < end && trimLeadingChars.has(token[start] ?? "")) {
        start++;
      }

      while (end > start && trimTrailingChars.has(token[end - 1] ?? "")) {
        end--;
      }

      const normalized = token.slice(start, end);
      const fragment = normalized.indexOf("#");

      return fragment < 0 ? normalized : normalized.slice(0, fragment);
    })
    .filter(
      (token) =>
        EVIDENCE_FILE_SUFFIXES.some((suffix) => token.endsWith(suffix)) ||
        (token.includes(".{") && token.endsWith("}"))
    );
}

const evidencePathMatches: (
  files: readonly string[],
  token: string,
  sourceFile?: string
) => string[] = (files, token, sourceFile) => {
  let relative = token.split("#", 1)[0] ?? token;

  if (path.isAbsolute(relative)) {
    return [];
  }

  if (relative.startsWith("./") || relative.startsWith("../")) {
    if (!sourceFile) {
      return [];
    }

    relative = path.posix.normalize(
      path.posix.join(path.posix.dirname(sourceFile), relative)
    );

    if (relative === ".." || relative.startsWith("../")) {
      return [];
    }
  }

  const brace = relative.indexOf(".{");

  if (brace >= 0 && relative.endsWith("}")) {
    const prefix = relative.slice(0, brace);
    const extensions = relative.slice(brace + 2, -1).split(",");

    return files.filter((file) =>
      extensions.some((extension) =>
        evidencePathMatches(
          files,
          `${prefix}.${extension}`,
          sourceFile
        ).includes(file)
      )
    );
  }

  const pattern = relative.replaceAll("**/", "*");
  const parts = pattern.split("*").filter(Boolean);

  if (parts.length === 1) {
    return files.filter(
      (file) => file === relative || file.endsWith(`/${relative}`)
    );
  }

  const patterns = [
    pattern,
    ...(pattern.startsWith("packages/") ? [] : [`*${pattern}`]),
  ];

  return files.filter((file) =>
    patterns.some((candidate) => {
      const parts = candidate.split("*").filter(Boolean);
      let cursor = 0;

      for (const [index, part] of parts.entries()) {
        const found = file.indexOf(part, cursor);

        if (
          found < 0 ||
          (index === 0 && !candidate.startsWith("*") && found !== 0) ||
          (index === parts.length - 1 &&
            !candidate.endsWith("*") &&
            !file.endsWith(part))
        ) {
          return false;
        }

        cursor = found + part.length;
      }

      return true;
    })
  );
};

function sourceFileMatches(files: readonly string[], token: string) {
  if (path.isAbsolute(token) || token.split("/").includes("..")) {
    return false;
  }

  return evidencePathMatches(files, token).length > 0;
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
    expect(codeLiteralErrors(readSource(factsFile))).toEqual([]);
  });

  it("registers every resolution reason emitted by call-resolve and dynamic scope", () => {
    const source = readSource(factsFile);
    const emitted = emittedReasonCodes();

    expect(emitted.size).toBeGreaterThan(0);
    expect(unregisteredReasonErrors(source)).toEqual([]);
    expect(staleReasonErrors(source)).toEqual([]);
    expect(
      unregisteredReasonErrors(removeFact(source, "cj:reasonResolutionBudget"))
    ).toEqual(["resolution-budget"]);
  });

  it("names real exports for every recorded public interface", async () => {
    await expect(exportNameErrors(readSource(factsFile))).resolves.toEqual([]);
  });

  it("keeps public interface arity in sync with the API baseline", () => {
    // SAFETY: the API baseline is trusted repository JSON validated by check/api-compat.
    const baseline = JSON.parse(
      readSource("packages/verification/src/vv/baselines/api.json")
    ) as ApiBaseline;

    expect(
      publicInterfaceBaselineErrors(readSource(factsFile), baseline)
    ).toEqual([]);
  });

  it("records exactly the V&V lanes that are wired", () => {
    const wired = [
      ...new Set(
        [...CHECK_LANES, ...TEST_LANES, ...VALIDATE_LANES].map(
          (lane) => lane.id
        )
      ),
    ];

    expect(laneErrors(readSource(factsFile), wired)).toEqual([]);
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

  it("keeps the Command defaultMode SHACL constraints and uniqueness invariant", () => {
    const constraints = readSource("ontology/shapes/cj-shapes.ttl");
    const start = constraints.indexOf("cj:CommandShape");
    const commandConstraints = constraints.slice(
      start,
      constraints.indexOf("cj:TransformPassSourceShape", start)
    );

    expect(commandConstraints).toMatch(/cj:defaultMode[\s\S]*?sh:maxCount 1/);
    expect(commandConstraints).toMatch(
      /cj:defaultMode[\s\S]*?sh:datatype xsd:boolean/
    );
    expect(readSource("ontology/shapes/cj-invariants.sparql")).toMatch(
      /# INV-14[\s\S]*?cj:defaultMode true[\s\S]*?FILTER \(\?defaults = 1\)/
    );
  });

  it("binds the unique default command to the parser DEFAULT_MODE", () => {
    const defaultMode = defaultModeFromSource();

    expect(defaultMode).not.toBeNull();

    const source = readSource(factsFile);
    const defaults = commandRecords(source).filter((command) =>
      command.defaultModes.some((mode) => mode.validType && mode.value)
    );

    expect(defaults).toHaveLength(1);
    expect(defaults[0]?.cliFlags).toContain(`--${defaultMode}`);
    expect(defaultCommandErrors(source, defaultMode ?? "")).toEqual([]);
  });

  it("rejects in-memory default command graph variants", () => {
    const source = readSource(factsFile);
    const defaultMode = defaultModeFromSource() ?? "";
    const zeroDefaults = editFact(source, "cj:defaultCleanCommand", (block) =>
      block.replace("cj:defaultMode true .", "cj:defaultMode false .")
    );
    const multipleDefaults = editFact(
      source,
      "cj:deobfuscateCommand",
      (block) =>
        block.replace("cj:defaultMode false .", "cj:defaultMode true .")
    );
    const wrongDefaultMode = editFact(
      zeroDefaults,
      "cj:deobfuscateCommand",
      (block) =>
        block.replace("cj:defaultMode false .", "cj:defaultMode true .")
    );
    const invalidType = editFact(source, "cj:defaultCleanCommand", (block) =>
      block.replace("cj:defaultMode true .", 'cj:defaultMode "true" .')
    );
    const missingCommandFact = removeFact(source, "cj:defaultCleanCommand");
    const variants: [string, string, RegExp][] = [
      [
        "zero defaults",
        zeroDefaults,
        /expected exactly one default command, found 0/,
      ],
      [
        "multiple defaults",
        multipleDefaults,
        /expected exactly one default command, found 2/,
      ],
      [
        "wrong default mode",
        wrongDefaultMode,
        new RegExp(`does not match --${defaultMode}`),
      ],
      ["invalid type", invalidType, /is not xsd:boolean/],
      [
        "missing command fact",
        missingCommandFact,
        /expected exactly one default command, found 0/,
      ],
    ];

    for (const [name, variant, expected] of variants) {
      const errors = defaultCommandErrors(variant, defaultMode);

      expect(errors, name).not.toEqual([]);
      expect(errors.join("\n"), name).toMatch(expected);
    }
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

  it("binds every fact source to the SHACL source-file schema and repository", () => {
    const source = readSource(factsFile);
    const pattern = sourceFilePattern();

    expect(sourceFileErrors(source)).toEqual([]);
    expect(pattern.test("docs/status-registry.md")).toBe(true);
    expect(pattern.test(".github/scripts/assert-baseline-rationale.mjs")).toBe(
      true
    );
    expect(pattern.test("corpus/real/manifest.json")).toBe(false);
    expect(pattern.test("../outside.ts")).toBe(false);
  });

  it("resolves object-property references and referenced test files", () => {
    const source = readSource(factsFile);

    expect(objectReferenceErrors(source)).toEqual([]);
    expect(testReferenceErrors(source)).toEqual([]);
  });

  it("rejects in-memory fact source drift and schema violations", () => {
    const source = readSource(factsFile);
    const renameSource = editFact(source, "cj:libraryModule", (block) =>
      block.replace(
        'cj:sourceFile "packages/cj/src/index.ts"',
        'cj:sourceFile "packages/cj/src/renamed-index.ts"'
      )
    );
    const missingSource = editFact(source, "cj:libraryModule", (block) =>
      block
        .split("\n")
        .filter((line) => !line.includes("cj:sourceFile"))
        .join("\n")
    );
    const outsideSchema = editFact(source, "cj:libraryModule", (block) =>
      block.replace(
        'cj:sourceFile "packages/cj/src/index.ts"',
        'cj:sourceFile "corpus/real/manifest.json"'
      )
    );
    const escapeSource = editFact(source, "cj:libraryModule", (block) =>
      block.replace(
        'cj:sourceFile "packages/cj/src/index.ts"',
        'cj:sourceFile "../outside.ts"'
      )
    );
    const variants: [string, string, RegExp][] = [
      ["renamed source", renameSource, /does not resolve/],
      ["missing source", missingSource, /sourceFile values \(expected 1\)/],
      ["outside schema", outsideSchema, /outside the SHACL source-file schema/],
      ["escape source", escapeSource, /outside the SHACL source-file schema/],
    ];

    for (const [name, variant, expected] of variants) {
      const errors = sourceFileErrors(variant);

      expect(errors, name).not.toEqual([]);
      expect(errors.join("\n"), name).toMatch(expected);
    }
  });

  it("rejects stale source exports, code literals, test paths, facts and relations", async () => {
    const source = readSource(factsFile);
    const wired = [
      ...new Set(
        [...CHECK_LANES, ...TEST_LANES, ...VALIDATE_LANES].map(
          (lane) => lane.id
        )
      ),
    ];
    // SAFETY: the API baseline is trusted repository JSON validated by check/api-compat.
    const baseline = JSON.parse(
      readSource("packages/verification/src/vv/baselines/api.json")
    ) as ApiBaseline;
    const renamedExport = editFact(source, "cj:deobfuscateExport", (block) =>
      block.replace(
        'cj:exportName "deobfuscate"',
        'cj:exportName "deobfuscateRenamed"'
      )
    );
    const renamedReason = editFact(
      source,
      "cj:reasonMissingCallPath",
      (block) =>
        block.replace(
          'cj:reasonCode "missing-call-path"',
          'cj:reasonCode "renamed-call-path"'
        )
    );
    const reasonErrors = codeLiteralErrors(renamedReason);

    expect(reasonErrors).toHaveLength(1);
    expect(reasonErrors[0]).toContain('cj:reasonCode "renamed-call-path"');

    const renamedTest = editFact(source, "cj:testStage", (block) =>
      block.replace(
        "packages/verification/src/source-layout.test.ts",
        "packages/verification/src/renamed-source-layout.test.ts"
      )
    );
    const wrongArity = editFact(source, "cj:deobfuscateExport", (block) =>
      block.replace("cj:arity 1 ;", "cj:arity 2 ;")
    );
    const renamedLane = editFact(source, "cj:checkFormatLane", (block) =>
      block.replace(
        'cj:laneId "check/format"',
        'cj:laneId "check/format-renamed"'
      )
    );
    const wrongLaneCount = editFact(source, "cj:checkLaneSet", (block) =>
      block.replace("cj:laneCount 13 ;", "cj:laneCount 12 ;")
    );
    const danglingDoc = editFact(
      source,
      "cj:analysisIrHardeningComponent",
      (block) => block.replace("cj:analysisIrDoc", "cj:missingDoc")
    );

    await expect(exportNameErrors(renamedExport)).resolves.toEqual([
      "packages/restore/src/deobfuscate.ts does not export deobfuscateRenamed",
    ]);
    expect(testReferenceErrors(renamedTest)).toHaveLength(1);
    expect(testReferenceErrors(renamedTest)[0]).toContain(
      "test reference packages/verification/src/renamed-source-layout.test.ts does not resolve"
    );
    expect(
      publicInterfaceBaselineErrors(wrongArity, baseline).join("\n")
    ).toMatch(/arity 2 does not match api\.json 1/);
    expect(
      publicInterfaceBaselineErrors(renamedExport, baseline).join("\n")
    ).toMatch(/absent from api\.json/);
    expect(laneErrors(renamedLane, wired)).toContain(
      "cj:checkFormatLane has unknown laneId check/format-renamed"
    );
    expect(laneErrors(renamedLane, wired)).toContain(
      "wired laneId check/format is not recorded in facts"
    );
    expect(laneErrors(wrongLaneCount, wired).join("\n")).toMatch(
      /laneCount 12 does not match 13 hasLane refs/
    );
    expect(objectReferenceErrors(danglingDoc)).toContain(
      "cj:analysisIrHardeningComponent cj:documentedIn references undeclared cj:missingDoc"
    );
  });

  it("resolves source and evidence files within the repository", () => {
    const files = repositoryFiles();
    const source = readSource(factsFile);

    expect(pathErrors(source)).toEqual([]);
    expect(
      sourceFileMatches(files, path.resolve(root, "..", "escape.ts"))
    ).toBe(false);
    expect(
      evidencePathMatches(
        files,
        "../../../../../README.md",
        "packages/verification/src/vv/index.ts"
      )
    ).toEqual([]);
  });
});
