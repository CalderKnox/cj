import * as t from "@babel/types";

import { dynamicScopeReason } from "../../../../utils/globals.js";
import { isAlive } from "../../../../utils/path.js";
import { isInDirectivePrologue } from "../../statement/directive.js";
import {
  CODE_ANALYSIS_THREW,
  CODE_APPLY_THREW,
  GUARD_ANALYSIS,
  KIND_TEMPLATE,
  applySafely,
  candidateFromPath,
  fail,
  recordVerdict,
} from "./shared.js";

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

/**
 * (c) 全字符串 `+` 链 → 模板字符串。
 *
 * 只接受无 tag、每个操作数都是字符串字面量或无表达式模板的链；cooked 值
 * 逐字符保持。
 */

export function runTemplates(context) {
  const candidates = [];

  context.programPath.traverse({
    BinaryExpression(path) {
      if (path.node.operator !== "+") {
        return;
      }

      // 只处理最外层 `+` 链，避免同一链被拆成多个候选。
      if (hasPlusAncestor(path)) {
        return;
      }

      const leaves = [];
      collectPlusLeaves(path.node, leaves);

      if (!leaves.some(isStringLikeLeaf)) {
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
    let result;

    try {
      result = analyzeTemplateChain(leaves);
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

    const template = t.templateLiteral(
      [
        t.templateElement(
          { raw: escapeTemplateRaw(result.cooked), cooked: result.cooked },
          true
        ),
      ],
      []
    );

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
      check: "all-operands-string",
      code: null,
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
 *
 * @param {ReturnType<typeof import("./shared.js").createContext>} context
 * @returns {void}
 */
export function runTemplateLiteralPrePass(context) {
  if (dynamicScopeReason(context.programPath)) {
    return;
  }

  const chains = [];

  context.programPath.traverse({
    BinaryExpression(path) {
      if (path.node.operator !== "+") {
        return;
      }

      if (hasPlusAncestor(path)) {
        return;
      }

      const leaves = [];
      collectPlusLeaves(path.node, leaves);

      if (!leaves.some(isStringLikeLeaf)) {
        return;
      }

      const result = analyzeTemplateChain(leaves);

      if (!result.ok) {
        // 拒绝的链交给 Program.exit 的正式类别记录 reject。
        return;
      }

      // directive prologue 位置不能出现“临时字符串字面量”，否则中间 pass
      // 可能把它当成 directive 处理。
      if (isInDirectivePrologue(path)) {
        return;
      }

      chains.push({ path, cooked: result.cooked, recovered: true });
    },
  });

  const templates = [];

  context.programPath.traverse({
    TemplateLiteral(path) {
      if (path.node.expressions.length !== 0) {
        return;
      }

      if (path.parentPath?.isTaggedTemplateExpression()) {
        return;
      }

      if (hasAnyPlusAncestor(path)) {
        return;
      }

      if (isInDirectivePrologue(path)) {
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
    const replacement = t.stringLiteral(item.cooked);

    replacement[TEMPLATE_LITERAL_MARKER] = {
      value: item.cooked,
      recovered: item.recovered,
      start: Number.isInteger(original.start) ? original.start : null,
      end: Number.isInteger(original.end) ? original.end : null,
    };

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
 *
 * @param {ReturnType<typeof import("./shared.js").createContext>} context
 * @returns {void}
 */
export function restoreTemplateLiterals(context) {
  const marked = [];

  context.programPath.traverse({
    StringLiteral(path) {
      const meta = path.node[TEMPLATE_LITERAL_MARKER];

      if (meta && typeof meta.value === "string") {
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

    if (Number.isInteger(meta.start)) {
      template.start = meta.start;
    }

    if (Number.isInteger(meta.end)) {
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

function hasPlusAncestor(path) {
  let current = path.parentPath;

  while (current?.node && current.isParenthesizedExpression?.()) {
    current = current.parentPath;
  }

  return Boolean(
    current?.isBinaryExpression?.() && current.node.operator === "+"
  );
}

/**
 * 模板是否位于任意 `+` 链内部。
 *
 * 这样的模板会被链的候选处理（接受时整体替换，拒绝时交给正式 pass），
 * pre-pass 不再单独标记，避免常量折叠合并字符串时丢标记。
 */
function hasAnyPlusAncestor(path) {
  let current = path.parentPath;

  while (current?.node && !current.isStatement()) {
    if (current.isBinaryExpression() && current.node.operator === "+") {
      return true;
    }

    current = current.parentPath;
  }

  return false;
}

function collectPlusLeaves(node, leaves) {
  const unwrapped = unwrapParenthesized(node);

  if (t.isBinaryExpression(unwrapped) && unwrapped.operator === "+") {
    collectPlusLeaves(unwrapped.left, leaves);
    collectPlusLeaves(unwrapped.right, leaves);
    return;
  }

  leaves.push(unwrapped);
}

function unwrapParenthesized(node) {
  let current = node;

  while (t.isParenthesizedExpression(current)) {
    current = current.expression;
  }

  return current;
}

function isStringLikeLeaf(node) {
  return t.isStringLiteral(node) || t.isTemplateLiteral(node);
}

function analyzeTemplateChain(leaves) {
  let cooked = "";

  for (const leaf of leaves) {
    if (t.isTaggedTemplateExpression(leaf)) {
      return fail("string-operand", "tagged-template");
    }

    if (t.isStringLiteral(leaf)) {
      cooked += leaf.value;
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

      cooked += quasi.value.cooked ?? quasi.value.raw;
      continue;
    }

    return fail("string-operand", "non-string-operand");
  }

  return { ok: true, cooked };
}

/**
 * 把 cooked 字符串重新编码为模板 raw。
 *
 * 逐字符转义反斜杠、反引号、`$`、CR / LF、控制字符与 U+2028/2029，保证
 * 生成后的模板 cooked 值与输入字符串**逐字符一致**，不受模板换行归一化
 * 或 `String.raw` 影响。
 */
function escapeTemplateRaw(value) {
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
        if (code < 0x20) {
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
