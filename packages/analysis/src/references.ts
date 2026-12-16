import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";

import { callSiteOf, targetNameOf } from "./call-shape.js";
import type { CallNode } from "./call-shape.js";
import type { CFGNode, FunctionCFG } from "./cfg.js";
import { isClassNode, isFunctionNode } from "./op-ast.js";
import { accessPathOf, rootSymbolOf } from "./op-symbol.js";
import {
  bindingOf,
  childPath,
  childPaths,
  presentPath,
} from "./reference-path.js";
import type { ReferencePathInput } from "./reference-path.js";
import { isWriteTarget } from "./reference-patterns.js";
import type {
  BindingTableEntry,
  PatternDefinitionVisitor,
  ReferenceAccess,
  ReferenceBindingTable,
  ReferenceBucket,
  ReferenceContext,
  ReferenceDefinitionInput,
  ReferenceDef,
  ReferenceIndex,
} from "./reference-types.js";

export { accessPathOf };
export {
  collectClosureAccessKeys,
  collectClosureWriteKeys,
} from "./reference-closure.js";
export type {
  BindingTableEntry,
  ClosureAccessKeys,
  ReferenceAccess,
  ReferenceBindingTable,
  ReferenceBucket,
  ReferenceCall,
  ReferenceDef,
  ReferenceIndex,
  TaggedTemplateReference,
} from "./reference-types.js";

type PathInput = ReferencePathInput;
type CallPath = NodePath<CallNode>;

/** 把 CFG 节点上的标识符分类为定义、读取、写入与调用；只读视图，不修改 AST。 */
const SKIP_KINDS = new Set([
  "entry",
  "exit",
  "merge",
  "case",
  "try",
  "finally",
]);

/** 创建绑定表；同一个 Babel Binding 始终得到同一个稳定 key。 */
export function createBindingTable() {
  const keys = new WeakMap<Binding, string>();
  const byIdentifier = new WeakMap<t.Identifier, string>();
  const entries = new Map<string, BindingTableEntry>();
  let next = 0;

  return {
    keyOf(binding: Binding | null | undefined, name: string) {
      if (!binding) {
        return `global:${name}`;
      }

      let key = keys.get(binding);

      // `scope.crawl()` 会给作用域自己的 Binding 换新对象身份，但
      // `binding.identifier` 节点保持稳定。按标识符节点回退，保证同一
      // 快照重建时键不变。
      if (!key && binding.identifier) {
        key = byIdentifier.get(binding.identifier);

        if (key) {
          keys.set(binding, key);
        }
      }

      if (!key) {
        key = `b${next++}`;
        keys.set(binding, key);

        if (binding.identifier) {
          byIdentifier.set(binding.identifier, key);
        }

        entries.set(key, { key, name, kind: binding.kind ?? null, binding });
      }

      return key;
    },
    describe(key: string) {
      return entries.get(key) ?? null;
    },
    entries,
  } satisfies ReferenceBindingTable;
}

/** 从一张函数 CFG 提取引用索引（定义、读写、调用与闭包外部键）。 */
export function extractReferences(
  cfg: FunctionCFG,
  table: ReferenceBindingTable = createBindingTable()
) {
  const index: ReferenceIndex = {
    cfg,
    table,
    defs: [],
    reads: [],
    writes: [],
    calls: [],
    taggedTemplates: [],
    entryDefs: [],
    byNode: new Map(),
    boundKeys: new Set(),
    externalReads: [],
    externalWrites: [],
  };

  const context: ReferenceContext = {
    cfg,
    table,
    index,
    currentNodeId: cfg.entry,
    defCounter: 0,
  };
  collectEntryDefinitions(context);
  collectHoistedDefinitions(context);
  collectParameterDefaultReads(context);

  for (const node of cfg.nodes) {
    if (SKIP_KINDS.has(node.kind)) {
      continue;
    }

    const bucket = ensureBucket(index, node.id);
    context.currentNodeId = node.id;
    collectFromNode(node, bucket, context);
  }

  for (const read of index.reads) {
    if (!index.boundKeys.has(read.bindingKey)) {
      index.externalReads.push(read);
    }
  }

  for (const write of index.writes) {
    if (!index.boundKeys.has(write.bindingKey)) {
      index.externalWrites.push(write);
    }
  }

  return index;
}

function ensureBucket(index: ReferenceIndex, nodeId: number) {
  let bucket = index.byNode.get(nodeId);

  if (!bucket) {
    bucket = {
      nodeId,
      defs: [],
      reads: [],
      writes: [],
      calls: [],
      taggedTemplates: [],
    };
    index.byNode.set(nodeId, bucket);
  }

  return bucket;
}

function collectEntryDefinitions(context: ReferenceContext) {
  const { cfg, index } = context;
  const { path } = cfg;

  if (!path) {
    return;
  }

  if (cfg.kind === "program" && path.isProgram()) {
    for (const statement of childPaths(path, "body")) {
      if (!statement.isImportDeclaration()) {
        continue;
      }

      for (const specifier of childPaths(statement, "specifiers")) {
        if (
          !specifier.isImportSpecifier() &&
          !specifier.isImportDefaultSpecifier() &&
          !specifier.isImportNamespaceSpecifier()
        ) {
          continue;
        }

        const local = childPath(specifier, "local");

        if (!local?.node || !t.isIdentifier(local.node)) {
          continue;
        }

        addDef(context, index.entryDefs, {
          nodeId: cfg.entry,
          defKind: "import",
          identifierPath: local,
          identifier: local.node,
          path: specifier,
          accessPath: null,
        });
      }
    }

    return;
  }

  if (!path.isFunction()) {
    return;
  }

  if (path.isFunctionExpression() && path.node.id) {
    addDef(context, index.entryDefs, {
      nodeId: cfg.entry,
      defKind: "function",
      identifierPath: presentPath(childPath(path, "id")),
      identifier: path.node.id,
      path: presentPath(path),
      accessPath: null,
    });
  }

  const params = childPaths(path, "params");

  for (const param of params) {
    if (!param?.node) {
      continue;
    }

    collectPatternDefinitions(param, (identifierPath, identifier) => {
      addDef(context, index.entryDefs, {
        nodeId: cfg.entry,
        defKind: "param",
        identifierPath,
        identifier,
        path: identifierPath,
        accessPath: null,
      });
    });
  }
}

function collectHoistedDefinitions(context: ReferenceContext) {
  const { cfg, index } = context;
  const { path } = cfg;

  if (!path) {
    return;
  }

  if (cfg.kind === "program" && path.isProgram()) {
    for (const statement of childPaths(path, "body")) {
      collectHoistFromNode(statement.node, statement, context, index.entryDefs);
    }

    return;
  }

  if (!path.isFunction()) {
    return;
  }

  const body = childPath(path, "body");

  if (!body?.node) {
    return;
  }

  if (body.isBlockStatement()) {
    for (const statement of childPaths(body, "body")) {
      collectHoistFromNode(statement.node, statement, context, index.entryDefs);
    }
  }
}

function collectHoistFromNode(
  node: t.Node | null | undefined,
  path: PathInput | null | undefined,
  context: ReferenceContext,
  target: ReferenceDef[]
) {
  if (!node || !path?.node) {
    return;
  }

  if (isFunctionNode(node)) {
    if (path.isFunctionDeclaration() && path.node.id) {
      addDef(context, target, {
        nodeId: context.cfg.entry,
        defKind: "function-hoist",
        identifierPath: presentPath(childPath(path, "id")),
        identifier: path.node.id,
        path,
        accessPath: null,
      });
    }

    return;
  }

  if (isClassNode(node)) {
    return;
  }

  if (node.type === "VariableDeclaration" && node.kind === "var") {
    for (const declarator of childPaths(path, "declarations")) {
      collectPatternDefinitions(
        childPath(declarator, "id"),
        (identifierPath, identifier) => {
          addDef(context, target, {
            nodeId: context.cfg.entry,
            defKind: "var-hoist",
            identifierPath,
            identifier,
            path: identifierPath,
            accessPath: null,
          });
        }
      );
    }
  }

  for (const key of t.VISITOR_KEYS[node.type] ?? []) {
    for (const child of childPaths(path, key)) {
      collectHoistFromNode(child.node, child, context, target);
    }
  }
}

function collectParameterDefaultReads(context: ReferenceContext) {
  const { cfg, index } = context;

  if (cfg.kind !== "function" || !cfg.path?.isFunction?.()) {
    return;
  }

  const params = childPaths(cfg.path, "params");

  if (params.length === 0) {
    return;
  }

  const bucket = ensureBucket(index, cfg.entry);
  context.currentNodeId = cfg.entry;

  for (const param of params) {
    collectDefaultsFromPattern(param, bucket, context);
  }
}

function collectDefaultsFromPattern(
  patternPath: PathInput | null | undefined,
  bucket: ReferenceBucket,
  context: ReferenceContext
) {
  if (!patternPath?.node) {
    return;
  }

  const { node } = patternPath;

  if (t.isAssignmentPattern(node)) {
    collectDefaultsFromPattern(childPath(patternPath, "left"), bucket, context);
    walk(childPath(patternPath, "right"), bucket, context);

    return;
  }

  if (t.isRestElement(node)) {
    collectDefaultsFromPattern(
      childPath(patternPath, "argument"),
      bucket,
      context
    );

    return;
  }

  if (t.isArrayPattern(node)) {
    for (const element of childPaths(patternPath, "elements")) {
      if (element?.node) {
        collectDefaultsFromPattern(element, bucket, context);
      }
    }

    return;
  }

  if (t.isObjectPattern(node)) {
    for (const property of childPaths(patternPath, "properties")) {
      if (property.isRestElement()) {
        collectDefaultsFromPattern(
          childPath(property, "argument"),
          bucket,
          context
        );
      } else if (property.isObjectProperty()) {
        if (property.node.computed) {
          walk(childPath(property, "key"), bucket, context);
        }

        collectDefaultsFromPattern(
          childPath(property, "value"),
          bucket,
          context
        );
      }
    }
  }
}

function collectFromNode(
  node: CFGNode,
  bucket: ReferenceBucket,
  context: ReferenceContext
) {
  if (!node.node || !node.path) {
    return;
  }

  switch (node.kind) {
    case "function-declaration": {
      return;
    }

    case "declaration": {
      if (node.path.isVariableDeclaration()) {
        collectDeclaration(node.path.node, node.path, bucket, context);
      } else {
        walk(node.path, bucket, context);
      }

      return;
    }

    case "iteration": {
      collectIteration(node.node, node.path, bucket, context);

      return;
    }

    case "catch": {
      if (t.isCatchClause(node.node) && node.node.param) {
        collectCatchDefinitions(node.path, bucket, context);
        const paramPath = node.path?.isCatchClause()
          ? childPath(node.path, "param")
          : null;
        collectDefaultsFromPattern(paramPath, bucket, context);
      }

      return;
    }

    case "return":
    case "throw": {
      if (node.path.isReturnStatement() || node.path.isThrowStatement()) {
        if (node.path.node.argument) {
          walk(childPath(node.path, "argument"), bucket, context);
        }
      } else {
        // 箭头函数表达式体在 CFG 中表示为隐式 return 节点。
        walk(node.path, bucket, context);
      }
      return;
    }

    case "break":
    case "continue": {
      return;
    }

    default: {
      walk(node.path, bucket, context);
    }
  }
}

function collectDeclaration(
  _node: t.VariableDeclaration,
  path: NodePath<t.VariableDeclaration>,
  bucket: ReferenceBucket,
  context: ReferenceContext
) {
  const declarations = childPaths(path, "declarations");

  for (const declarator of declarations) {
    if (!declarator.isVariableDeclarator()) {
      continue;
    }

    const idPath = childPath(declarator, "id");
    collectDeclarationDefinitions(path, idPath, bucket, context);

    if (declarator.node.init) {
      walk(childPath(declarator, "init"), bucket, context);
    }

    collectDefaultsFromPattern(idPath, bucket, context);
  }
}

/** 为一个声明符绑定模式登记定义；表达式遍历由调用方的 walk 负责。 */
function collectDeclarationDefinitions(
  declarationPath: NodePath<t.VariableDeclaration>,
  idPath: PathInput | null | undefined,
  bucket: ReferenceBucket,
  context: ReferenceContext
) {
  collectPatternDefinitions(idPath, (identifierPath, identifier) => {
    addDef(context, bucket.defs, {
      nodeId: bucket.nodeId,
      defKind: declarationPath.node.kind,
      identifierPath,
      identifier,
      path: identifierPath,
      accessPath: null,
    });
  });
}

function collectCatchDefinitions(
  catchPath: PathInput | null | undefined,
  bucket: ReferenceBucket,
  context: ReferenceContext
) {
  const node = catchPath?.node;
  if (!catchPath || !node || !t.isCatchClause(node) || !node.param) {
    return;
  }
  collectPatternDefinitions(
    childPath(catchPath, "param"),
    (identifierPath, identifier) => {
      addDef(context, bucket.defs, {
        nodeId: bucket.nodeId,
        defKind: "catch",
        identifierPath,
        identifier,
        path: identifierPath,
        accessPath: null,
      });
    }
  );
}

function collectIteration(
  node: t.Node,
  path: PathInput,
  bucket: ReferenceBucket,
  context: ReferenceContext
) {
  if (!t.isForInStatement(node) && !t.isForOfStatement(node)) {
    return;
  }
  collectIterationParts(path, bucket, context, false);
}

/** 处理 `walk`（with 体 / class static block）中的语句级控制流节点。 */
function handleWalkedNode(
  path: PathInput,
  bucket: ReferenceBucket,
  context: ReferenceContext
) {
  if (path.isForInStatement() || path.isForOfStatement()) {
    collectIterationParts(path, bucket, context, true);
    return true;
  }
  if (!path.isAssignmentExpression()) {
    if (path.isCatchClause()) {
      collectCatchDefinitions(path, bucket, context);
    }
    return false;
  }
  const left = childPath(path, "left");
  if (!left || (!left.isArrayPattern() && !left.isObjectPattern())) {
    return false;
  }
  // 解构赋值先求值 RHS，再按模式求值键 / 默认值并写入目标。
  walk(childPath(path, "right"), bucket, context);
  collectPatternWrites(left, path.node.operator, bucket, context);
  return true;
}

/** for-in / for-of：RHS 先求值，再处理左侧目标与（walk 场景的）循环体。 */
function collectIterationParts(
  path: PathInput,
  bucket: ReferenceBucket,
  context: ReferenceContext,
  includeBody: boolean
) {
  walk(childPath(path, "right"), bucket, context);
  const left = childPath(path, "left");
  if (left?.node) {
    if (left.isVariableDeclaration()) {
      collectDeclaration(left.node, left, bucket, context);
    } else {
      collectPatternWrites(left, null, bucket, context);
    }
  }
  if (includeBody) {
    walk(childPath(path, "body"), bucket, context);
  }
}

/** 遍历一个表达式 / 简单语句，收集读取与调用。 */
function walk(
  rootPath: PathInput | null | undefined,
  bucket: ReferenceBucket,
  context: ReferenceContext
) {
  if (rootPath?.isFunctionDeclaration()) {
    visitFunctionHeader(rootPath, bucket, context);
    return;
  }
  if (!rootPath?.node || isFunctionNode(rootPath.node)) {
    return;
  }

  if (isClassNode(rootPath.node)) {
    walkClass(rootPath, bucket, context);

    return;
  }

  if (handleWalkedNode(rootPath, bucket, context)) {
    return;
  }

  visitPath(rootPath);
  rootPath.traverse({
    enter(path) {
      if (path === rootPath) {
        return;
      }

      if (isFunctionNode(path.node)) {
        visitFunctionHeader(path, bucket, context);
        path.skip();

        return;
      }

      if (isClassNode(path.node)) {
        walkClass(path, bucket, context);
        path.skip();

        return;
      }

      if (handleWalkedNode(path, bucket, context)) {
        path.skip();

        return;
      }

      visitPath(path);
    },
  });

  function visitPath(path: PathInput) {
    if (!path.node) {
      return;
    }

    if (path.isReferencedIdentifier()) {
      if (!isUpdateTargetIdentifier(path)) {
        addRead(path, path.node.name, bucket, context);
      }

      return;
    }

    if (path.isVariableDeclaration()) {
      // `with` 体与 class static block 内的语句不在独立 CFG 声明节点里，
      // 由 walk 直接遍历；这里登记其绑定定义，避免读取点缺少定义。
      for (const declarator of childPaths(path, "declarations")) {
        if (declarator.isVariableDeclarator()) {
          collectDeclarationDefinitions(
            path,
            childPath(declarator, "id"),
            bucket,
            context
          );
        }
      }
      return;
    }

    if (path.isAssignmentExpression() || path.isUpdateExpression()) {
      const left = path.isAssignmentExpression()
        ? childPath(path, "left")
        : childPath(path, "argument");
      collectPatternWrites(left, path.node.operator, bucket, context, false);
      return;
    }

    if (path.isUnaryExpression({ operator: "delete" })) {
      const argument = childPath(path, "argument");

      if (
        argument &&
        (argument.isMemberExpression() || argument.isOptionalMemberExpression())
      ) {
        collectPatternWrites(argument, "delete", bucket, context, false);
      }

      return;
    }

    if (
      path.isCallExpression() ||
      path.isNewExpression() ||
      path.isOptionalCallExpression()
    ) {
      addCall(path, bucket, context);

      return;
    }

    if (path.isTaggedTemplateExpression()) {
      addTaggedTemplate(path, bucket, context);

      return;
    }

    if (
      (path.isMemberExpression() || path.isOptionalMemberExpression()) &&
      !isWriteTarget(path)
    ) {
      const accessPath = accessPathOf(path, context.table);

      if (accessPath) {
        addFieldRead(path, accessPath, bucket, context);
      }
    }
  }
}

/** UpdateExpression 的标识符操作数已由合成读取覆盖，避免重复读取。 */
function isUpdateTargetIdentifier(path: PathInput) {
  const parent = path.parentPath?.node;
  return Boolean(
    parent &&
    path.node &&
    t.isIdentifier(path.node) &&
    parent.type === "UpdateExpression" &&
    Reflect.get(parent, "argument") === path.node
  );
}

/**
 * 收集 class 声明 / 表达式在**定义时**会执行的表达式：
 * superClass、decorators、计算键、字段初始化器与 static block。
 * 方法体在调用时才执行，仍由各自的函数分析负责。
 */
function walkClass(
  classPath: PathInput,
  bucket: ReferenceBucket,
  context: ReferenceContext
) {
  const node = classPath.node;

  if (!isClassNode(node)) {
    return;
  }
  if (
    (node.type === "ClassDeclaration" || node.type === "ClassExpression") &&
    node.id
  ) {
    addDef(context, bucket.defs, {
      nodeId: bucket.nodeId,
      defKind: "class",
      identifierPath: presentPath(childPath(classPath, "id")),
      identifier: node.id,
      path: presentPath(classPath),
      accessPath: null,
    });
  }
  if (node.superClass) {
    walk(childPath(classPath, "superClass"), bucket, context);
  }

  for (const decorator of childPaths(classPath, "decorators")) {
    walk(decorator, bucket, context);
  }

  const body = childPath(classPath, "body");

  if (!body?.isClassBody()) {
    return;
  }

  for (const element of childPaths(body, "body")) {
    const elementNode = element.node;

    if (!elementNode) {
      continue;
    }

    for (const decorator of childPaths(element, "decorators")) {
      walk(decorator, bucket, context);
    }

    if (
      "computed" in elementNode &&
      elementNode.computed &&
      "key" in elementNode &&
      elementNode.key
    ) {
      walk(childPath(element, "key"), bucket, context);
    }

    if (
      element.isClassProperty() ||
      element.isClassPrivateProperty() ||
      element.isClassAccessorProperty()
    ) {
      if (element.node.value) {
        walk(childPath(element, "value"), bucket, context);
      }
    }

    if (element.isStaticBlock()) {
      for (const statement of childPaths(element, "body")) {
        walk(statement, bucket, context);
      }
    }
  }
}

/**
 * 普通函数 / 方法在定义时只执行计算键与 decorators；参数默认值和方法体
 * 都在调用时执行。
 */
function visitFunctionHeader(
  functionPath: PathInput,
  bucket: ReferenceBucket,
  context: ReferenceContext
) {
  const node = functionPath.node;

  if (!isFunctionNode(node)) {
    return;
  }

  if (node.type === "FunctionDeclaration" && node.id) {
    addDef(context, bucket.defs, {
      nodeId: bucket.nodeId,
      defKind: "function",
      identifierPath: presentPath(childPath(functionPath, "id")),
      identifier: node.id,
      path: presentPath(functionPath),
      accessPath: null,
    });
  }
  if ("computed" in node && node.computed && "key" in node && node.key) {
    walk(childPath(functionPath, "key"), bucket, context);
  }

  for (const decorator of childPaths(functionPath, "decorators")) {
    walk(decorator, bucket, context);
  }
}

function addRead(
  path: PathInput,
  name: string,
  bucket: ReferenceBucket,
  context: ReferenceContext
) {
  if (!path.node) {
    return;
  }

  const binding = bindingOf(path, name);
  const bindingKey = context.table.keyOf(binding, name);
  const accessPath = binding ? `${name}#${bindingKey}` : `global:${name}`;

  const record: ReferenceAccess = {
    nodeId: context.currentNodeId,
    kind: "read",
    name,
    bindingKey,
    accessPath,
    operator: null,
    node: path.node,
    path: presentPath(path),
    loc: path.node.loc ?? null,
    field: false,
  };

  bucket.reads.push(record);
  context.index.reads.push(record);

  if (binding) {
    context.index.boundKeys.add(bindingKey);
  }
}

function addFieldRead(
  path: PathInput,
  accessPath: string,
  bucket: ReferenceBucket,
  context: ReferenceContext
) {
  if (!path.node) {
    return;
  }

  const root = rootBindingOf(path, context.table);

  if (!root.bindingKey) {
    return;
  }

  const record: ReferenceAccess = {
    nodeId: context.currentNodeId,
    kind: "read",
    name: root.name,
    bindingKey: root.bindingKey,
    accessPath,
    operator: null,
    node: path.node,
    path: presentPath(path),
    loc: path.node.loc ?? null,
    field: true,
  };

  bucket.reads.push(record);
  context.index.reads.push(record);

  if (root.bindingKey && !root.bindingKey.startsWith("global:")) {
    context.index.boundKeys.add(root.bindingKey);
  }
}

function collectPatternWrites(
  patternPath: PathInput | null | undefined,
  operator: string | null,
  bucket: ReferenceBucket,
  context: ReferenceContext,
  walkExpressions = true
) {
  if (!patternPath?.node) {
    return;
  }

  const { node } = patternPath;

  if (t.isIdentifier(node)) {
    const binding = bindingOf(patternPath, node.name);
    const bindingKey = context.table.keyOf(binding, node.name);
    const accessPath = `${node.name}#${bindingKey}`;

    const record: ReferenceAccess = {
      nodeId: context.currentNodeId,
      kind: "write",
      name: node.name,
      bindingKey,
      accessPath,
      operator,
      node,
      path: presentPath(patternPath),
      loc: node.loc ?? null,
      field: false,
    };

    bucket.writes.push(record);
    context.index.writes.push(record);

    if (binding) {
      context.index.boundKeys.add(bindingKey);
    }

    if (isReadModifyWrite(operator)) {
      addSyntheticRead(patternPath, accessPath, bindingKey, bucket, context);
    }

    return;
  }

  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    const accessPath = accessPathOf(patternPath, context.table);
    const root = rootBindingOf(patternPath, context.table);

    if (accessPath && root.bindingKey) {
      const record: ReferenceAccess = {
        nodeId: context.currentNodeId,
        kind: "write",
        name: root.name,
        bindingKey: root.bindingKey,
        accessPath,
        operator,
        node,
        path: presentPath(patternPath),
        loc: node.loc ?? null,
        field: true,
      };

      bucket.writes.push(record);
      context.index.writes.push(record);

      if (root.bindingKey && !root.bindingKey.startsWith("global:")) {
        context.index.boundKeys.add(root.bindingKey);
      }

      if (isReadModifyWrite(operator)) {
        addSyntheticRead(
          patternPath,
          accessPath,
          root.bindingKey,
          bucket,
          context
        );
      }
    }

    if (walkExpressions) {
      walk(patternPath, bucket, context);
    }

    return;
  }

  if (t.isAssignmentPattern(node)) {
    collectPatternWrites(
      childPath(patternPath, "left"),
      operator,
      bucket,
      context,
      walkExpressions
    );

    if (walkExpressions) {
      walk(childPath(patternPath, "right"), bucket, context);
    }

    return;
  }

  if (t.isRestElement(node)) {
    collectPatternWrites(
      childPath(patternPath, "argument"),
      operator,
      bucket,
      context,
      walkExpressions
    );

    return;
  }

  if (t.isArrayPattern(node)) {
    for (const element of childPaths(patternPath, "elements")) {
      if (element.node) {
        collectPatternWrites(
          element,
          operator,
          bucket,
          context,
          walkExpressions
        );
      }
    }

    return;
  }

  if (t.isObjectPattern(node)) {
    for (const property of childPaths(patternPath, "properties")) {
      if (property.isRestElement()) {
        collectPatternWrites(
          childPath(property, "argument"),
          operator,
          bucket,
          context,
          walkExpressions
        );
      } else if (property.isObjectProperty()) {
        if (property.node.computed && walkExpressions) {
          walk(childPath(property, "key"), bucket, context);
        }

        collectPatternWrites(
          childPath(property, "value"),
          operator,
          bucket,
          context,
          walkExpressions
        );
      }
    }
  }
}

function isReadModifyWrite(operator: string | null) {
  return (
    operator != null &&
    operator !== "=" &&
    operator !== "delete" &&
    operator !== "var" &&
    operator !== "let" &&
    operator !== "const"
  );
}

function addSyntheticRead(
  path: PathInput,
  accessPath: string,
  bindingKey: string,
  bucket: ReferenceBucket,
  context: ReferenceContext
) {
  const node = path.node;

  if (!node) {
    return;
  }

  const record: ReferenceAccess = {
    nodeId: context.currentNodeId,
    kind: "read",
    name: t.isIdentifier(node) ? node.name : "<field>",
    bindingKey,
    accessPath,
    operator: null,
    node,
    path: presentPath(path),
    loc: node.loc ?? null,
    field: !t.isIdentifier(node),
  };

  bucket.reads.push(record);
  context.index.reads.push(record);
}

function collectPatternDefinitions(
  patternPath: PathInput | null | undefined,
  add: PatternDefinitionVisitor
) {
  if (!patternPath?.node) {
    return;
  }

  const { node } = patternPath;

  if (t.isIdentifier(node)) {
    const identifierPath = presentPath(patternPath);

    if (identifierPath) {
      add(identifierPath, node);
    }

    return;
  }

  if (t.isAssignmentPattern(node)) {
    collectPatternDefinitions(childPath(patternPath, "left"), add);

    return;
  }

  if (t.isRestElement(node)) {
    collectPatternDefinitions(childPath(patternPath, "argument"), add);

    return;
  }

  if (t.isArrayPattern(node)) {
    for (const element of childPaths(patternPath, "elements")) {
      if (element.node) {
        collectPatternDefinitions(element, add);
      }
    }

    return;
  }

  if (t.isObjectPattern(node)) {
    for (const property of childPaths(patternPath, "properties")) {
      if (property.isRestElement()) {
        collectPatternDefinitions(childPath(property, "argument"), add);
      } else if (property.isObjectProperty()) {
        collectPatternDefinitions(childPath(property, "value"), add);
      }
    }
  }
}

function addDef(
  context: ReferenceContext,
  target: ReferenceDef[],
  entry: ReferenceDefinitionInput
) {
  const { identifier } = entry;

  if (!identifier) {
    return;
  }

  const binding = bindingOf(entry.identifierPath, identifier.name);
  const bindingKey = context.table.keyOf(binding, identifier.name);

  const record: ReferenceDef = {
    id: `d${context.defCounter++}`,
    nodeId: entry.nodeId,
    defKind: entry.defKind,
    name: identifier.name,
    bindingKey,
    accessPath: entry.accessPath ?? `${identifier.name}#${bindingKey}`,
    node: identifier,
    path: presentPath(entry.path ?? entry.identifierPath),
    loc: identifier.loc ?? null,
  };

  target.push(record);

  if (target !== context.index.entryDefs) {
    context.index.defs.push(record);
  }

  if (binding) {
    context.index.boundKeys.add(bindingKey);
  }
}

function addCall(
  path: CallPath,
  bucket: ReferenceBucket,
  context: ReferenceContext
) {
  const record = callSiteOf(path, context.table, context.currentNodeId);

  bucket.calls.push(record);
  context.index.calls.push(record);
}

function addTaggedTemplate(
  path: NodePath<t.TaggedTemplateExpression>,
  bucket: ReferenceBucket,
  context: ReferenceContext
) {
  const tag = path.get("tag");
  const expressions = path.get("quasi.expressions") ?? [];
  const record = {
    nodeId: context.currentNodeId,
    tag,
    tagAccessPath: accessPathOf(tag, context.table),
    tagName: targetNameOf(path.node.tag),
    expressions,
    node: path.node,
    path,
    loc: path.node.loc ?? null,
  };

  bucket.taggedTemplates.push(record);
  context.index.taggedTemplates.push(record);
}

const rootBindingOf = rootSymbolOf;

/** 绑定是否在静态意义上死亡：零引用、零写入 / 重绑定。 */
export function isDeadBinding(binding: Binding | null | undefined) {
  return Boolean(
    binding &&
    binding.referencePaths.length === 0 &&
    binding.constantViolations.length === 0
  );
}

/** 函数声明是否直接位于函数体中；块级 / 单语句位置受 Annex B 语义影响。 */
export function isDirectFunctionBody(
  functionPath: PathInput | null | undefined
) {
  const parent = functionPath?.parentPath;

  return Boolean(parent?.isBlockStatement() && parent.parentPath?.isFunction());
}
