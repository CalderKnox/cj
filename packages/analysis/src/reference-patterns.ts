/**
 * 引用目标是否位于写入位置（赋值 / 更新 / 循环目标 / delete / 声明模式 / 解构模式）。
 */

import type { ReferencePathInput } from "./reference-path.js";

type PathInput = ReferencePathInput;

/** 判断路径是否位于写入位置。 */
export function isWriteTarget(path: PathInput) {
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

  if (
    (parent.isAssignmentPattern() && path.key === "left") ||
    (parent.isRestElement() && path.key === "argument")
  ) {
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
