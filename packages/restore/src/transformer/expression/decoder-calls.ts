import type { PluginObject } from "@babel/core";
import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import {
  collectGlobalMemberWrites,
  collectGlobalTaint,
  GLOBAL_MEMBER_WILDCARD,
  isUnshadowedGlobal,
} from "@cj/core/utils/globals.js";

import { canReplaceWithStringLiteral } from "../statement/directive.js";
import { hasUnsafeGlobalComputedWrite } from "./closed-expression-safety.js";
import { evaluateConstant } from "./evaluator.js";

const STRING_DECODERS = new Set([
  "atob",
  "unescape",
  "decodeURI",
  "decodeURIComponent",
]);

interface ResolvedArgument {
  readonly value: unknown;
}

type ResolveArgument = (path: NodePath) => ResolvedArgument | null;

/**
 * 折叠已知全局解码函数的常量调用：
 *
 *     atob("aGVsbG8=")              → "hello"
 *     decodeURIComponent("%41")     → "A"
 *     String.fromCharCode(65, 66)   → "AB"
 *
 * 只有在该全局没有被本地绑定遮蔽、且程序中没有静态赋值改写它时才折叠；
 * 存在直接 eval / with 时整体放弃。
 *
 * 同样的判定被混合折叠 pass 复用：传入 `resolveArgument` 时，非字面量
 * 实参可以来自数据流 / 抽象解释 / 符号执行证明。
 */
export function foldDecoderCalls() {
  let globalTaint: ReturnType<typeof collectGlobalTaint> | null = null;
  let memberWrites: Set<string> | null = null;

  const plugin: PluginObject = {
    name: "fold-decoder-calls",
    visitor: {
      Program: {
        enter(programPath: NodePath<t.Program>) {
          globalTaint = collectGlobalTaint(programPath);
          memberWrites = collectGlobalMemberWrites(programPath);

          if (hasUnsafeGlobalComputedWrite(programPath)) {
            memberWrites.add(GLOBAL_MEMBER_WILDCARD);
          }
        },
      },

      CallExpression: {
        exit(path: NodePath<t.CallExpression>) {
          if (!globalTaint) {
            return;
          }

          const replacement = decodeCall(
            path,
            globalTaint,
            undefined,
            memberWrites ?? undefined
          );

          if (!replacement || !canReplaceWithStringLiteral(path, replacement)) {
            return;
          }

          path.replaceWith(replacement);
        },
      },
    },
  };

  return plugin;
}

/**
 * 尝试把一次已知全局解码调用折叠成字符串字面量。
 *
 *   脚本顶层 `var` / 函数声明可能被 `window.atob = ...` 或
 *   `Object.assign(globalThis, { atob: ... })` 改写，必须与遮蔽 / taint 一并检查。
 */
export function decodeCall(
  path: NodePath<t.CallExpression>,
  taint: ReturnType<typeof collectGlobalTaint>,
  resolveArgument?: ResolveArgument,
  memberWrites?: ReadonlySet<string>
) {
  // 间接 eval / Function 可在运行时改写全局解码器或被调方法；
  // 直接 eval 与 with 还使标识符解析动态化。
  if (taint.hasDirectEval || taint.hasDynamicCode || taint.hasWith) {
    return null;
  }

  const { callee, arguments: args } = path.node;

  if (args.some((argument) => t.isSpreadElement(argument))) {
    return null;
  }

  if (t.isIdentifier(callee)) {
    if (
      !STRING_DECODERS.has(callee.name) ||
      !isUnshadowedGlobal(path, callee.name, taint)
    ) {
      return null;
    }

    if (hasGlobalMemberWrite(callee.name, memberWrites)) {
      return null;
    }

    const values = evaluateArguments(path, resolveArgument);

    if (!values) {
      return null;
    }

    try {
      const decoder: unknown = Reflect.get(globalThis, callee.name);

      if (typeof decoder !== "function") {
        return null;
      }

      const decoded: unknown = decoder.apply(globalThis, values);

      return typeof decoded === "string" ? t.stringLiteral(decoded) : null;
    } catch {
      return null;
    }
  }

  if (
    t.isMemberExpression(callee) &&
    !callee.computed &&
    t.isIdentifier(callee.object, { name: "String" }) &&
    t.isIdentifier(callee.property)
  ) {
    const method = callee.property.name;

    if (
      (method !== "fromCharCode" && method !== "fromCodePoint") ||
      !isUnshadowedGlobal(path, "String", taint)
    ) {
      return null;
    }

    if (taint.tainted.has(method)) {
      return null;
    }

    if (
      hasGlobalMemberWrite("String", memberWrites) ||
      hasGlobalMemberWrite(method, memberWrites)
    ) {
      return null;
    }

    const values = evaluateArguments(path, resolveArgument);

    if (!values) {
      return null;
    }

    try {
      const decoder: unknown = Reflect.get(String, method);

      if (typeof decoder !== "function") {
        return null;
      }

      const decoded: unknown = decoder.apply(String, values);

      return typeof decoded === "string" ? t.stringLiteral(decoded) : null;
    } catch {
      return null;
    }
  }

  return null;
}

function hasGlobalMemberWrite(
  name: string,
  memberWrites: ReadonlySet<string> | undefined
) {
  return Boolean(
    memberWrites?.has(name) || memberWrites?.has(GLOBAL_MEMBER_WILDCARD)
  );
}

function evaluateArguments(
  path: NodePath<t.CallExpression>,
  resolveArgument: ResolveArgument | undefined
) {
  const values: unknown[] = [];
  const argumentPaths = path.get("arguments");

  for (const argumentPath of argumentPaths) {
    if (!argumentPath?.node) {
      return null;
    }

    const result = evaluateConstant(argumentPath.node);

    if (result.ok) {
      values.push(result.value);
      continue;
    }

    if (typeof resolveArgument !== "function") {
      return null;
    }

    const resolved = resolveArgument(argumentPath);

    if (!resolved) {
      return null;
    }

    values.push(resolved.value);
  }

  return values;
}
