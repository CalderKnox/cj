import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { collectGlobalMemberWrites } from "@cj/core/utils/globals.js";
import { isAlive } from "@cj/core/utils/path.js";

import { isInitializedBeforeRead } from "../../inline/binding-initialization.js";
import {
  collectInlineDynamicScope,
  directOrWithScopeReason,
} from "../../inline/program-facts.js";
import type { InlineDynamicScope } from "../../inline/program-facts.js";
import { isInDirectivePrologue } from "../../statement/directive.js";
import {
  CODE_ANALYSIS_THREW,
  CODE_APPLY_THREW,
  GUARD_ANALYSIS,
  KIND_TEMPLATE,
  applySafely,
  candidateFromPath,
  fail,
  isProgramBindingGlobalAliasRisk,
  recordVerdict,
} from "./shared.js";
import type { Es6Context } from "./shared.js";

/**
 * 模板 pre-pass 在 `+` 链 / 无表达式模板上写入的临时标记。
 *
 * `buildPlugins()` 的常量折叠会把 `"a" + "b"` 和 `` `ab` `` 都折成 `"ab"`，
 * 使 ES6 pass 在 Program.exit 看不到原始候选。pre-pass 在 Program.enter
 * 先把候选替换成**带标记的 StringLiteral**（折叠后仍是同一值且不会被再次
 * 改写），Program.exit 再把标记还原成 TemplateLiteral。标记只存在于 AST，
 * 不会进入输出。
 */
const TEMPLATE_LITERAL_MARKER = "__es6TemplateLiteral";

/** pre-pass 只处理纯字符串字面量 / 模板，不存在全局别名绑定候选。 */
const EMPTY_MEMBER_WRITES: ReadonlySet<string> = new Set<string>();

interface TemplateLiteralMarker {
  value: string;
  recovered: boolean;
  start: number | null;
  end: number | null;
}

type MarkedStringLiteral = t.StringLiteral & {
  [TEMPLATE_LITERAL_MARKER]?: TemplateLiteralMarker;
};

/**
 * (c) 全字符串 `+` 链 → 模板字符串。
 *
 * 只接受无 tag、每个操作数都是字符串字面量或无表达式模板的链；cooked 值
 * 逐字符保持。
 */
export function runTemplates(context: Es6Context) {
  const memberWrites = collectGlobalMemberWrites(context.programPath);
  const dynamicScope = collectInlineDynamicScope(context.programPath);
  const candidates: {
    path: NodePath<t.BinaryExpression>;
    leaves: t.Node[];
  }[] = [];

  context.programPath.traverse({
    BinaryExpression(path) {
      if (path.node.operator !== "+") {
        return;
      }

      // 只处理最外层 `+` 链，避免同一链被拆成多个候选。
      if (hasPlusAncestor(path)) {
        return;
      }

      const leaves: t.Node[] = [];
      collectPlusLeaves(path.node, leaves);

      if (
        !leaves.some(
          (leaf) => isStringLikeLeaf(leaf) || isStringProvenLeaf(leaf, path)
        )
      ) {
        return;
      }

      candidates.push({ path, leaves });
    },
  });

  for (const { path, leaves } of candidates) {
    if (!isAlive(path)) {
      continue;
    }

    const candidate = candidateFromPath(path);
    let result: ReturnType<typeof analyzeTemplateChain>;

    try {
      result = analyzeTemplateChain(
        leaves,
        path,
        context.programPath,
        memberWrites,
        dynamicScope
      );
    } catch {
      result = fail(GUARD_ANALYSIS, CODE_ANALYSIS_THREW);
    }

    if (!result.ok) {
      recordVerdict(context, candidate, {
        kind: KIND_TEMPLATE,
        verdict: "reject",
        check: result.check,
        code: result.code,
      });
      continue;
    }

    const template = templateFromSegments(result.segments);

    if (
      !applySafely(() => {
        path.replaceWith(template);
      })
    ) {
      recordVerdict(context, candidate, {
        kind: KIND_TEMPLATE,
        verdict: "reject",
        check: GUARD_ANALYSIS,
        code: CODE_APPLY_THREW,
      });
      continue;
    }

    recordVerdict(context, candidate, {
      kind: KIND_TEMPLATE,
      verdict: "accept",
      check: result.proven ? "proven-string-operand" : "all-operands-string",
      code: result.proven ? "string-binding" : null,
    });
  }
}

/**
 * 在 `buildPlugins()` 的常量折叠之前保护模板候选。
 *
 * 对每个可恢复的 `+` 链：替换成带标记的 StringLiteral；对每个已存在的
 * 无表达式模板：同样替换，避免被常量折叠降级为字符串。Program.exit 的
 * `restoreTemplateLiterals` 再把标记还原成 TemplateLiteral。
 *
 * 动态作用域（direct eval / with）时整体跳过；Program.exit 仍会记录
 * fail-closed 的 Program reject。
 */
export function runTemplateLiteralPrePass(context: Es6Context) {
  if (directOrWithScopeReason(collectInlineDynamicScope(context.programPath))) {
    return;
  }

  const chains: {
    path: NodePath<t.BinaryExpression>;
    cooked: string;
    recovered: boolean;
  }[] = [];
  const chainedLeaves = new Set<t.Node>();

  context.programPath.traverse({
    BinaryExpression(path) {
      if (path.node.operator !== "+" || hasPlusAncestor(path)) {
        return;
      }

      const leaves: t.Node[] = [];
      collectPlusLeaves(path.node, leaves);

      if (!leaves.every(isStringLikeLeaf)) {
        return;
      }

      const result = analyzeTemplateChain(
        leaves,
        path,
        context.programPath,
        EMPTY_MEMBER_WRITES
      );

      if (!result.ok) {
        // 拒绝的链交给 Program.exit 的正式类别记录 reject。
        return;
      }

      // directive prologue 位置不能出现“临时字符串字面量”，否则中间 pass
      // 可能把它当成 directive 处理。
      if (isInDirectivePrologue(path)) {
        return;
      }

      for (const leaf of leaves) {
        chainedLeaves.add(leaf);
      }

      chains.push({ path, cooked: cookedOf(result.segments), recovered: true });
    },
  });

  const templates: {
    path: NodePath<t.TemplateLiteral>;
    cooked: string;
    recovered: boolean;
  }[] = [];

  context.programPath.traverse({
    TemplateLiteral(path) {
      if (path.node.expressions.length !== 0) {
        return;
      }

      if (path.parentPath?.isTaggedTemplateExpression()) {
        return;
      }

      if (chainedLeaves.has(path.node) || isInDirectivePrologue(path)) {
        return;
      }

      const quasi = path.node.quasis[0];

      if (!quasi) {
        return;
      }

      const cooked = quasi.value.cooked ?? quasi.value.raw;

      if (typeof cooked !== "string") {
        return;
      }

      templates.push({ path, cooked, recovered: false });
    },
  });

  for (const item of [...chains, ...templates]) {
    if (!isAlive(item.path)) {
      continue;
    }

    const original = item.path.node;
    const replacement: MarkedStringLiteral = Object.assign(
      t.stringLiteral(item.cooked),
      {
        [TEMPLATE_LITERAL_MARKER]: {
          value: item.cooked,
          recovered: item.recovered,
          start:
            typeof original.start === "number" &&
            Number.isInteger(original.start)
              ? original.start
              : null,
          end:
            typeof original.end === "number" && Number.isInteger(original.end)
              ? original.end
              : null,
        } satisfies TemplateLiteralMarker,
      }
    );

    if (Number.isInteger(original.start)) {
      replacement.start = original.start;
    }

    if (Number.isInteger(original.end)) {
      replacement.end = original.end;
    }

    if (original.loc) {
      replacement.loc = original.loc;
    }

    applySafely(() => {
      item.path.replaceWith(replacement);
    });
  }
}

/**
 * 把 pre-pass 写入的标记 StringLiteral 还原成 TemplateLiteral。
 *
 * 只有 `recovered: true`（源自 `+` 链）的还原记录 accept decision；
 * 已存在的模板只做语法保持，不计入恢复指标。
 */
export function restoreTemplateLiterals(context: Es6Context) {
  const marked: {
    path: NodePath<t.StringLiteral>;
    meta: TemplateLiteralMarker;
  }[] = [];

  context.programPath.traverse({
    StringLiteral(path) {
      const meta = readTemplateMarker(path.node);

      if (meta) {
        marked.push({ path, meta });
      }
    },
  });

  for (const { path, meta } of marked) {
    if (!isAlive(path)) {
      continue;
    }

    const template = t.templateLiteral(
      [
        t.templateElement(
          { raw: escapeTemplateRaw(meta.value), cooked: meta.value },
          true
        ),
      ],
      []
    );

    if (Number.isInteger(meta.start) && meta.start !== null) {
      template.start = meta.start;
    }

    if (Number.isInteger(meta.end) && meta.end !== null) {
      template.end = meta.end;
    }

    if (
      !applySafely(() => {
        path.replaceWith(template);
      })
    ) {
      continue;
    }

    if (meta.recovered) {
      const candidate = candidateFromPath(path);

      recordVerdict(
        context,
        { ...candidate, nodeType: "BinaryExpression" },
        {
          kind: KIND_TEMPLATE,
          verdict: "accept",
          check: "all-operands-string",
          code: null,
        }
      );
    }
  }
}

/** 读取 pre-pass 写入的标记；类型安全地从节点上取回纯数据。 */
function readTemplateMarker(node: t.StringLiteral) {
  const meta: unknown = Reflect.get(node, TEMPLATE_LITERAL_MARKER);

  if (typeof meta !== "object" || meta === null) {
    return null;
  }

  const value: unknown = Reflect.get(meta, "value");

  if (typeof value !== "string") {
    return null;
  }

  const start: unknown = Reflect.get(meta, "start");
  const end: unknown = Reflect.get(meta, "end");

  return {
    value,
    recovered: Reflect.get(meta, "recovered") === true,
    start: typeof start === "number" ? start : null,
    end: typeof end === "number" ? end : null,
  };
}

function hasPlusAncestor(path: NodePath) {
  let current = path.parentPath;

  while (current?.node && current.isParenthesizedExpression?.()) {
    current = current.parentPath;
  }

  return Boolean(
    current?.isBinaryExpression?.() && current.node.operator === "+"
  );
}

function collectPlusLeaves(node: t.Node, leaves: t.Node[]) {
  const unwrapped = unwrapParenthesized(node);

  if (t.isBinaryExpression(unwrapped) && unwrapped.operator === "+") {
    collectPlusLeaves(unwrapped.left, leaves);
    collectPlusLeaves(unwrapped.right, leaves);
    return;
  }

  leaves.push(unwrapped);
}

function unwrapParenthesized(node: t.Node) {
  let current = node;

  while (t.isParenthesizedExpression(current)) {
    current = current.expression;
  }

  return current;
}

function isStringLikeLeaf(node: t.Node) {
  return t.isStringLiteral(node) || t.isTemplateLiteral(node);
}

/**
 * 叶子是否为可静态证明为字符串的局部绑定。
 *
 * 只接受不可重绑定、已在读取前初始化、初始化器是字符串字面量或无表达式
 * 模板的 `const` / `let` / `var` 绑定。参数、import、函数声明与未知初始化器
 * 一律不证明。
 */
function isStringProvenLeaf(leaf: t.Node, usePath: NodePath) {
  return proveStringLeaf(leaf, usePath) !== null;
}

function proveStringLeaf(leaf: t.Node, usePath: NodePath) {
  if (!t.isIdentifier(leaf)) {
    return null;
  }

  const binding = usePath.scope.getBinding(leaf.name);

  if (!binding?.constant) {
    return null;
  }

  if (
    binding.kind === "param" ||
    binding.kind === "hoisted" ||
    binding.kind === "module"
  ) {
    return null;
  }

  const declarator = binding.path;

  if (
    !declarator?.isVariableDeclarator() ||
    !t.isIdentifier(declarator.node.id) ||
    declarator.node.id.name !== leaf.name ||
    !isInitializedBeforeRead(binding, usePath)
  ) {
    return null;
  }

  const init = declarator.node.init;

  if (!init) {
    return null;
  }

  return t.isStringLiteral(init) ||
    (t.isTemplateLiteral(init) && init.expressions.length === 0)
    ? binding
    : null;
}

type TemplateSegment =
  | { kind: "literal"; value: string }
  | { kind: "expression"; node: t.Expression };

function appendLiteral(segments: TemplateSegment[], value: string) {
  const last = segments.at(-1);

  if (last?.kind === "literal") {
    last.value += value;
    return;
  }

  segments.push({ kind: "literal", value });
}

function analyzeTemplateChain(
  leaves: t.Node[],
  usePath: NodePath,
  programPath: NodePath<t.Program>,
  memberWrites: ReadonlySet<string>,
  dynamicScope?: InlineDynamicScope
) {
  const segments: TemplateSegment[] = [];
  let proven = false;

  for (const leaf of leaves) {
    if (t.isTaggedTemplateExpression(leaf)) {
      return fail("string-operand", "tagged-template");
    }

    if (t.isStringLiteral(leaf)) {
      appendLiteral(segments, leaf.value);
      continue;
    }

    if (t.isTemplateLiteral(leaf)) {
      if (leaf.expressions.length > 0) {
        return fail("string-operand", "template-expression");
      }

      const quasi = leaf.quasis[0];

      if (!quasi) {
        return fail("string-operand", "template-expression");
      }

      appendLiteral(segments, quasi.value.cooked ?? quasi.value.raw);
      continue;
    }

    if (t.isIdentifier(leaf)) {
      const binding = proveStringLeaf(leaf, usePath);

      if (binding) {
        if (
          isProgramBindingGlobalAliasRisk(
            programPath,
            binding,
            memberWrites,
            dynamicScope
          )
        ) {
          return fail("string-operand", "global-alias");
        }

        segments.push({ kind: "expression", node: t.cloneNode(leaf) });
        proven = true;
        continue;
      }
    }

    return fail("string-operand", "non-string-operand");
  }

  return { ok: true as const, segments, proven };
}

/** 把有序字面量 / 表达式段转换为 TemplateLiteral。 */
function templateFromSegments(segments: readonly TemplateSegment[]) {
  const quasis: t.TemplateElement[] = [];
  const expressions: t.Expression[] = [];
  let current = "";

  for (const segment of segments) {
    if (segment.kind === "literal") {
      current += segment.value;
      continue;
    }

    quasis.push(templateElement(current, false));
    expressions.push(segment.node);
    current = "";
  }

  quasis.push(templateElement(current, true));

  return t.templateLiteral(quasis, expressions);
}

function templateElement(value: string, tail: boolean) {
  return t.templateElement(
    { raw: escapeTemplateRaw(value), cooked: value },
    tail
  );
}

function cookedOf(segments: readonly TemplateSegment[]) {
  return segments
    .map((segment) => (segment.kind === "literal" ? segment.value : ""))
    .join("");
}

/**
 * 把 cooked 字符串重新编码为模板 raw。
 *
 * 逐字符转义反斜杠、反引号、`$`、CR / LF、控制字符与 U+2028/2029，保证
 * 生成后的模板 cooked 值与输入字符串**逐字符一致**，不受模板换行归一化
 * 或 `String.raw` 影响。
 */
function escapeTemplateRaw(value: string) {
  let out = "";

  for (const ch of value) {
    const code = ch.codePointAt(0);

    switch (ch) {
      case "\\": {
        out += "\\\\";
        break;
      }

      case "`": {
        out += "\\`";
        break;
      }

      case "$": {
        // `\$` 在模板里是合法的 NonEscapeCharacter，cooked 仍为 `$`。
        out += "\\$";
        break;
      }

      case "\r": {
        out += "\\r";
        break;
      }

      case "\n": {
        out += "\\n";
        break;
      }

      case "\t": {
        out += "\\t";
        break;
      }

      case "\b": {
        out += "\\b";
        break;
      }

      case "\f": {
        out += "\\f";
        break;
      }

      case "\v": {
        out += "\\v";
        break;
      }

      default: {
        if (code !== undefined && code < 0x20) {
          out += `\\x${code.toString(16).padStart(2, "0")}`;
        } else if (code === 0x20_28) {
          out += "\\u2028";
        } else if (code === 0x20_29) {
          out += "\\u2029";
        } else {
          out += ch;
        }
      }
    }
  }

  return out;
}
