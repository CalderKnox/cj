import type * as t from "@babel/types";

/** Resource declarations run implicit disposal when their scope exits. */
export function isResourceDeclaration(
  declaration: t.VariableDeclaration | null | undefined
) {
  return declaration?.kind === "using" || declaration?.kind === "await using";
}
