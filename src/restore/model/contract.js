import * as t from "@babel/types";

import { hashJson } from "../../engine/hash.js";

/**
 * 结构契约：重建前后必须逐项保持的静态不变量。
 *
 * 这些不变量覆盖“结构删除不应触碰”的部分：
 * - **directives**：Program 的指令序言（strict / custom directives）；
 * - **moduleLinkage**：import / export 的源、说明符与声明名字；
 * - **programBindings**：脚本顶层 / 模块顶层的绑定名字集合。
 *
 * 语义等价本身由守卫 + 差分执行保证；这里拒绝的是“证明之外”的结构漂移。
 *
 * @param {import("@babel/types").File} ast
 */
export function buildContract(ast) {
  return {
    directives: ast.program.directives.map(
      (directive) => directive.value.value
    ),
    moduleLinkage: collectModuleLinkage(ast.program.body),
    programBindings: collectProgramBindings(ast.program.body),
  };
}

/**
 * 对比输入 / 输出契约。
 *
 * @param {ReturnType<typeof buildContract>} input
 * @param {import("@babel/types").File | null} outputAst
 * @param {string | null} [forcedFailure] 仅用于故障注入测试
 * @returns {{
 *   ok: boolean,
 *   checks: Record<string, "pass" | "fail">,
 *   failure: null | { check: string, code: string, message: string },
 * }}
 */
export function checkContract(input, outputAst, forcedFailure = null) {
  if (forcedFailure) {
    return failure(forcedFailure, "forced failure for fault-injection test");
  }

  if (!outputAst) {
    return failure("parse", "重建结果无法解析");
  }

  const output = buildContract(outputAst);

  for (const check of ["directives", "moduleLinkage", "programBindings"]) {
    if (hashJson(input[check]) !== hashJson(output[check])) {
      return failure(check, `重建改变了 ${check} 契约`);
    }
  }

  return {
    ok: true,
    checks: {
      parse: "pass",
      directives: "pass",
      moduleLinkage: "pass",
      programBindings: "pass",
    },
    failure: null,
  };
}

function failure(check, message) {
  return {
    ok: false,
    checks: {
      parse: check === "parse" ? "fail" : "pass",
      directives: check === "directives" ? "fail" : "pass",
      moduleLinkage: check === "moduleLinkage" ? "fail" : "pass",
      programBindings: check === "programBindings" ? "fail" : "pass",
    },
    failure: { check, code: "contract-violation", message },
  };
}

function collectModuleLinkage(body) {
  const entries = [];

  for (const node of body) {
    if (t.isImportDeclaration(node)) {
      entries.push({
        type: "import",
        source: node.source.value,
        importKind: node.importKind ?? "value",
        specifiers: node.specifiers.map(describeSpecifier),
      });
      continue;
    }

    if (t.isExportNamedDeclaration(node)) {
      entries.push({
        type: "export-named",
        source: node.source ? node.source.value : null,
        exportKind: node.exportKind ?? "value",
        declaration: node.declaration
          ? declarationNames(node.declaration)
          : null,
        specifiers: node.specifiers.map((specifier) => ({
          kind: specifier.type,
          local: specifier.local?.name ?? null,
          exported:
            specifier.exported?.name ?? specifier.exported?.value ?? null,
        })),
      });
      continue;
    }

    if (t.isExportDefaultDeclaration(node)) {
      entries.push({
        type: "export-default",
        declarationType: node.declaration.type,
        name: node.declaration.id?.name ?? null,
      });
      continue;
    }

    if (t.isExportAllDeclaration(node)) {
      entries.push({
        type: "export-all",
        source: node.source.value,
        exported: node.exported?.name ?? node.exported?.value ?? null,
      });
    }
  }

  return entries;
}

function describeSpecifier(specifier) {
  if (t.isImportDefaultSpecifier(specifier)) {
    return {
      kind: "default",
      local: specifier.local.name,
      imported: "default",
    };
  }

  if (t.isImportNamespaceSpecifier(specifier)) {
    return { kind: "namespace", local: specifier.local.name, imported: "*" };
  }

  return {
    kind: "named",
    local: specifier.local.name,
    imported: specifier.imported?.name ?? specifier.imported?.value ?? null,
    importKind: specifier.importKind ?? "value",
  };
}

function collectProgramBindings(body) {
  const names = new Set();

  for (const node of body) {
    if (t.isVariableDeclaration(node)) {
      for (const name of Object.keys(t.getBindingIdentifiers(node))) {
        names.add(name);
      }

      continue;
    }

    if (t.isFunctionDeclaration(node) || t.isClassDeclaration(node)) {
      if (node.id) {
        names.add(node.id.name);
      }

      continue;
    }

    if (t.isImportDeclaration(node)) {
      for (const specifier of node.specifiers) {
        names.add(specifier.local.name);
      }

      continue;
    }

    if (t.isExportNamedDeclaration(node) && node.declaration) {
      for (const name of declarationNames(node.declaration)) {
        names.add(name);
      }

      continue;
    }

    if (t.isExportDefaultDeclaration(node)) {
      const { declaration } = node;

      if (
        (t.isFunctionDeclaration(declaration) ||
          t.isClassDeclaration(declaration)) &&
        declaration.id
      ) {
        names.add(declaration.id.name);
      }
    }
  }

  return [...names].sort();
}

function declarationNames(declaration) {
  if (t.isVariableDeclaration(declaration)) {
    return Object.keys(t.getBindingIdentifiers(declaration)).sort();
  }

  if (declaration.id) {
    return [declaration.id.name];
  }

  return [];
}
