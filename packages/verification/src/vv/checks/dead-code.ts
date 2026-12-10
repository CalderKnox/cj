import fs from "node:fs";

import traverseModule from "@babel/traverse";

import { listSourceFiles, rel } from "../harness/files.js";
import { parseCode } from "../harness/static-analysis.js";

const traverse = traverseModule.default ?? traverseModule;

/** 死代码检查：未被引用的 import / 顶层声明。导出与下划线前缀视为使用。 */
export const deadCodeLane = {
  id: "check/dead-code",
  label: "死代码检查",
  category: "check",
  async run(ctx) {
    const config = ctx.config.check.deadCode;
    const roots = config.includeTests
      ? ["packages", "scripts", "tests"]
      : ["packages", "scripts"];
    const files = listSourceFiles(ctx.cwd, roots);
    const findings = [];

    for (const file of files) {
      const relative = rel(ctx.cwd, file);

      const parsed = parseCode(fs.readFileSync(file, "utf-8"), {
        sourceType: "unambiguous",
        filename: file,
      });

      if (!parsed.ok) {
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
        errors > config.maxErrors || warnings > config.maxWarnings
          ? "fail"
          : "pass",
      summary: {
        files: files.length,
        errors,
        warnings,
        maxErrors: config.maxErrors,
        maxWarnings: config.maxWarnings,
      },
      findings,
    };
  },
};

/** 从已解析的 TypeScript / JavaScript Program 收集未使用顶层绑定。 */
export function collectDeadCodeFindings(ast, relative) {
  let programPath = null;
  traverse(ast, {
    Program(path) {
      path.scope.crawl();
      programPath = path;
      path.stop();
    },
  });

  if (!programPath) {
    return [];
  }

  const exported = collectExportedNames(ast);
  const imported = collectImportedNames(ast);
  const typeReferences = collectTypeReferences(ast);
  const findings = [];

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

function collectImportedNames(ast) {
  const names = new Set();

  traverse(ast, {
    ImportDeclaration(path) {
      for (const specifier of path.node.specifiers) {
        names.add(specifier.local.name);
      }
    },
  });

  return names;
}

function collectExportedNames(ast) {
  const names = new Set();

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
        if (declaration.id?.name) {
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
        if (specifier.local?.name) {
          names.add(specifier.local.name);
        }
      }
    },
    ExportDefaultDeclaration(path) {
      const { declaration } = path.node;

      if (declaration?.id?.name) {
        names.add(declaration.id.name);
      }
    },
  });

  return names;
}

/** 收集 TypeScript 类型位置的名称引用；Babel scope 不把这些算入 referencePaths。 */
function collectTypeReferences(ast) {
  const names = new Set();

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

function addEntityName(node, names) {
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

function addExpressionName(node, names) {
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
