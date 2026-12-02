import fs from "node:fs";

import traverseModule from "@babel/traverse";

import { listJavaScriptFiles, rel } from "../harness/files.js";
import { parseCode } from "../harness/static-analysis.js";

const traverse = traverseModule.default ?? traverseModule;

/** 死代码检查：未被引用的 import / 顶层声明。导出与下划线前缀视为使用。 */
export const deadCodeLane = {
  id: "check/dead-code",
  label: "死代码检查",
  category: "check",
  async run(ctx) {
    const config = ctx.config.check.deadCode;
    const roots = config.includeTests ? ["src", "tests"] : ["src"];
    const files = listJavaScriptFiles(ctx.cwd, roots);
    const findings = [];

    for (const file of files) {
      const relative = rel(ctx.cwd, file);

      const parsed = parseCode(fs.readFileSync(file, "utf-8"), {
        sourceType: "unambiguous",
      });

      if (!parsed.ok) {
        continue;
      }

      let programPath = null;
      traverse(parsed.ast, {
        Program(path) {
          path.scope.crawl();
          programPath = path;
          path.stop();
        },
      });

      if (!programPath) {
        continue;
      }

      const exported = collectExportedNames(parsed.ast);

      for (const [name, binding] of Object.entries(
        programPath.scope.bindings
      )) {
        if (exported.has(name) || name.startsWith("_")) {
          continue;
        }

        if (binding.kind === "param") {
          continue;
        }

        const unused =
          binding.referencePaths.length === 0 &&
          binding.constantViolations.length === 0;

        if (!unused) {
          continue;
        }

        const isImport = binding.kind === "module";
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

function collectExportedNames(ast) {
  const names = new Set();

  traverse(ast, {
    ExportNamedDeclaration(path) {
      const { declaration } = path.node;

      if (
        declaration?.type === "FunctionDeclaration" ||
        declaration?.type === "ClassDeclaration"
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
