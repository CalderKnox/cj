import traverse from "@babel/traverse";
import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import { buildContract, checkContract } from "../../../model/contract.js";
import { factoryRefusal, literalRequireKey } from "../factory-graph.js";
import { WEBPACK_INTERNAL_PREFIX } from "./constants.js";
import type { JsonObject } from "./constants.js";

/** A webpack refusal with the fields required by the emitter. */
export interface WebpackRefusal {
  readonly ok: false;
  readonly reason: string;
  readonly code: string;
  readonly message: string;
  readonly evidence?: unknown;
}

/** Factory metadata needed while emitting an unpacked module. */
export interface WebpackFactory {
  readonly requireName: string | null;
  readonly paramNames: readonly string[];
}

/** Accepted webpack analysis handed to the emitter. */
export interface WebpackAnalysis {
  readonly ok: true;
  readonly programPath: NodePath<t.Program>;
  readonly order: readonly string[];
  readonly factories: ReadonlyMap<
    string,
    { readonly functionNode: t.FunctionExpression | t.ArrowFunctionExpression }
  >;
  readonly modules: ReadonlyMap<string, { readonly factory: WebpackFactory }>;
  readonly edgeCount: number;
  readonly roots: readonly unknown[];
  readonly completionFromReturn: boolean;
  readonly completionTargetKey?: string | null;
}

/** Successfully built replacement statements and evidence. */
export interface BuiltWebpack {
  readonly ok: true;
  readonly statements: t.Statement[];
  readonly evidence: JsonObject;
}

/**
 * 构建解包后的 Program 语句，并在应用前用 P3-A 的 internalBindings 契约
 * 自证：新增顶层绑定只能是未被观测的 `let`。
 */
export function buildUnpacked(
  programPath: NodePath<t.Program>,
  analysis: WebpackAnalysis
) {
  const usedNames = collectReservedNames(programPath.node);
  const internalNames = new Map<string, string>();

  for (const key of analysis.order) {
    internalNames.set(key, makeInternalName(key, usedNames));
  }

  const statements = [];
  const declarators = [];

  for (const key of analysis.order) {
    const internalName = internalNames.get(key);

    if (!internalName) {
      return refusal(
        "resolver",
        "internal-binding-missing",
        "内部绑定名无法生成"
      );
    }

    declarators.push(t.variableDeclarator(t.identifier(internalName)));
  }

  if (declarators.length > 0) {
    statements.push(t.variableDeclaration("let", declarators));
  }

  for (const key of analysis.order) {
    const entry = analysis.factories.get(key);
    const module = analysis.modules.get(key);

    if (!entry || !module) {
      return refusal(
        "resolver",
        "module-record-missing",
        "模块表与 factory 图不一致"
      );
    }

    const factory = module.factory;
    let bodyStatements: t.Statement[];

    try {
      bodyStatements = cloneFactoryStatements(entry, factory, internalNames);
    } catch {
      return refusal(
        "resolver",
        "factory-clone-failed",
        "factory 体在解包构建阶段无法证明"
      );
    }

    const internalName = internalNames.get(key);

    if (!internalName) {
      return refusal(
        "resolver",
        "internal-binding-missing",
        "内部绑定名无法生成"
      );
    }

    statements.push(
      buildModuleBlock({
        bodyStatements,
        internalName,
        paramNames: factory.paramNames,
      })
    );
  }

  // 保持 wrapper 的可观测完成值：若入口 require 的返回值被丢弃（webpack 5
  // 的裸表达式调用），解包后的最后一条语句（exports 赋值）会意外产生对象
  // 完成值；补 `void 0;` 恢复 undefined。webpack 4 的 `return require(...)`
  // 保留 exports 完成值，无需追加。返回入口被更早根模块作为依赖先序展开时
  // 不会落在最后，需显式读出其内部绑定以恢复完成值。
  if (analysis.completionFromReturn) {
    const targetKey = analysis.completionTargetKey;

    if (targetKey != null && analysis.order.at(-1) !== targetKey) {
      const targetName = internalNames.get(targetKey);

      if (!targetName) {
        return refusal(
          "resolver",
          "internal-binding-missing",
          "返回入口的内部绑定名无法生成"
        );
      }

      statements.push(t.expressionStatement(t.identifier(targetName)));
    }
  } else {
    statements.push(
      t.expressionStatement(t.unaryExpression("void", t.numericLiteral(0)))
    );
  }

  const plan = { added: [...internalNames.values()] };
  const inputContract = buildContract(resolveInputFile(programPath), {
    internalBindings: plan,
  });
  const outputFile = t.file(
    t.program(
      statements,
      programPath.node.directives ?? [],
      programPath.node.sourceType
    )
  );
  const contract = checkContract(inputContract, outputFile, null, {
    internalBindings: plan,
  });

  if (!contract.ok) {
    return refusal(
      "contract",
      contract.failure?.code ?? "contract-violation",
      contract.failure?.message ?? "内部绑定契约校验失败",
      contract.failure?.reason
        ? { contractReason: contract.failure.reason }
        : undefined
    );
  }

  const built: BuiltWebpack = {
    ok: true,
    statements,
    evidence: {
      modules: analysis.order.length,
      edges: analysis.edgeCount,
      roots: analysis.roots.length,
      internalBindings: internalNames.size,
    },
  };

  return built;
}

function buildModuleBlock({
  bodyStatements,
  internalName,
  paramNames,
}: {
  readonly bodyStatements: readonly t.Statement[];
  readonly internalName: string;
  readonly paramNames: readonly string[];
}) {
  const moduleName = paramNames[0] ?? null;
  const exportsName = paramNames[1] ?? null;
  const block: t.Statement[] = [];

  if (moduleName) {
    block.push(
      t.variableDeclaration("let", [
        t.variableDeclarator(
          t.identifier(moduleName),
          t.objectExpression([
            t.objectProperty(t.identifier("exports"), t.objectExpression([])),
          ])
        ),
      ])
    );

    if (exportsName) {
      block.push(
        t.variableDeclaration("let", [
          t.variableDeclarator(
            t.identifier(exportsName),
            t.memberExpression(
              t.identifier(moduleName),
              t.identifier("exports")
            )
          ),
        ])
      );
    }
  }

  block.push(...bodyStatements);
  block.push(
    t.expressionStatement(
      t.assignmentExpression(
        "=",
        t.identifier(internalName),
        moduleName
          ? t.memberExpression(
              t.identifier(moduleName),
              t.identifier("exports")
            )
          : t.objectExpression([])
      )
    )
  );

  return t.blockStatement(block);
}

/**
 * 克隆 factory body，顶层 `var` 转块级 `let`，并把已证明的 require 调用
 * 替换为对应模块的内部 exports 绑定。任何未证明的调用直接抛出，由外层
 * fail-closed 捕获。
 */
function cloneFactoryStatements(
  entry: {
    readonly functionNode: t.FunctionExpression | t.ArrowFunctionExpression;
  },
  factory: WebpackFactory,
  internalNames: ReadonlyMap<string, string>
) {
  const functionClone = t.cloneNode(entry.functionNode, true);

  if (!t.isBlockStatement(functionClone.body)) {
    throw new Error("webpack factory must have a block body");
  }

  for (const statement of functionClone.body.body) {
    if (t.isVariableDeclaration(statement) && statement.kind === "var") {
      statement.kind = "let";
    }
  }

  const requireName = factory.requireName;

  if (requireName) {
    const file = t.file(t.program([t.expressionStatement(functionClone)]));

    traverse(file, {
      CallExpression(path) {
        const { callee } = path.node;

        if (!t.isIdentifier(callee) || callee.name !== requireName) {
          return;
        }

        const binding = path.scope.getBinding(requireName);

        if (!binding || binding.scope?.path?.node !== functionClone) {
          return;
        }

        const key = literalRequireKey(path.node.arguments[0]);
        const internalName = key == null ? null : internalNames.get(key);

        if (!internalName) {
          throw new Error("unproven webpack require edge");
        }

        path.replaceWith(t.identifier(internalName));
      },
    });
  }

  return functionClone.body.body;
}

function collectReservedNames(programNode: t.Program) {
  const names = new Set<string>();

  t.traverseFast(programNode, (node) => {
    if (t.isIdentifier(node)) {
      names.add(node.name);
    } else if (t.isStringLiteral(node)) {
      names.add(node.value);
    }
  });

  return names;
}

function makeInternalName(key: string, usedNames: Set<string>) {
  const suffix = String(key).replaceAll(/[^A-Za-z0-9_$]/g, "_");
  const base = `${WEBPACK_INTERNAL_PREFIX}${suffix}__`;
  let name = base;
  let counter = 1;

  while (usedNames.has(name)) {
    name = `${base}_${counter}__`;
    counter += 1;
  }

  usedNames.add(name);

  return name;
}

function resolveInputFile(programPath: NodePath<t.Program>) {
  const parent = programPath.parent;

  if (parent?.type === "File" && parent.program === programPath.node) {
    return parent;
  }

  return t.file(t.cloneNode(programPath.node, true));
}

function refusal(...args: Parameters<typeof factoryRefusal>) {
  const refusalValue: WebpackRefusal = factoryRefusal(...args);

  return refusalValue;
}
