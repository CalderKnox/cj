import fs from "node:fs";

import traverseModule from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import {
  collectProductionFiles,
  collectSourceFiles,
  rel,
} from "../harness/files.js";
import {
  missingRootFindings,
  parseErrorFinding,
  parseSource,
} from "./shared.js";
import type { CheckContext, CheckLane, Finding } from "./shared.js";

const traverse = traverseModule;

/** 死代码检查：未被引用的 import / 顶层声明。导出与下划线前缀视为使用。 */
export const deadCodeLane = {
  id: "check/dead-code",
  label: "死代码检查",
  category: "check",
  async run(ctx: CheckContext) {
    const config = ctx.config.check.deadCode;
    const { files, missingRoots } = config.includeTests
      ? collectSourceFiles(ctx.cwd, ["packages", "scripts"])
      : collectProductionFiles(ctx.cwd, ["packages", "scripts"]);
    const findings: Finding[] = missingRootFindings(missingRoots);
    let parseErrors = 0;

    for (const file of files) {
      const relative = rel(ctx.cwd, file);

      const parsed = parseSource(fs.readFileSync(file, "utf-8"), {
        sourceType: "unambiguous",
        filename: file,
      });

      if (!parsed.ok) {
        parseErrors++;
        findings.push(parseErrorFinding(relative, parsed.error));
        continue;
      }

      findings.push(...collectDeadCodeFindings(parsed.ast, relative));
    }

    const errors = findings.filter(
      (entry) => entry.severity === "error"
    ).length;

    const warnings = findings.filter(
      (entry) => entry.severity === "warn"
    ).length;

    return {
      status:
        parseErrors > 0 ||
        errors > config.maxErrors ||
        warnings > config.maxWarnings ||
        missingRoots.length > 0
          ? "fail"
          : "pass",
      summary: {
        files: files.length,
        parsed: files.length - parseErrors,
        parseErrors,
        errors,
        warnings,
        maxErrors: config.maxErrors,
        maxWarnings: config.maxWarnings,
      },
      findings,
    };
  },
} satisfies CheckLane;

interface ProgramPathState {
  programPath: NodePath<t.Program> | null;
}

/**
 * 从已解析的 TypeScript / JavaScript Program 收集未使用顶层绑定。
 *
 * @param ast - 已解析的 Program 节点。
 * @param relative - 文件相对路径，用于 finding。
 * @returns 未使用绑定对应的 findings。
 */
export function collectDeadCodeFindings(ast: t.Node, relative: string) {
  const state: ProgramPathState = { programPath: null };
  traverse(ast, {
    Program(path) {
      path.scope.crawl();
      state.programPath = path;
      path.stop();
    },
  });

  const programPath = state.programPath;

  if (!programPath) {
    return [];
  }

  const exported = collectExportedNames(ast);
  const imported = collectImportedNames(ast);
  const typeReferences = collectTypeReferences(ast);
  const findings: Finding[] = [];

  for (const [name, binding] of Object.entries(programPath.scope.bindings)) {
    if (exported.has(name) || name.startsWith("_")) {
      continue;
    }

    if (binding.kind === "param") {
      continue;
    }

    const unused =
      binding.referencePaths.length === 0 &&
      binding.constantViolations.length === 0 &&
      !typeReferences.has(name);

    if (!unused) {
      continue;
    }

    const isImport = binding.kind === "module" || imported.has(name);
    findings.push({
      severity: isImport ? "error" : "warn",
      code: isImport ? "unused-import" : "unused-binding",
      file: relative,
      line: binding.identifier?.loc?.start?.line ?? null,
      message: isImport
        ? `未使用的 import: ${name}`
        : `未使用的顶层声明: ${name}`,
    });
  }

  return findings;
}

function collectImportedNames(ast: t.Node) {
  const names = new Set<string>();

  traverse(ast, {
    ImportDeclaration(path) {
      for (const specifier of path.node.specifiers) {
        names.add(specifier.local.name);
      }
    },
  });

  return names;
}

function collectExportedNames(ast: t.Node) {
  const names = new Set<string>();

  traverse(ast, {
    ExportNamedDeclaration(path) {
      const { declaration } = path.node;

      if (
        declaration?.type === "FunctionDeclaration" ||
        declaration?.type === "ClassDeclaration" ||
        declaration?.type === "TSInterfaceDeclaration" ||
        declaration?.type === "TSTypeAliasDeclaration" ||
        declaration?.type === "TSEnumDeclaration" ||
        declaration?.type === "TSModuleDeclaration" ||
        declaration?.type === "TSDeclareFunction"
      ) {
        if (declaration.id && t.isIdentifier(declaration.id)) {
          names.add(declaration.id.name);
        }
      }

      if (declaration?.type === "VariableDeclaration") {
        for (const declarator of declaration.declarations) {
          if (declarator.id?.type === "Identifier") {
            names.add(declarator.id.name);
          }
        }
      }

      for (const specifier of path.node.specifiers ?? []) {
        if (
          specifier.type === "ExportSpecifier" &&
          t.isIdentifier(specifier.local)
        ) {
          names.add(specifier.local.name);
        }
      }
    },
    ExportDefaultDeclaration(path) {
      const { declaration } = path.node;

      const id =
        t.isFunctionDeclaration(declaration) ||
        t.isClassDeclaration(declaration) ||
        t.isTSDeclareFunction(declaration)
          ? declaration.id
          : null;

      if (id && t.isIdentifier(id)) {
        names.add(id.name);
      }
    },
  });

  return names;
}

/**
 * 收集 TypeScript 类型位置的名称引用；Babel scope 不把这些算入 referencePaths。
 *
 * @param ast - 已解析的 Program 节点。
 * @returns 类型位置引用到的名称集合。
 */
function collectTypeReferences(ast: t.Node) {
  const names = new Set<string>();

  traverse(ast, {
    TSTypeReference(path) {
      addEntityName(path.node.typeName, names);
    },
    TSTypeQuery(path) {
      addEntityName(path.node.exprName, names);
    },
    TSInterfaceHeritage(path) {
      addExpressionName(path.node.expression, names);
    },
    TSClassImplements(path) {
      addExpressionName(path.node.expression, names);
    },
  });

  return names;
}

function addEntityName(node: t.Node | null | undefined, names: Set<string>) {
  if (!node) {
    return;
  }

  if (node.type === "Identifier") {
    names.add(node.name);
    return;
  }

  if (node.type === "TSQualifiedName") {
    addEntityName(node.left, names);
    addEntityName(node.right, names);
  }
}

function addExpressionName(
  node: t.Node | null | undefined,
  names: Set<string>
) {
  if (!node) {
    return;
  }

  if (node.type === "Identifier") {
    names.add(node.name);
    return;
  }

  if (node.type === "MemberExpression") {
    addExpressionName(node.object, names);
  }
}
