import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";

/** 事实层使用的绑定键表；`createBindingTable()` 满足该接口。 */
export interface BindingKeyTable {
  readonly keyOf: (binding: Binding | null | undefined, name: string) => string;
}

/** 静态分析未精确建模的写入目标绑定集合。 */
export interface UnmodeledWriteKeys {
  /** 解构模式表达式（计算键 / 默认值）中可能写到的绑定。 */
  readonly patternWrites: ReadonlySet<string>;
  /** 声明解构模式自身绑定的目标绑定。 */
  readonly patternDeclarations: ReadonlySet<string>;
  /** 可选链短路时可能被跳过区域中写到的绑定。 */
  readonly optionalSkippedWrites: ReadonlySet<string>;
}

/**
 * 收集 Babel CFG / CJIR op 数据流没有建模的写入位置。
 *
 * - 解构声明 / 赋值 / 循环左侧 / catch / 函数参数的默认值与计算键：
 *   CFG 只建模简单标识符目标的写入，模式表达式里的赋值可能被漏掉；
 * - 声明解构模式自身的绑定目标：op 级 `variable_declarator` 转移只更新
 *   单标识符目标；
 * - 可选链的 `?.` 属性键与实参：对象为空值时这些子表达式根本不会求值，
 *   线性数据流却会把其中的写入当成必然发生。
 *
 * 返回的 key 与 `table.keyOf()` 同源；调用方据此 fail-closed 拒绝相关读取。
 */
export function collectUnmodeledWriteKeys(
  programPath: NodePath<t.Program>,
  table: BindingKeyTable
) {
  const patternWrites = new Set<string>();
  const patternDeclarations = new Set<string>();
  const optionalSkippedWrites = new Set<string>();

  programPath.traverse({
    VariableDeclarator(path) {
      const id = path.get("id");

      if (!id?.node || id.isIdentifier()) {
        return;
      }

      addBindingIdentifierKeys(id, table, patternDeclarations);
      collectExpressionWrites(id, table, patternWrites);
    },
    AssignmentExpression(path) {
      const left = path.get("left");

      if (isPatternNode(left.node)) {
        addWriteTargetKeys(left, table, patternWrites);
        collectExpressionWrites(left, table, patternWrites);
      }
    },
    ForInStatement(path) {
      collectLoopLeft(path.get("left"), table, patternWrites);
    },
    ForOfStatement(path) {
      collectLoopLeft(path.get("left"), table, patternWrites);
    },
    CatchClause(path) {
      const param = path.get("param");

      if (isPatternNode(param.node)) {
        // SAFETY: CatchClause.param is a pattern NodePath when its node is non-null.
        collectExpressionWrites(param as NodePath, table, patternWrites);
      }
    },
    Function(path) {
      for (const param of path.get("params")) {
        if (param?.node && isPatternNode(param.node)) {
          collectExpressionWrites(param, table, patternWrites);
        }
      }
    },
    OptionalCallExpression(path) {
      for (const argument of path.get("arguments")) {
        if (argument?.node) {
          collectExpressionWrites(argument, table, optionalSkippedWrites);
        }
      }
    },
    OptionalMemberExpression(path) {
      if (!path.node.computed) {
        return;
      }

      const property = path.get("property");

      if (property?.node) {
        collectExpressionWrites(property, table, optionalSkippedWrites);
      }
    },
  });

  return { patternWrites, patternDeclarations, optionalSkippedWrites };
}

function isPatternNode(node: t.Node | null | undefined) {
  return Boolean(
    node &&
    (t.isObjectPattern(node) ||
      t.isArrayPattern(node) ||
      t.isAssignmentPattern(node) ||
      t.isRestElement(node))
  );
}

function collectLoopLeft(
  left: NodePath | null | undefined,
  table: BindingKeyTable,
  out: Set<string>
) {
  if (!left?.node) {
    return;
  }

  // 声明式 for-in / for-of 左侧的绑定目标与默认值 / 计算键由声明访问器
  // 与这里共同处理；赋值式左侧的标识符 / 解构目标同样可能绕过 CFG 建模。
  if (left.isVariableDeclaration()) {
    for (const declarator of left.get("declarations")) {
      const id = declarator?.node ? declarator.get("id") : null;

      if (id?.node) {
        addWriteTargetKeys(id, table, out);
        collectExpressionWrites(id, table, out);
      }
    }

    return;
  }

  addWriteTargetKeys(left, table, out);
  collectExpressionWrites(left, table, out);
}

function addBindingIdentifierKeys(
  patternPath: NodePath,
  table: BindingKeyTable,
  out: Set<string>
) {
  for (const name of Object.keys(t.getBindingIdentifiers(patternPath.node))) {
    const binding = patternPath.scope.getBinding(name);
    out.add(table.keyOf(binding ?? null, name));
  }
}

function addWriteTargetKeys(
  targetPath: NodePath | null | undefined,
  table: BindingKeyTable,
  out: Set<string>
) {
  if (!targetPath?.node) {
    return;
  }

  if (targetPath.isIdentifier()) {
    const binding = targetPath.scope.getBinding(targetPath.node.name);
    out.add(table.keyOf(binding ?? null, targetPath.node.name));

    return;
  }

  if (
    targetPath.isMemberExpression() ||
    targetPath.isOptionalMemberExpression()
  ) {
    return;
  }

  addBindingIdentifierKeys(targetPath, table, out);
}

function collectExpressionWrites(
  root: NodePath | null | undefined,
  table: BindingKeyTable,
  out: Set<string>
) {
  if (!root?.node) {
    return;
  }

  recordWriteRoot(root, table, out);
  root.traverse({
    AssignmentExpression(path) {
      addWriteTargetKeys(path.get("left"), table, out);
    },
    UpdateExpression(path) {
      addWriteTargetKeys(path.get("argument"), table, out);
    },
    ForInStatement(path) {
      addWriteTargetKeys(path.get("left"), table, out);
    },
    ForOfStatement(path) {
      addWriteTargetKeys(path.get("left"), table, out);
    },
  });
}

function recordWriteRoot(
  path: NodePath,
  table: BindingKeyTable,
  out: Set<string>
) {
  if (path.isAssignmentExpression()) {
    addWriteTargetKeys(path.get("left"), table, out);

    return;
  }

  if (path.isUpdateExpression()) {
    addWriteTargetKeys(path.get("argument"), table, out);

    return;
  }

  if (path.isForInStatement() || path.isForOfStatement()) {
    addWriteTargetKeys(path.get("left"), table, out);
  }
}
