/** NodePath 是否仍然附着在 AST 上（未被 remove / replace）。 */
export function isAlive(path) {
  return Boolean(path && path.node && !path.removed);
}
