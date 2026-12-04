import * as t from "@babel/types";

/**
 * 绑定 / 引用索引：把 CFG 节点上的标识符出现分类为“定义、读取、写入、调用”。
 *
 * 这是数据流、污点、抽象解释和符号执行共享的前端。设计约束：
 * - **绑定身份**用表内稳定 key 表示（`b0`、`b1`…），不用名字，避免遮蔽混淆；
 * - 未声明的自由标识符用 `global:name`，成员访问用 `root.prop` 访问路径，
 *   动态下标记为 `[*]`，因此字段级污点与别名可以共用同一套 key；
 * - 函数 / 类字面量的**函数体不在这里展开**：嵌套函数各自有 CFG，
 *   跨过程信息由调用图与摘要负责；
 * - `var` / 函数声明会额外产生入口定义（提升语义），`let` / `const`
 *   不提升，使用点没有 reaching definition 时应视为未知而不是“未定义”。
 *
 * 提取结果是**读-only**视图，不修改 AST。
 *
 * @typedef {{
 *   id: string,
 *   nodeId: number,
 *   defKind: string,
 *   name: string,
 *   bindingKey: string,
 *   accessPath: string,
 *   node: import("@babel/types").Node,
 *   path: import("@babel/traverse").NodePath | null,
 *   loc: object | null,
 * }} ReferenceDef
 *
 * @typedef {{
 *   nodeId: number,
 *   kind: "read" | "write",
 *   name: string,
 *   bindingKey: string,
 *   accessPath: string,
 *   operator: string | null,
 *   node: import("@babel/types").Node,
 *   path: import("@babel/traverse").NodePath | null,
 *   loc: object | null,
 * }} ReferenceAccess
 *
 * @typedef {{
 *   nodeId: number,
 *   name: string | null,
 *   bindingKey: string | null,
 *   accessPath: string | null,
 *   argumentAccessPaths: Array<string | null>,
 *   node: import("@babel/types").Node,
 *   path: import("@babel/traverse").NodePath | null,
 *   loc: object | null,
 * }} ReferenceCall
 */

const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ObjectMethod",
  "ClassMethod",
  "ClassPrivateMethod",
]);

const CLASS_TYPES = new Set(["ClassDeclaration", "ClassExpression"]);

const SKIP_KINDS = new Set([
  "entry",
  "exit",
  "merge",
  "case",
  "try",
  "finally",
]);

/**
 * 创建绑定表；同一个表内同一个 Babel Binding 始终得到同一个 key。
 *
 * @returns {{
 *   keyOf: (binding: object | null, name: string) => string,
 *   describe: (key: string) => { key: string, name: string, kind: string | null } | null,
 *   entries: Map<string, { key: string, name: string, kind: string | null, binding: object }>,
 * }}
 */
export function createBindingTable() {
  const keys = new WeakMap();
  const entries = new Map();
  let next = 0;

  return {
    keyOf(binding, name) {
      if (!binding) {
        return `global:${name}`;
      }

      let key = keys.get(binding);

      if (!key) {
        key = `b${next++}`;
        keys.set(binding, key);
        entries.set(key, { key, name, kind: binding.kind ?? null, binding });
      }

      return key;
    },
    describe(key) {
      return entries.get(key) ?? null;
    },
    entries,
  };
}

/**
 * 从一张函数 CFG 提取引用索引。
 *
 * @param {import("./cfg.js").FunctionCFG} cfg
 * @param {ReturnType<typeof createBindingTable>} [table]
 * @returns {{
 *   cfg: object,
 *   table: ReturnType<typeof createBindingTable>,
 *   defs: ReferenceDef[],
 *   reads: ReferenceAccess[],
 *   writes: ReferenceAccess[],
 *   calls: ReferenceCall[],
 *   entryDefs: ReferenceDef[],
 *   byNode: Map<number, { defs: ReferenceDef[], reads: ReferenceAccess[], writes: ReferenceAccess[], calls: ReferenceCall[] }>,
 *   boundKeys: Set<string>,
 *   externalReads: ReferenceAccess[],
 *   externalWrites: ReferenceAccess[],
 * }}
 */
export function extractReferences(cfg, table = createBindingTable()) {
  const index = {
    cfg,
    table,
    defs: [],
    reads: [],
    writes: [],
    calls: [],
    entryDefs: [],
    byNode: new Map(),
    boundKeys: new Set(),
    externalReads: [],
    externalWrites: [],
  };

  const context = { cfg, table, index, defCounter: 0 };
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

function ensureBucket(index, nodeId) {
  let bucket = index.byNode.get(nodeId);

  if (!bucket) {
    bucket = { nodeId, defs: [], reads: [], writes: [], calls: [] };
    index.byNode.set(nodeId, bucket);
  }

  return bucket;
}

function collectEntryDefinitions(context) {
  const { cfg, index } = context;
  const { path } = cfg;

  if (!path) {
    return;
  }

  if (cfg.kind === "program") {
    for (const statement of path.get("body")) {
      if (!statement.isImportDeclaration()) {
        continue;
      }

      for (const specifier of statement.get("specifiers")) {
        addDef(context, index.entryDefs, {
          nodeId: cfg.entry,
          defKind: "import",
          identifierPath: specifier.get("local"),
          identifier: specifier.node.local,
          path: specifier,
          accessPath: null,
        });
      }
    }

    return;
  }

  const params = path.get("params") ?? [];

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

function collectHoistedDefinitions(context) {
  const { cfg, index } = context;
  const { path } = cfg;

  if (!path) {
    return;
  }

  if (cfg.kind === "program") {
    for (const statement of path.get("body")) {
      collectHoistFromNode(statement.node, statement, context, index.entryDefs);
    }

    return;
  }

  if (!path.isFunction()) {
    return;
  }

  const body = path.get("body");

  if (!body?.node) {
    return;
  }

  if (t.isBlockStatement(body.node)) {
    for (const statement of body.get("body")) {
      collectHoistFromNode(statement.node, statement, context, index.entryDefs);
    }
  }
}

function collectHoistFromNode(node, path, context, target) {
  if (!node || !path?.node) {
    return;
  }

  if (isFunctionNode(node)) {
    if (t.isFunctionDeclaration(node) && node.id) {
      addDef(context, target, {
        nodeId: context.cfg.entry,
        defKind: "function-hoist",
        identifierPath: path.get("id"),
        identifier: node.id,
        path,
        accessPath: null,
      });
    }

    return;
  }

  if (isClassNode(node)) {
    return;
  }

  if (t.isVariableDeclaration(node) && node.kind === "var") {
    for (const declarator of path.get("declarations")) {
      collectPatternDefinitions(
        declarator.get("id"),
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
    const value = path.get(key);

    if (Array.isArray(value)) {
      for (const child of value) {
        collectHoistFromNode(child.node, child, context, target);
      }
    } else if (value?.node) {
      collectHoistFromNode(value.node, value, context, target);
    }
  }
}

function collectParameterDefaultReads(context) {
  const { cfg, index } = context;

  if (cfg.kind !== "function" || !cfg.path?.isFunction?.()) {
    return;
  }

  const params = cfg.path.get("params") ?? [];

  if (params.length === 0) {
    return;
  }

  const bucket = ensureBucket(index, cfg.entry);
  context.currentNodeId = cfg.entry;

  for (const param of params) {
    collectDefaultsFromPattern(param, bucket, context);
  }
}

function collectDefaultsFromPattern(patternPath, bucket, context) {
  if (!patternPath?.node) {
    return;
  }

  const { node } = patternPath;

  if (t.isAssignmentPattern(node)) {
    collectDefaultsFromPattern(patternPath.get("left"), bucket, context);
    walk(patternPath.get("right"), bucket, context);

    return;
  }

  if (t.isRestElement(node)) {
    collectDefaultsFromPattern(patternPath.get("argument"), bucket, context);

    return;
  }

  if (t.isArrayPattern(node)) {
    for (const element of patternPath.get("elements")) {
      if (element?.node) {
        collectDefaultsFromPattern(element, bucket, context);
      }
    }

    return;
  }

  if (t.isObjectPattern(node)) {
    for (const property of patternPath.get("properties")) {
      if (property.isRestElement()) {
        collectDefaultsFromPattern(property.get("argument"), bucket, context);
      } else {
        if (property.node.computed) {
          walk(property.get("key"), bucket, context);
        }

        collectDefaultsFromPattern(property.get("value"), bucket, context);
      }
    }
  }
}

function collectFromNode(node, bucket, context) {
  if (!node.node || !node.path) {
    return;
  }

  switch (node.kind) {
    case "function-declaration": {
      return;
    }

    case "declaration": {
      if (t.isVariableDeclaration(node.node)) {
        collectDeclaration(node.node, node.path, bucket, context);
      } else {
        walk(node.path, bucket, context);
      }

      return;
    }

    case "statement": {
      if (t.isClassDeclaration(node.node) && node.node.id) {
        addDef(context, bucket.defs, {
          nodeId: node.id,
          defKind: "class",
          identifierPath: node.path.get("id"),
          identifier: node.node.id,
          path: node.path,
          accessPath: null,
        });
      }

      walk(node.path, bucket, context);

      return;
    }

    case "iteration": {
      collectIteration(node.node, node.path, bucket, context);

      return;
    }

    case "catch": {
      if (t.isCatchClause(node.node) && node.node.param) {
        collectPatternDefinitions(
          node.path.get("param"),
          (identifierPath, identifier) => {
            addDef(context, bucket.defs, {
              nodeId: node.id,
              defKind: "catch",
              identifierPath,
              identifier,
              path: identifierPath,
              accessPath: null,
            });
          }
        );
      }

      return;
    }

    case "return":
    case "throw": {
      if (node.node.argument) {
        walk(node.path.get("argument"), bucket, context);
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

function collectDeclaration(node, path, bucket, context) {
  const declarations = path.get("declarations");

  for (const declarator of declarations) {
    collectPatternDefinitions(
      declarator.get("id"),
      (identifierPath, identifier) => {
        addDef(context, bucket.defs, {
          nodeId: bucket.nodeId,
          defKind: node.kind,
          identifierPath,
          identifier,
          path: identifierPath,
          accessPath: null,
        });
      }
    );

    if (declarator.node.init) {
      walk(declarator.get("init"), bucket, context);
    }
  }
}

function collectIteration(node, path, bucket, context) {
  if (!t.isForInStatement(node) && !t.isForOfStatement(node)) {
    return;
  }

  const left = path.get("left");

  if (left.isVariableDeclaration()) {
    collectDeclaration(left.node, left, bucket, context);
  } else {
    collectPatternWrites(left, null, bucket, context);
  }

  walk(path.get("right"), bucket, context);
}

/**
 * 遍历一个表达式 / 简单语句，收集读取与调用。
 *
 * @param {import("@babel/traverse").NodePath} rootPath
 * @param {{ reads: ReferenceAccess[], writes: ReferenceAccess[], calls: ReferenceCall[] }} bucket
 * @param {object} context
 */
function walk(rootPath, bucket, context) {
  if (!rootPath?.node) {
    return;
  }

  if (isFunctionNode(rootPath.node) || isClassNode(rootPath.node)) {
    return;
  }

  visitPath(rootPath);
  rootPath.traverse({
    enter(path) {
      if (path === rootPath) {
        return;
      }

      if (isFunctionNode(path.node) || isClassNode(path.node)) {
        path.skip();

        return;
      }

      visitPath(path);
    },
  });

  function visitPath(path) {
    const { node } = path;

    if (!node) {
      return;
    }

    if (path.isReferencedIdentifier()) {
      addRead(path, node.name, bucket, context);

      return;
    }

    if (path.isAssignmentExpression()) {
      collectPatternWrites(path.get("left"), node.operator, bucket, context);

      return;
    }

    if (path.isUpdateExpression()) {
      collectPatternWrites(
        path.get("argument"),
        node.operator,
        bucket,
        context
      );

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

function addRead(path, name, bucket, context) {
  const binding = path.scope.getBinding(name);
  const bindingKey = context.table.keyOf(binding, name);
  const accessPath = binding ? `${name}#${bindingKey}` : `global:${name}`;

  const record = {
    nodeId: context.currentNodeId,
    kind: "read",
    name,
    bindingKey,
    accessPath,
    operator: null,
    node: path.node,
    path,
    loc: path.node.loc ?? null,
  };

  bucket.reads.push(record);
  context.index.reads.push(record);

  if (binding) {
    context.index.boundKeys.add(bindingKey);
  }
}

function addFieldRead(path, accessPath, bucket, context) {
  const root = rootBindingOf(path, context.table);

  const record = {
    nodeId: context.currentNodeId,
    kind: "read",
    name: root.name,
    bindingKey: root.bindingKey,
    accessPath,
    operator: null,
    node: path.node,
    path,
    loc: path.node.loc ?? null,
    field: true,
  };

  bucket.reads.push(record);
  context.index.reads.push(record);

  if (root.bindingKey && !root.bindingKey.startsWith("global:")) {
    context.index.boundKeys.add(root.bindingKey);
  }
}

function collectPatternWrites(patternPath, operator, bucket, context) {
  if (!patternPath?.node) {
    return;
  }

  const { node } = patternPath;

  if (t.isIdentifier(node)) {
    const binding = patternPath.scope.getBinding(node.name);
    const bindingKey = context.table.keyOf(binding, node.name);
    const accessPath = `${node.name}#${bindingKey}`;

    const record = {
      nodeId: context.currentNodeId,
      kind: "write",
      name: node.name,
      bindingKey,
      accessPath,
      operator,
      node,
      path: patternPath,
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

    if (accessPath) {
      const record = {
        nodeId: context.currentNodeId,
        kind: "write",
        name: root.name,
        bindingKey: root.bindingKey,
        accessPath,
        operator,
        node,
        path: patternPath,
        loc: node.loc ?? null,
        field: true,
      };

      bucket.writes.push(record);
      context.index.writes.push(record);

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

    return;
  }

  if (t.isAssignmentPattern(node)) {
    collectPatternWrites(patternPath.get("left"), operator, bucket, context);
    walk(patternPath.get("right"), bucket, context);

    return;
  }

  if (t.isRestElement(node)) {
    collectPatternWrites(
      patternPath.get("argument"),
      operator,
      bucket,
      context
    );

    return;
  }

  if (t.isArrayPattern(node)) {
    for (const element of patternPath.get("elements")) {
      if (element?.node) {
        collectPatternWrites(element, operator, bucket, context);
      }
    }

    return;
  }

  if (t.isObjectPattern(node)) {
    for (const property of patternPath.get("properties")) {
      if (property.isRestElement()) {
        collectPatternWrites(
          property.get("argument"),
          operator,
          bucket,
          context
        );
      } else {
        if (property.node.computed) {
          walk(property.get("key"), bucket, context);
        }

        collectPatternWrites(property.get("value"), operator, bucket, context);
      }
    }
  }
}

function isReadModifyWrite(operator) {
  return (
    operator != null &&
    operator !== "=" &&
    operator !== "delete" &&
    operator !== "var" &&
    operator !== "let" &&
    operator !== "const"
  );
}

function addSyntheticRead(path, accessPath, bindingKey, bucket, context) {
  const record = {
    nodeId: context.currentNodeId,
    kind: "read",
    name: path.node.name ?? "<field>",
    bindingKey,
    accessPath,
    operator: null,
    node: path.node,
    path,
    loc: path.node.loc ?? null,
    field: !t.isIdentifier(path.node),
  };

  bucket.reads.push(record);
  context.index.reads.push(record);
}

function collectPatternDefinitions(patternPath, add) {
  if (!patternPath?.node) {
    return;
  }

  const { node } = patternPath;

  if (t.isIdentifier(node)) {
    add(patternPath, node);

    return;
  }

  if (t.isAssignmentPattern(node)) {
    collectPatternDefinitions(patternPath.get("left"), add);

    return;
  }

  if (t.isRestElement(node)) {
    collectPatternDefinitions(patternPath.get("argument"), add);

    return;
  }

  if (t.isArrayPattern(node)) {
    for (const element of patternPath.get("elements")) {
      if (element?.node) {
        collectPatternDefinitions(element, add);
      }
    }

    return;
  }

  if (t.isObjectPattern(node)) {
    for (const property of patternPath.get("properties")) {
      if (property.isRestElement()) {
        collectPatternDefinitions(property.get("argument"), add);
      } else {
        collectPatternDefinitions(property.get("value"), add);
      }
    }
  }
}

function addDef(context, target, entry) {
  const { identifier } = entry;

  if (!identifier) {
    return;
  }

  const binding =
    entry.identifierPath?.scope?.getBinding?.(identifier.name) ?? null;

  const bindingKey = context.table.keyOf(binding, identifier.name);

  const record = {
    id: `d${context.defCounter++}`,
    nodeId: entry.nodeId,
    defKind: entry.defKind,
    name: identifier.name,
    bindingKey,
    accessPath: entry.accessPath ?? `${identifier.name}#${bindingKey}`,
    node: entry.node ?? identifier,
    path: entry.path ?? entry.identifierPath ?? null,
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

function addCall(path, bucket, context) {
  const { node } = path;
  const calleePath = path.get("callee");
  let name = null;
  let bindingKey = null;
  let accessPath = null;

  if (calleePath?.isIdentifier()) {
    name = calleePath.node.name;
    const binding = calleePath.scope.getBinding(name);
    bindingKey = context.table.keyOf(binding, name);
    accessPath = binding ? `${name}#${bindingKey}` : `global:${name}`;
  } else if (
    calleePath?.isMemberExpression() ||
    calleePath?.isOptionalMemberExpression()
  ) {
    accessPath = accessPathOf(calleePath, context.table);
    name = staticPropertyName(calleePath.node);
  }

  const argumentPaths = (path.get("arguments") ?? []).map((argument) => {
    if (argument.isSpreadElement()) {
      return accessPathOf(argument.get("argument"), context.table);
    }

    return accessPathOf(argument, context.table);
  });

  const record = {
    nodeId: context.currentNodeId,
    name,
    bindingKey,
    accessPath,
    argumentAccessPaths: argumentPaths,
    node,
    path,
    loc: node.loc ?? null,
  };

  bucket.calls.push(record);
  context.index.calls.push(record);
}

function isWriteTarget(path) {
  const parent = path.parentPath;

  if (!parent) {
    return false;
  }

  if (parent.isAssignmentExpression() && path.key === "left") {
    return true;
  }

  if (parent.isUpdateExpression() && path.key === "argument") {
    return true;
  }

  if (parent.isForInStatement() || parent.isForOfStatement()) {
    if (path.key === "left") {
      return true;
    }
  }

  if (
    parent.isUnaryExpression({ operator: "delete" }) &&
    path.key === "argument"
  ) {
    return true;
  }

  if (parent.isVariableDeclarator() && path.key === "id") {
    return true;
  }

  if (parent.isAssignmentPattern() && path.key === "left") {
    return true;
  }

  if (parent.isRestElement() && path.key === "argument") {
    return true;
  }

  if (parent.isObjectProperty() && path.key === "value") {
    return isWriteTarget(parent);
  }

  if (parent.isArrayPattern() || parent.isObjectPattern()) {
    return true;
  }

  return false;
}

/**
 * 把访问路径解析为稳定 key：局部绑定带 `#bN` 后缀，全局以 `global:` 前缀。
 *
 * @param {import("@babel/traverse").NodePath} path
 * @param {ReturnType<typeof createBindingTable>} table
 * @returns {string | null}
 */
export function accessPathOf(path, table) {
  if (!path?.node) {
    return null;
  }

  const { node } = path;

  if (t.isIdentifier(node)) {
    const binding = path.scope.getBinding(node.name);

    return binding
      ? `${node.name}#${table.keyOf(binding, node.name)}`
      : `global:${node.name}`;
  }

  if (t.isThisExpression(node)) {
    return "this";
  }

  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    const base = accessPathOf(path.get("object"), table);

    if (!base) {
      return null;
    }

    const property = staticPropertyName(node);

    return property == null ? `${base}[*]` : `${base}.${property}`;
  }

  return null;
}

function rootBindingOf(path, table) {
  let current = path;

  while (
    current?.isMemberExpression?.() ||
    current?.isOptionalMemberExpression?.()
  ) {
    current = current.get("object");
  }

  if (current?.isIdentifier?.()) {
    const { name } = current.node;
    const binding = current.scope.getBinding(name);
    const bindingKey = table.keyOf(binding, name);

    return { name, bindingKey };
  }

  if (current?.isThisExpression?.()) {
    return { name: "this", bindingKey: "this" };
  }

  return { name: "<unknown>", bindingKey: null };
}

function staticPropertyName(node) {
  const { property } = node;

  if (!property) {
    return null;
  }

  if (!node.computed && t.isIdentifier(property)) {
    return property.name;
  }

  if (!node.computed && t.isPrivateName(property)) {
    return `#${property.id.name}`;
  }

  if (node.computed && t.isStringLiteral(property)) {
    return property.value;
  }

  if (node.computed && t.isNumericLiteral(property)) {
    return String(property.value);
  }

  return null;
}

function isFunctionNode(node) {
  return FUNCTION_TYPES.has(node?.type);
}

function isClassNode(node) {
  return CLASS_TYPES.has(node?.type);
}

/**
 * 收集嵌套函数对**外层绑定**的读取与写入 key，以及未绑定全局名。
 *
 * 用途：
 * - 写入：调用是不透明边界，抽象解释 / 符号执行在调用后必须让这些绑定失效；
 * - 读取：数据流 / 活跃性看不到嵌套函数中的使用，必须降级 `complete`。
 *
 * 本函数只回答“谁被跨函数访问”这一引用层问题，不改变任何状态。
 *
 * @param {import("./cfg.js").FunctionCFG} cfg
 * @param {(path: import("@babel/traverse").NodePath, name: string) => string} keyFor
 * @returns {{ reads: Set<string>, writes: Set<string> }}
 */
export function collectClosureAccessKeys(cfg, keyFor) {
  const reads = new Set();
  const writes = new Set();
  const root = cfg?.path;

  if (!root?.traverse || typeof keyFor !== "function") {
    return { reads, writes };
  }

  const resolve = (targetPath) => {
    const node = targetPath?.node;

    if (!node || node.type !== "Identifier") {
      return null;
    }

    const binding = targetPath.scope?.getBinding?.(node.name) ?? null;

    if (!binding) {
      return `global:${node.name}`;
    }

    const useFunction = targetPath.scope?.getFunctionParent?.() ?? null;
    const defFunction = binding.scope?.getFunctionParent?.() ?? null;

    return useFunction === defFunction ? null : keyFor(targetPath, node.name);
  };

  const markWrite = (targetPath) => {
    if (!targetPath?.node) {
      return;
    }

    const { node } = targetPath;

    switch (node.type) {
      case "Identifier": {
        const key = resolve(targetPath);

        if (key != null) {
          writes.add(key);
        }

        return;
      }

      case "AssignmentPattern": {
        markWrite(targetPath.get("left"));

        return;
      }

      case "RestElement": {
        markWrite(targetPath.get("argument"));

        return;
      }

      case "ArrayPattern": {
        for (const element of targetPath.get("elements") ?? []) {
          markWrite(element);
        }
        return;
      }

      case "ObjectPattern": {
        for (const property of targetPath.get("properties") ?? []) {
          if (!property?.node) {
            continue;
          }
          markWrite(
            property.node.type === "RestElement"
              ? property.get("argument")
              : property.get("value")
          );
        }

        return;
      }

      default: {
        return;
      }
    }
  };

  root.traverse({
    ReferencedIdentifier(path) {
      const key = resolve(path);

      if (key != null) {
        reads.add(key);
      }
    },
    AssignmentExpression(path) {
      markWrite(path.get("left"));
    },
    UpdateExpression(path) {
      markWrite(path.get("argument"));
    },
    ForInStatement(path) {
      markWrite(path.get("left"));
    },
    ForOfStatement(path) {
      markWrite(path.get("left"));
    },
    UnaryExpression(path) {
      if (path.node.operator === "delete") {
        markWrite(path.get("argument"));
      }
    },
  });

  return { reads, writes };
}

/**
 * 只收集“可能被嵌套函数写入”的外层绑定 key（供抽象解释 / 符号执行使用）。
 *
 * @param {import("./cfg.js").FunctionCFG} cfg
 * @param {(path: import("@babel/traverse").NodePath, name: string) => string} keyFor
 * @returns {Set<string>}
 */
export function collectClosureWriteKeys(cfg, keyFor) {
  return collectClosureAccessKeys(cfg, keyFor).writes;
}

/**
 * 绑定是否在静态意义上死亡：零引用、零写入 / 重绑定。
 *
 * `dead-bindings` 与验证驱动删除共用这一判定，避免可达性标准漂移。
 *
 * @param {import("@babel/traverse").Binding | undefined} binding
 * @returns {boolean}
 */
export function isDeadBinding(binding) {
  return Boolean(
    binding &&
    binding.referencePaths.length === 0 &&
    binding.constantViolations.length === 0
  );
}

/**
 * 函数声明是否直接位于函数体中；块级 / 单语句位置受 Annex B 语义影响。
 *
 * @param {import("@babel/traverse").NodePath} functionPath 函数声明路径
 * @returns {boolean}
 */
export function isDirectFunctionBody(functionPath) {
  return Boolean(
    functionPath.parentPath?.isBlockStatement() &&
    functionPath.parentPath.parentPath?.isFunction()
  );
}
