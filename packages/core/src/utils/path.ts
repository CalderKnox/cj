import type { NodePath } from "@babel/traverse";

/** NodePath 是否仍然附着在 AST 上（未被 remove / replace）。 */
// oxlint-disable-next-line landmines/no-explicit-return-types -- type predicates require an explicit signature
export function isAlive(path: NodePath | null | undefined): path is NodePath {
  let current = path;

  while (current) {
    if (!current.node || current.removed) {
      return false;
    }

    current = current.parentPath;
  }

  return Boolean(path);
}
