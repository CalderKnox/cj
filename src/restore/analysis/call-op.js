import * as t from "@babel/types";

import { EFFECT_CATEGORIES } from "./eff.js";

/**
 * 调用内在效果：只回答“调用本身产生什么效果”，不含 callee / 参数的遍历效果。
 *
 * `read` 由调用方遍历 callee 得到；tagged template / import 不走本函数。
 */
export const ENV_CALLEES = Object.freeze(
  new Set([
    "setTimeout",
    "setInterval",
    "setImmediate",
    "clearTimeout",
    "clearInterval",
    "queueMicrotask",
    "fetch",
    "XMLHttpRequest",
    "WebSocket",
    "Worker",
    "requestAnimationFrame",
    "alert",
    "confirm",
    "prompt",
    "print",
    "require",
  ])
);

export const ENV_MEMBERS = Object.freeze(
  new Map([
    ["console", null],
    ["performance", null],
    ["crypto", null],
    ["process", null],
    ["Math", new Set(["random"])],
    ["Date", new Set(["now"])],
  ])
);

/**
 * @param {object} node CallExpression | NewExpression | OptionalCallExpression
 * @returns {string[]}
 */
export function intrinsicCallEffects(node) {
  const found = new Set(["call"]);
  const callee = node?.callee;

  if (isMetaCallee(callee)) {
    found.add("meta");
  }

  if (isEnvCallee(callee)) {
    found.add("env");
  }

  return EFFECT_CATEGORIES.filter((category) => found.has(category));
}

function isMetaCallee(callee) {
  if (t.isIdentifier(callee, { name: "eval" })) {
    return true;
  }

  if (t.isIdentifier(callee, { name: "Function" })) {
    return true;
  }

  return (
    t.isMemberExpression(callee) &&
    t.isIdentifier(callee.object, { name: "Function" }) &&
    !callee.computed &&
    t.isIdentifier(callee.property) &&
    (callee.property.name === "prototype" ||
      callee.property.name === "constructor")
  );
}

function isEnvCallee(callee) {
  if (t.isIdentifier(callee)) {
    return ENV_CALLEES.has(callee.name);
  }

  if (!t.isMemberExpression(callee) && !t.isOptionalMemberExpression(callee)) {
    return false;
  }

  if (callee.computed || !t.isIdentifier(callee.object)) {
    return false;
  }

  const members = ENV_MEMBERS.get(callee.object.name);

  if (members === undefined) {
    return false;
  }

  if (!t.isIdentifier(callee.property)) {
    return false;
  }

  return members === null || members.has(callee.property.name);
}
