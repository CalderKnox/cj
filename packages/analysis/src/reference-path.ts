import type { Binding, NodePath } from "@babel/traverse";
import type * as t from "@babel/types";

import type { ReferencePath } from "./reference-types.js";

/** Babel path input accepted by the reference traversal adapter. */
export type ReferencePathInput = NodePath<t.Node | null>;

type ChildPath = (
  path: ReferencePathInput,
  key: string
) => ReferencePathInput | null;
type ChildPaths = (
  path: ReferencePathInput,
  key: string
) => ReferencePathInput[];
type BindingOf = (
  path: ReferencePathInput | null | undefined,
  name: string
) => Binding | null;
type PresentPath = (
  path: ReferencePathInput | null | undefined
) => ReferencePath | null;

/** Preserve a present node path through Babel's nullable path union. */
export const presentPath: PresentPath = (path) => {
  // SAFETY: a present node makes the nullable Babel path satisfy ReferencePath.
  return path?.node ? (path as ReferencePath) : null;
};

/** Return the first child path for a key, or null when Babel has no child. */
export const childPath: ChildPath = (path, key) => {
  const target = presentPath(path);

  if (!target) {
    return null;
  }

  const value = target.get(key);

  if (Array.isArray(value)) {
    for (const entry of value) {
      const resolved = presentPath(entry);

      if (resolved) {
        return resolved;
      }
    }

    return null;
  }

  return presentPath(value);
};

/** Normalize a Babel child lookup into an iterable list of present paths. */
export const childPaths: ChildPaths = (path, key) => {
  const target = presentPath(path);

  if (!target) {
    return [];
  }

  const value = target.get(key);
  const items = Array.isArray(value) ? value : [value];
  const present: ReferencePathInput[] = [];

  for (const item of items) {
    if (item == null || typeof item !== "object") {
      continue;
    }

    const resolved = presentPath(item);

    if (resolved) {
      present.push(resolved);
    }
  }

  return present;
};

/** Resolve a binding without relying on a truthy scope object at runtime. */
export const bindingOf: BindingOf = (path, name) => {
  return path?.scope?.getBinding(name) ?? null;
};
