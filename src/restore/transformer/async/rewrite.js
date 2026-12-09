import * as t from "@babel/types";

/**
 * 生成 async 函数的新函数体。只构造 AST，不修改原节点；调用方在记录
 * accept 之后才替换 body。
 *
 * @param {import("@babel/traverse").NodePath} functionPath
 * @param {object} chain `parseChain()` 的结果
 * @returns {object | null}
 */
export function buildRewrittenBody(functionPath, chain) {
  if (chain.links.length === 0) {
    return null;
  }

  const valueName = uniqueName(functionPath, "__cjAsyncValue");
  const errorName = uniqueName(functionPath, "__cjAsyncError");
  const valueId = () => t.identifier(valueName);
  const assignment = (right) =>
    t.expressionStatement(
      t.assignmentExpression("=", valueId(), t.awaitExpression(right))
    );

  let prefix = [];
  let initialized = false;

  for (const link of chain.links) {
    if (!initialized) {
      prefix.push(assignment(chain.rootPath.node));
      initialized = true;
    }

    const callback = link.callbackPath.node;

    if (link.type === "then") {
      prefix.push(
        assignment(t.callExpression(callback, [t.identifier(valueName)]))
      );
      continue;
    }

    if (link.type === "catch") {
      prefix = [
        t.tryStatement(
          t.blockStatement(prefix),
          t.catchClause(
            t.identifier(errorName),
            t.blockStatement([
              assignment(t.callExpression(callback, [t.identifier(errorName)])),
            ])
          )
        ),
      ];
      continue;
    }

    prefix = [
      t.tryStatement(
        t.blockStatement(prefix),
        null,
        t.blockStatement([
          t.expressionStatement(
            t.awaitExpression(t.callExpression(callback, []))
          ),
        ])
      ),
    ];
  }

  prefix.push(t.returnStatement(valueId()));

  if (!initialized) {
    return null;
  }

  return t.blockStatement(
    [
      t.variableDeclaration("var", [
        t.variableDeclarator(t.identifier(valueName)),
      ]),
      ...prefix,
    ],
    functionPath.node.body.directives
  );
}

/** 在候选函数子树内选择一个未被使用的标识符名。 */
function uniqueName(functionPath, base) {
  const taken = new Set();

  functionPath.traverse({
    Identifier(path) {
      taken.add(path.node.name);
    },
  });

  if (functionPath.node.id) {
    taken.add(functionPath.node.id.name);
  }

  let name = base;
  let index = 0;

  while (taken.has(name)) {
    index += 1;
    name = `${base}${index}`;
  }

  return name;
}
