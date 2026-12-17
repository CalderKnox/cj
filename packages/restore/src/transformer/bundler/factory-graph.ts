import type { Binding, NodePath } from "@babel/traverse";
import * as t from "@babel/types";

/**
 * 静态 factory 图解析器（P3-D，Webpack / Browserify / Modern 共享）。
 *
 * 这一层只做**纯结构分析**：把一个对象字面量模块表解析成
 * `id -> factory`，把每个 factory 里的字面量 `require(id)` 解析成边，
 * 再按入口做拓扑排序。它不识别 bundler 运行时（那是 `webpack.js` /
 * `browserify.js` 的职责），也不修改 AST。
 *
 * 设计约束：
 * - 所有分析都返回纯数据；NodePath 只留在调用方内部，不进入 decision；
 * - 任何无法静态证明的形态都返回 `{ ok: false, reason, code, message }`，
 *   由调用方 fail-closed 保持原结构；
 * - `require` 实参只接受**字面量** id，且 id 必须唯一存在于静态表；
 * - 图必须是**无环**的：循环依赖在 webpack 里靠部分导出工作，静态展开
 *   无法保持该语义，因此拒绝。
 */

/** 单个 bundle 允许的 factory 数上限；超过即 budget 拒绝。 */
export const DEFAULT_MAX_FACTORIES = 64;

/** 单个 bundle 允许的 `require` 边数上限。 */
export const DEFAULT_MAX_EDGES = 256;

const HOST_REQUIRE_NAMES = new Set(["require", "define"]);
const HOST_MODULE_NAMES = new Set(["module", "exports"]);

/**
 * 模块体里会让解包语义逃出证明面的节点：
 * `this` / `arguments` 依赖调用方式，`eval` / `with` 是动态作用域，
 * `await` / `yield` 让执行跨越窗口，`super` / `new.target` 依赖外层形态。
 */
const UNSAFE_NODE_TYPES = new Set([
  "WithStatement",
  "ThisExpression",
  "Super",
  "MetaProperty",
  "AwaitExpression",
  "YieldExpression",
]);

/** 拒绝证据的纯 JSON 标量字典。 */
export type FactoryRefusalEvidence = Readonly<
  Record<string, string | number | boolean | null>
>;

/** 一条拒绝结果。`reason` 是守卫族（稳定），`code` 是具体原因（稳定）。 */
export interface FactoryRefusal {
  readonly ok: false;
  readonly reason: string;
  readonly code: string;
  readonly message: string;
  readonly evidence?: FactoryRefusalEvidence;
}

/** 模块表里的单个 factory。 */
export interface FactoryEntry {
  readonly key: string;
  readonly functionPath: NodePath<
    t.FunctionExpression | t.ArrowFunctionExpression
  >;
  readonly functionNode: t.FunctionExpression | t.ArrowFunctionExpression;
  readonly index: number;
}

/** `analyzeFactoryMap()` 的结果。 */
export type FactoryMapResult =
  | {
      readonly ok: true;
      readonly factories: Map<string, FactoryEntry>;
      readonly keys: string[];
    }
  | FactoryRefusal;

/** 模块表解析选项。 */
export interface FactoryMapOptions {
  readonly maxFactories?: number;
}
/** 一条字面量 require 边。 */
export interface FactoryEdge {
  readonly targetKey: string;
  readonly callPath: NodePath<t.CallExpression>;
}

/** `analyzeFactory()` 的结果。 */
export type FactoryAnalysis =
  | {
      readonly ok: true;
      readonly edges: FactoryEdge[];
      readonly paramNames: string[];
      readonly moduleName: string | null;
      readonly exportsName: string | null;
      readonly requireName: string | null;
    }
  | FactoryRefusal;

type FactoryDefinition =
  | {
      readonly ok: true;
      readonly functionNode: t.FunctionExpression | t.ArrowFunctionExpression;
      readonly body: t.BlockStatement;
      readonly paramNames: string[];
      readonly moduleName: string | null;
      readonly exportsName: string | null;
      readonly requireName: string | null;
      readonly requireBinding: Binding | null;
    }
  | FactoryRefusal;

type FactoryFacts =
  | { readonly ok: true; readonly edges: FactoryEdge[] }
  | FactoryRefusal;

interface FactoryFactsInput {
  readonly body: t.BlockStatement;
  readonly paramNames: string[];
  readonly requireBinding: Binding | null;
  readonly moduleKeys: ReadonlySet<string>;
}

/** factory 图输入：静态模块表与入口 id。 */
export interface FactoryGraphInput {
  readonly modules: ReadonlyMap<
    string,
    { readonly edges: readonly { readonly targetKey: string }[] }
  >;
  readonly roots: readonly string[];
}

interface OrderedFactoryGraph {
  readonly ok: true;
  readonly order: string[];
}

type GraphVisitResult = FactoryAccepted | FactoryRefusal;

interface FactoryAccepted {
  readonly ok: true;
}

function acceptedFactory() {
  const accepted: FactoryAccepted = { ok: true };

  return accepted;
}

type FailFactory = (reason: string, code: string, message: string) => void;

/**
 * 构造一条拒绝结果。`reason` 是守卫族（稳定），`code` 是具体原因（稳定）。
 */
export function factoryRefusal(
  reason: string,
  code: string,
  message: string,
  evidence?: FactoryRefusalEvidence
) {
  const refusal: FactoryRefusal = {
    ok: false,
    reason,
    code,
    message,
    ...(evidence ? { evidence } : {}),
  };

  return refusal;
}

/**
 * 对象字面量属性键 → 规范字符串键。
 * 计算键、模板键、正则键等一律返回 null（调用方拒绝）。
 */
export function staticFactoryKey(node: t.Node | null | undefined) {
  if (t.isIdentifier(node)) {
    return node.name;
  }

  if (t.isStringLiteral(node)) {
    return node.value;
  }

  if (t.isNumericLiteral(node)) {
    return String(node.value);
  }

  if (t.isBigIntLiteral(node)) {
    return String(node.value);
  }

  return null;
}

/**
 * `require(...)` 实参 → 规范 id。只接受字符串 / 数字字面量。
 */
export function literalRequireKey(node: t.Node | null | undefined) {
  if (t.isStringLiteral(node) || t.isNumericLiteral(node)) {
    return String(node.value);
  }

  return null;
}

/**
 * 解析静态 factory 表。
 *
 * 接受：对象字面量、静态键、函数表达式 / 箭头函数值。
 * 拒绝：spread、计算键、`__proto__`、访问器、重复键、非函数值、async /
 * generator factory，以及超过预算的模块数。
 */
export function analyzeFactoryMap(
  mapPath: NodePath<t.ObjectExpression>,
  options: FactoryMapOptions = {}
) {
  const maxFactories = options.maxFactories ?? DEFAULT_MAX_FACTORIES;
  const node = mapPath?.node;

  if (!t.isObjectExpression(node)) {
    return factoryRefusal(
      "unsupported-table",
      "table-not-object",
      "模块表必须是对象字面量"
    );
  }

  const propertyPaths = mapPath.get("properties");
  const factories = new Map<string, FactoryEntry>();
  const keys: string[] = [];

  for (const propertyPath of propertyPaths) {
    if (!propertyPath.isObjectProperty() || propertyPath.node.computed) {
      return factoryRefusal(
        "unsupported-table",
        "table-non-static-key",
        "模块表包含 spread / 计算键 / 访问器，无法静态枚举"
      );
    }

    const key = staticFactoryKey(propertyPath.node.key);

    if (key == null) {
      return factoryRefusal(
        "unsupported-table",
        "table-non-static-key",
        "模块表键不是静态字符串 / 数字"
      );
    }

    if (Object.hasOwn(Object.prototype, key)) {
      return factoryRefusal(
        "unsupported-table",
        "table-proto-key",
        `模块表包含原型链键 ${key}`
      );
    }

    if (factories.has(key)) {
      return factoryRefusal(
        "unsupported-table",
        "table-duplicate-key",
        `模块表包含重复键 ${key}`
      );
    }

    const valuePath = propertyPath.get("value");

    if (
      !valuePath.isFunctionExpression() &&
      !valuePath.isArrowFunctionExpression()
    ) {
      return factoryRefusal(
        "unsupported-table",
        "table-non-function",
        `模块 ${key} 的 factory 不是函数表达式 / 箭头函数`
      );
    }

    const value = valuePath.node;

    if (value.async || value.generator) {
      return factoryRefusal(
        "unsupported-table",
        "table-async-factory",
        `模块 ${key} 的 factory 是 async / generator`
      );
    }

    factories.set(key, {
      key,
      functionPath: valuePath,
      functionNode: value,
      index: keys.length,
    });
    keys.push(key);
  }

  if (factories.size > maxFactories) {
    return factoryRefusal(
      "budget",
      "factory-budget",
      `模块数 ${factories.size} 超过预算 ${maxFactories}`,
      { factories: factories.size, maxFactories }
    );
  }

  const result: FactoryMapResult = { ok: true, factories, keys };

  return result;
}

/**
 * 分析单个 module factory：参数形态、作用域安全、字面量 require 边。
 *
 * 只接受 `(module, exports, __webpack_require__)` 的前缀（0–3 个普通
 * Identifier 参数）。factory 体必须满足：
 * - 无 directive / `this` / `arguments` / `eval` / `with` / async / yield /
 *   dynamic import / 宿主 `require`;
 * - `module` 参数只允许 `module.exports` 成员访问；
 * - `__webpack_require__` 参数的所有引用都是**立即执行**的单字面量调用；
 * - 工厂作用域内的 `var` 只能是 factory body 的直接子语句（解包时转成
 *   块级 `let`），且声明前无读取 / 写入；
 * - 工厂作用域内不得有 FunctionDeclaration（Annex B / 全局属性差异）。
 */
export function analyzeFactory(
  factoryPath: NodePath<t.Function>,
  { moduleKeys }: { readonly moduleKeys: ReadonlySet<string> }
) {
  const definition = inspectFactoryDefinition(factoryPath);

  if (!definition.ok) {
    return definition;
  }

  const facts = collectFactoryFacts(factoryPath, {
    ...definition,
    moduleKeys,
  });

  if (!facts.ok) {
    return facts;
  }

  const references = validateRequireReferenceSet(
    definition.requireBinding,
    facts.edges
  );

  if (!references.ok) {
    return references;
  }

  const members = checkRequireMemberReferences(
    factoryPath,
    definition.requireBinding
  );

  if (!members.ok) {
    return members;
  }

  facts.edges.sort(
    (left, right) =>
      (left.callPath.node.start ?? 0) - (right.callPath.node.start ?? 0)
  );

  const leading = validateLeadingRequires(
    definition.body,
    facts.edges,
    definition.paramNames
  );

  if (!leading.ok) {
    return leading;
  }

  const result: FactoryAnalysis = {
    ok: true,
    edges: facts.edges,
    paramNames: definition.paramNames,
    moduleName: definition.moduleName,
    exportsName: definition.exportsName,
    requireName: definition.requireName,
  };

  return result;
}

/** 校验 factory 的函数形态、参数与 module / require 参数绑定。 */
function inspectFactoryDefinition(factoryPath: NodePath<t.Function>) {
  const functionNode = factoryPath?.node;

  if (!functionNode) {
    return factoryRefusal(
      "unsupported-factory",
      "factory-missing",
      "factory 节点缺失"
    );
  }

  if (
    !t.isFunctionExpression(functionNode) &&
    !t.isArrowFunctionExpression(functionNode)
  ) {
    return factoryRefusal(
      "unsupported-factory",
      "factory-not-function",
      "factory 不是函数表达式 / 箭头函数"
    );
  }

  if (functionNode.async || functionNode.generator) {
    return factoryRefusal(
      "unsupported-factory",
      "factory-async",
      "factory 是 async / generator"
    );
  }

  // 具名函数表达式的名字只存在于函数自身作用域；解包到块级作用域会丢失
  // 该绑定（递归 / 自引用会变成未绑定引用），一律拒绝。
  if (t.isFunctionExpression(functionNode) && functionNode.id) {
    return factoryRefusal(
      "unsupported-factory",
      "factory-named-expression",
      "factory 是具名函数表达式"
    );
  }

  if (!t.isBlockStatement(functionNode.body)) {
    return factoryRefusal(
      "unsupported-factory",
      "factory-expression-body",
      "factory 必须使用块体"
    );
  }

  const body = functionNode.body;

  if ((body.directives ?? []).length > 0) {
    return factoryRefusal(
      "directive",
      "factory-directive",
      "factory 体内含 directive，解包会改变严格模式"
    );
  }

  const params = functionNode.params;

  if (params.length > 3) {
    return factoryRefusal(
      "unsupported-factory",
      "factory-params",
      "factory 参数超过 3 个"
    );
  }

  const paramNames: string[] = [];

  for (const param of params) {
    if (!t.isIdentifier(param)) {
      return factoryRefusal(
        "unsupported-factory",
        "factory-param-pattern",
        "factory 参数必须是普通 Identifier"
      );
    }

    if (paramNames.includes(param.name)) {
      return factoryRefusal(
        "unsupported-factory",
        "factory-param-duplicate",
        `factory 参数 ${param.name} 重复`
      );
    }

    paramNames.push(param.name);
  }

  const moduleName = paramNames[0] ?? null;
  const exportsName = paramNames[1] ?? null;
  const requireName = paramNames[2] ?? null;

  if (moduleName) {
    const moduleBinding = factoryPath.scope.getBinding(moduleName);

    if (!moduleBinding || moduleBinding.identifier !== params[0]) {
      return factoryRefusal(
        "unsupported-factory",
        "factory-module-binding",
        "module 参数绑定无法解析"
      );
    }

    if (!moduleBinding.constant) {
      return factoryRefusal(
        "unsupported-factory",
        "factory-module-reassigned",
        "module 参数被重新赋值"
      );
    }

    for (const reference of moduleBinding.referencePaths) {
      const memberPath = reference.parentPath;

      if (
        !memberPath?.isMemberExpression() ||
        memberPath.node.object !== reference.node ||
        staticMemberName(memberPath.node) !== "exports"
      ) {
        return factoryRefusal(
          "unsupported-factory",
          "factory-module-escape",
          "module 参数只允许 module.exports 成员访问"
        );
      }
    }
  }

  let requireBinding: Binding | null = null;

  if (requireName) {
    requireBinding = factoryPath.scope.getBinding(requireName) ?? null;

    if (!requireBinding || requireBinding.identifier !== params[2]) {
      return factoryRefusal(
        "dynamic-require",
        "require-binding",
        "__webpack_require__ 参数绑定无法解析"
      );
    }

    if (!requireBinding.constant) {
      return factoryRefusal(
        "dynamic-require",
        "require-alias",
        "__webpack_require__ 参数被重新赋值"
      );
    }
  }

  const result: FactoryDefinition = {
    ok: true,
    functionNode,
    body,
    paramNames,
    moduleName,
    exportsName,
    requireName,
    requireBinding,
  };

  return result;
}

/** 遍历 factory body，收集 require 边与作用域 / 宿主 / 动态代码拒绝。 */
function collectFactoryFacts(
  factoryPath: NodePath<t.Function>,
  { body, paramNames, requireBinding, moduleKeys }: FactoryFactsInput
) {
  const edges: FactoryEdge[] = [];
  const varNames = new Set<string>();
  let refusal: FactoryRefusal | null = null;

  const fail: FailFactory = (reason, code, message) => {
    if (!refusal) {
      refusal = factoryRefusal(reason, code, message);
    }
  };

  factoryPath.traverse({
    enter(path) {
      if (UNSAFE_NODE_TYPES.has(path.node.type)) {
        fail(
          "unsupported-factory",
          "factory-unsafe-node",
          `factory 含 ${path.node.type}`
        );
      }

      if (t.isImportExpression(path.node)) {
        fail("async-chunk", "dynamic-import", "factory 含动态 import()");
      }
    },

    CallExpression(path) {
      const { callee } = path.node;

      if (t.isImport(callee) || t.isImportExpression(path.node)) {
        fail("async-chunk", "dynamic-import", "factory 含动态 import()");
        return;
      }

      if (
        t.isIdentifier(callee) &&
        callee.name === "eval" &&
        !path.scope.getBinding("eval")
      ) {
        fail("unsupported-factory", "factory-dynamic-code", "factory 含 eval");
        return;
      }

      if (
        t.isIdentifier(callee) &&
        callee.name === "Function" &&
        !path.scope.getBinding("Function")
      ) {
        fail(
          "unsupported-factory",
          "factory-dynamic-code",
          "factory 含 Function 构造器"
        );
        return;
      }

      if (
        t.isIdentifier(callee) &&
        HOST_REQUIRE_NAMES.has(callee.name) &&
        !path.scope.getBinding(callee.name)
      ) {
        fail(
          "host-module",
          "host-require",
          `factory 引用未绑定的宿主 ${callee.name}`
        );
        return;
      }

      if (requireBinding && t.isIdentifier(callee)) {
        const binding = path.scope.getBinding(callee.name);

        if (binding === requireBinding) {
          validateRequireCall(path, factoryPath, moduleKeys, edges, fail);
        }
      }
    },

    NewExpression(path) {
      if (
        t.isIdentifier(path.node.callee, { name: "Function" }) &&
        !path.scope.getBinding("Function")
      ) {
        fail(
          "unsupported-factory",
          "factory-dynamic-code",
          "factory 含 Function 构造器"
        );
      }
    },

    ReferencedIdentifier(path) {
      const { name } = path.node;
      const binding = path.scope.getBinding(name);

      if (binding) {
        let scopePath = binding.scope?.path ?? null;
        let accessible = scopePath?.isProgram() ?? false;

        while (!accessible && scopePath) {
          if (scopePath.node === factoryPath.node) {
            accessible = true;
            break;
          }

          scopePath = scopePath.parentPath;
        }

        if (!accessible) {
          fail(
            "unsupported-factory",
            "factory-outer-binding",
            `factory 引用外层绑定 ${name}`
          );
        }

        return;
      }

      if (HOST_REQUIRE_NAMES.has(name)) {
        fail("host-module", "host-require", `factory 引用未绑定的宿主 ${name}`);
        return;
      }

      if (HOST_MODULE_NAMES.has(name)) {
        fail(
          "host-module",
          "host-module-binding",
          `factory 引用未绑定的宿主 ${name}`
        );
        return;
      }

      if (name === "__webpack_require__") {
        fail(
          "dynamic-require",
          "require-unbound",
          "factory 引用未绑定的 __webpack_require__"
        );
        return;
      }

      if (name === "arguments") {
        fail(
          "unsupported-factory",
          "factory-arguments",
          "factory 引用 arguments，解包后该绑定不再存在"
        );
        return;
      }

      if (name === "eval" || name === "Function") {
        fail(
          "unsupported-factory",
          "factory-dynamic-code",
          `factory 引用未绑定的 ${name}`
        );
      }
    },

    ReturnStatement(path) {
      if (path.getFunctionParent() === factoryPath) {
        fail(
          "unsupported-factory",
          "factory-return",
          "factory 顶层 return 无法在块级解包中保持"
        );
      }
    },

    FunctionDeclaration(path) {
      if (path.getFunctionParent() === factoryPath) {
        fail(
          "unsupported-factory",
          "factory-function-declaration",
          "factory 作用域的 FunctionDeclaration 会引入 Annex B / 全局属性差异"
        );
      }
    },

    VariableDeclaration(path) {
      if (path.node.kind !== "var") {
        return;
      }

      if (path.getFunctionParent() !== factoryPath) {
        return;
      }

      if (path.parentPath?.node !== body) {
        fail(
          "unsupported-factory",
          "factory-var-scope",
          "factory 作用域的 var 必须直接位于 factory body"
        );
        return;
      }

      for (const declarator of path.node.declarations) {
        if (!t.isIdentifier(declarator.id)) {
          fail(
            "unsupported-factory",
            "factory-var-pattern",
            "factory 顶层 var 必须是普通 Identifier"
          );
          continue;
        }

        const name = declarator.id.name;

        if (paramNames.includes(name)) {
          fail(
            "unsupported-factory",
            "factory-var-param",
            `factory 顶层 var ${name} 与参数同名`
          );
          continue;
        }

        if (varNames.has(name)) {
          fail(
            "unsupported-factory",
            "factory-var-redeclare",
            `factory 顶层 var ${name} 重复声明`
          );
          continue;
        }

        varNames.add(name);

        const binding = factoryPath.scope.getBinding(name);

        if (!binding) {
          continue;
        }

        checkVarHoisting(binding, path.node, fail);
      }
    },
  });

  if (refusal) {
    return refusal;
  }

  const result: FactoryFacts = { ok: true, edges };

  return result;
}

/** require 绑定的每个引用都必须是已证明的调用；别名 / 值逃逸拒绝。 */
function validateRequireReferenceSet(
  requireBinding: Binding | null,
  edges: readonly FactoryEdge[]
) {
  if (!requireBinding) {
    return acceptedFactory();
  }

  const callCallees = new Set<t.Node>(
    edges.map((edge) => edge.callPath.node.callee)
  );

  for (const reference of requireBinding.referencePaths) {
    if (reference.node && callCallees.has(reference.node)) {
      continue;
    }

    const parent = reference.parentPath;

    // 成员访问（require.e / require.context / require.d …）由下面的
    // 专项扫描给出更具体的拒绝码；这里只兜住别名 / 值逃逸。
    if (parent?.isMemberExpression() && parent.node.object === reference.node) {
      continue;
    }

    return factoryRefusal(
      "dynamic-require",
      "require-alias",
      "__webpack_require__ 被别名或作为值逃逸"
    );
  }

  return acceptedFactory();
}

/** require.e / require.context / require.d … 的专项拒绝。 */
function checkRequireMemberReferences(
  factoryPath: NodePath<t.Function>,
  requireBinding: Binding | null
) {
  if (!requireBinding) {
    return acceptedFactory();
  }

  let refusal: FactoryRefusal | null = null;

  factoryPath.traverse({
    MemberExpression(path) {
      if (refusal) {
        return;
      }

      if (
        !t.isIdentifier(path.node.object) ||
        path.node.object.name !== requireBinding.identifier?.name
      ) {
        return;
      }

      if (path.scope.getBinding(path.node.object.name) !== requireBinding) {
        return;
      }

      const key = staticMemberName(path.node);

      if (key === "e") {
        refusal = factoryRefusal(
          "async-chunk",
          "async-chunk",
          "factory 使用 require.e 异步 chunk"
        );
      } else if (key === "context") {
        refusal = factoryRefusal(
          "dynamic-require",
          "require-context",
          "factory 使用 require.context"
        );
      } else {
        refusal = factoryRefusal(
          "dynamic-require",
          "require-member",
          "__webpack_require__ 被当作成员对象使用"
        );
      }
    },
  });

  return refusal ?? acceptedFactory();
}

/**
 * 依赖先序展开只有在「要求发生在模块体其余语句之前」时才能保持副作用
 * 顺序：否则原程序会先执行 require 之前的语句，再执行依赖模块；而静态
 * 展开会把依赖模块整体提前。
 *
 * 因此要求：从模块体第一条语句到**最后一条含 require 的语句**为止，
 * 每条都必须是纯 require 语句：
 * - `__webpack_require__(id);`
 * - `var x = __webpack_require__(id);`（每个 declarator 都是 require）
 * - `target = __webpack_require__(id);`（target 必须根植于 `module` /
 *   `exports` 参数；其它赋值目标可能是全局可观察写入）
 *
 * require 之后的语句不受限制（它们原本就排在依赖执行之后）。
 */
function validateLeadingRequires(
  body: t.BlockStatement,
  edges: readonly FactoryEdge[],
  paramNames: readonly string[]
) {
  if (edges.length === 0) {
    return acceptedFactory();
  }

  const statements = body.body;
  const edgeCalls = new Set(edges.map((edge) => edge.callPath.node));
  const localRoots = new Set(paramNames.slice(0, 2));
  let lastEdgeIndex = -1;

  for (let index = 0; index < statements.length; index += 1) {
    const statement = statements[index];

    if (statement && containsEdgeCall(statement, edgeCalls)) {
      lastEdgeIndex = index;
    }
  }

  for (let index = 0; index <= lastEdgeIndex; index += 1) {
    const statement = statements[index];

    if (
      !statement ||
      !isRequireOnlyStatement(statement, edgeCalls, localRoots)
    ) {
      return factoryRefusal(
        "dynamic-require",
        "require-not-leading",
        "模块体在 require 之前含其他语句，静态展开会改变副作用顺序"
      );
    }
  }

  return acceptedFactory();
}

function containsEdgeCall(node: t.Node, edgeCalls: ReadonlySet<t.Node>) {
  let found = false;

  t.traverseFast(node, (child) => {
    if (!found && edgeCalls.has(child)) {
      found = true;
    }
  });

  return found;
}

function isRequireOnlyStatement(
  statement: t.Statement,
  edgeCalls: ReadonlySet<t.Node>,
  localRoots: ReadonlySet<string>
) {
  if (t.isExpressionStatement(statement)) {
    return isRequireOnlyExpression(statement.expression, edgeCalls, localRoots);
  }

  if (t.isVariableDeclaration(statement)) {
    return (
      statement.declarations.length > 0 &&
      statement.declarations.every(
        (declarator) =>
          t.isIdentifier(declarator.id) &&
          declarator.init &&
          edgeCalls.has(declarator.init)
      )
    );
  }

  return false;
}

function isRequireOnlyExpression(
  expression: t.Expression,
  edgeCalls: ReadonlySet<t.Node>,
  localRoots: ReadonlySet<string>
) {
  if (edgeCalls.has(expression)) {
    return true;
  }

  return Boolean(
    t.isAssignmentExpression(expression, { operator: "=" }) &&
    edgeCalls.has(expression.right) &&
    isSideEffectFreeTarget(expression.left) &&
    localRoots.has(memberRootName(expression.left) ?? "")
  );
}

function memberRootName(node: t.Node) {
  let current = node;

  while (t.isMemberExpression(current)) {
    current = current.object;
  }

  return t.isIdentifier(current) ? current.name : null;
}

function isSideEffectFreeTarget(node: t.Node) {
  if (t.isIdentifier(node)) {
    return true;
  }

  if (!t.isMemberExpression(node)) {
    return false;
  }

  if (node.computed) {
    if (!t.isStringLiteral(node.property)) {
      return false;
    }
  } else if (!t.isIdentifier(node.property)) {
    return false;
  }

  return isSideEffectFreeTarget(node.object);
}

/**
 * 按入口做 DFS 后序拓扑排序（依赖先于依赖者）。
 *
 * 调用方必须先用 {@link validateLeadingRequires} 证明每个模块的 require
 * 都在模块体其余语句之前；在该前提下，后序即 webpack 对顶层 require 的
 * 实际执行顺序，静态展开与懒执行在无环图上的副作用顺序一致。环、未知
 * id 一律拒绝。
 */
export function orderFactoryGraph({ modules, roots }: FactoryGraphInput) {
  if (!Array.isArray(roots) || roots.length === 0) {
    return factoryRefusal(
      "unsupported-runtime",
      "no-root",
      "未找到静态入口 require"
    );
  }

  const state = new Map<string, number>();
  const order: string[] = [];

  const visit: (key: string) => GraphVisitResult = (key) => {
    const module = modules.get(key);

    if (!module) {
      return factoryRefusal(
        "dynamic-require",
        "require-unknown-module",
        `require id ${key} 不在静态模块表中`
      );
    }

    const current = state.get(key) ?? 0;

    if (current === 1) {
      return factoryRefusal(
        "circular",
        "circular-dependency",
        `模块图包含环（${key}）`
      );
    }

    if (current === 2) {
      return acceptedFactory();
    }

    state.set(key, 1);

    for (const edge of module.edges) {
      const result = visit(edge.targetKey);

      if (!result.ok) {
        return result;
      }
    }

    state.set(key, 2);
    order.push(key);

    return acceptedFactory();
  };

  for (const root of roots) {
    const result = visit(root);

    if (!result.ok) {
      return result;
    }
  }

  const result: OrderedFactoryGraph = { ok: true, order };

  return result;
}

/** 成员访问的静态属性名；动态键返回 null。 */
export function staticMemberName(node: t.Node | null | undefined) {
  if (!t.isMemberExpression(node)) {
    return null;
  }

  if (!node.computed && t.isIdentifier(node.property)) {
    return node.property.name;
  }

  if (node.computed && t.isStringLiteral(node.property)) {
    return node.property.value;
  }

  if (node.computed && t.isNumericLiteral(node.property)) {
    return String(node.property.value);
  }

  return null;
}

/**
 * 校验 factory 的 require 调用：单实参、字面量、id 存在、立即执行。
 */
function validateRequireCall(
  path: NodePath<t.CallExpression>,
  factoryPath: NodePath<t.Function>,
  moduleKeys: ReadonlySet<string>,
  edges: FactoryEdge[],
  fail: FailFactory
) {
  const args = path.node.arguments;

  if (args.length !== 1 || t.isSpreadElement(args[0])) {
    fail(
      "dynamic-require",
      "require-args",
      "__webpack_require__ 必须恰好接收一个非 spread 实参"
    );
    return;
  }

  const key = literalRequireKey(args[0]);

  if (key == null) {
    fail(
      "dynamic-require",
      "require-non-literal",
      "__webpack_require__ 实参不是字面量"
    );
    return;
  }

  if (!moduleKeys.has(key)) {
    fail(
      "dynamic-require",
      "require-unknown-module",
      `require id ${key} 不在静态模块表中`
    );
    return;
  }

  const deferred = eagerCallRefusal(path, factoryPath);

  if (deferred) {
    fail(
      "dynamic-require",
      "require-deferred",
      "require 不在 factory 的立即执行路径上"
    );
    return;
  }

  edges.push({ targetKey: key, callPath: path });
}

/**
 * 调用是否位于 owner 函数的立即执行路径上。
 *
 * 允许：owner body 直接语句中的普通表达式。拒绝：嵌套函数、条件 / 循环 /
 * switch / try / 逻辑短路，以及任何非 owner body 直接语句的调用。
 */
export function eagerCallRefusal(
  callPath: NodePath,
  ownerFunctionPath: NodePath<t.Function> | null | undefined
) {
  if (!ownerFunctionPath?.node) {
    return "call-deferred";
  }

  let current: NodePath | null = callPath;
  const ownerBody = ownerFunctionPath?.node?.body;

  while (current && current.node !== ownerFunctionPath.node) {
    const parent: NodePath | null = current.parentPath;

    if (!parent) {
      return "call-deferred";
    }

    if (parent.isFunction() && parent.node !== ownerFunctionPath.node) {
      return "call-deferred";
    }

    if (
      parent.isIfStatement() ||
      parent.isConditionalExpression() ||
      parent.isLogicalExpression() ||
      parent.isSwitchStatement() ||
      parent.isTryStatement() ||
      parent.isCatchClause() ||
      parent.isWhileStatement() ||
      parent.isDoWhileStatement() ||
      parent.isForStatement() ||
      parent.isForInStatement() ||
      parent.isForOfStatement()
    ) {
      return "call-deferred";
    }

    current = parent;
  }

  const statement = callPath.getStatementParent();

  if (!statement || statement.parentPath?.node !== ownerBody) {
    return "call-deferred";
  }

  return null;
}

/** factory 作用域 var 的声明前读取 / 写入会变成 let 的 TDZ 差异。 */
function checkVarHoisting(
  binding: Binding,
  declarationNode: t.Node,
  fail: FailFactory
) {
  const declarationEnd = declarationNode.end;

  if (typeof declarationEnd !== "number" || !Number.isInteger(declarationEnd)) {
    fail(
      "unsupported-factory",
      "factory-var-hoisting",
      "factory var 缺少位置信息，无法证明声明顺序"
    );
    return;
  }

  const tooEarly = (node: t.Node | null | undefined) => {
    if (!node) {
      return false;
    }

    if (typeof node.start !== "number" || !Number.isInteger(node.start)) {
      return true;
    }

    return node.start < declarationEnd;
  };

  for (const reference of binding.referencePaths) {
    if (tooEarly(reference.node)) {
      fail(
        "unsupported-factory",
        "factory-var-hoisting",
        `factory var ${binding.identifier?.name} 在声明前被读取`
      );
      return;
    }
  }

  for (const violation of binding.constantViolations) {
    if (tooEarly(violation.node)) {
      fail(
        "unsupported-factory",
        "factory-var-hoisting",
        `factory var ${binding.identifier?.name} 在声明前被写入`
      );
      return;
    }
  }
}
