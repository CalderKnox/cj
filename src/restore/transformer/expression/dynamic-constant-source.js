import traverseModule from "@babel/traverse";
import * as t from "@babel/types";

import { generate } from "../../../utils/babel.js";
import { toLiteralNode } from "./literal-node.js";

const traverse = traverseModule.default ?? traverseModule;

const TEMP_PREFIX = "__cj_dynamic_constant_";

/**
 * 把“表达式 + 证明为常量的自由标识符”拼成独立、可在封闭沙箱中执行的源码。
 *
 *     自由标识符绑定 `s = "olleh"`：
 *     "use strict";
 *     const __cj_dynamic_constant_0 = "olleh";
 *     (__cj_dynamic_constant_0.split("").reverse().join(""));
 *
 * 用全新临时名替换引用，而不是按原名补 `var` 声明，原因有三：
 * - 原名可能是严格模式保留字（`let` / `yield` / `implements` ...），
 *   直接声明会让整个沙箱源码语法错误；
 * - 原名可能遮蔽沙箱引导阶段安装的全局（`atob` / `Object` ...），
 *   声明会改写干净 realm，而不是复现候选点原有的词法解析；
 * - 临时名与表达式里已有的任何标识符（含用户代码里的
 *   `__cj_dynamic_constant_*`）都不会冲突。
 *
 * 表达式禁止创建嵌套作用域（函数 / 类），因此一个名字在整个候选内只有
 * 一个绑定，按名字替换是健全的。任一常量无法写成字面量时返回 null，
 * 调用方保持原样。
 *
 * @param {object} node 候选表达式（只读，不会被修改）
 * @param {Map<string, unknown> | null | undefined} bindings 名字 → 原始常量
 * @returns {string | null}
 */
export function buildDynamicConstantSource(node, bindings) {
  if (!bindings || bindings.size === 0) {
    return null;
  }

  const usedNames = collectIdentifierNames(node);
  const declarations = [];
  const replacements = new Map();
  let index = 0;

  for (const [name, value] of bindings) {
    const literal = toLiteralNode(value);

    if (!literal) {
      return null;
    }

    let temporary;

    do {
      temporary = `${TEMP_PREFIX}${index}`;
      index += 1;
    } while (usedNames.has(temporary));

    usedNames.add(temporary);
    replacements.set(name, temporary);
    declarations.push(
      t.variableDeclaration("const", [
        t.variableDeclarator(t.identifier(temporary), literal),
      ])
    );
  }

  const expression = t.cloneNode(node, true);
  const program = t.program([
    ...declarations,
    t.expressionStatement(expression),
  ]);

  traverse(t.file(program), {
    ReferencedIdentifier(path) {
      const temporary = replacements.get(path.node.name);

      if (temporary) {
        // 直接改名字，不触发 replaceWith 的作用域重算；候选是只读克隆。
        path.node.name = temporary;
      }
    },
  });

  return `"use strict";\n${generate(program)}`;
}

/** 收集表达式里出现过的全部标识符名字（含属性键 / 标签，宁多勿少）。 */
function collectIdentifierNames(node) {
  const names = new Set();

  visit(node);

  return names;

  function visit(current) {
    if (!current || typeof current.type !== "string") {
      return;
    }

    if (current.type === "Identifier") {
      names.add(current.name);
    }

    for (const key of t.VISITOR_KEYS[current.type] ?? []) {
      const child = current[key];

      if (Array.isArray(child)) {
        for (const entry of child) {
          visit(entry);
        }
      } else {
        visit(child);
      }
    }
  }
}
