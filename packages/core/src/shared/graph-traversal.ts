/** 按邻接顺序深度优先遍历，返回从根可达节点的逆后序。显式栈支持深图。 */
export function reversePostorderOf<Id extends string | number>(
  root: Id,
  successors: (id: Id) => readonly Id[]
) {
  return postorderFrom(root, successors, new Set<Id>()).reverse();
}

/** Collect a DFS tree in finish order, skipping vertices visited by earlier roots. */
export function postorderFrom<Id extends string | number>(
  root: Id,
  successors: (id: Id) => readonly Id[],
  visited: Set<Id>
) {
  const postorder: Id[] = [];
  if (visited.has(root)) {
    return postorder;
  }

  visited.add(root);
  const stack = [{ id: root, children: successors(root), next: 0 }];

  while (stack.length > 0) {
    const frame = stack.at(-1);

    if (!frame) {
      break;
    }

    if (frame.next === frame.children.length) {
      postorder.push(frame.id);
      stack.pop();
      continue;
    }

    const child = frame.children[frame.next++];
    if (child !== undefined && !visited.has(child)) {
      visited.add(child);
      stack.push({ id: child, children: successors(child), next: 0 });
    }
  }

  return postorder;
}

/** 广度优先收集可达节点，保留首次访问顺序。 */
export function reachableFrom<Id extends string | number>(
  root: Id,
  successors: (id: Id) => readonly Id[]
) {
  const seen = new Set([root]);

  for (const id of seen) {
    for (const next of successors(id)) {
      if (next !== undefined) {
        seen.add(next);
      }
    }
  }

  return seen;
}

/**
 * Enumerate DFS back edges in adjacency order.
 * @yields {{ target: string, path: string[] }} The target and full path from the traversal root through the back edge.
 */
export function* dependencyCycles(
  adjacency: ReadonlyMap<string, readonly string[]>
) {
  const finished = new Set<string>();
  const active = new Set<string>();
  const frame = (id: string) => ({
    id,
    children: (adjacency.get(id) ?? []).values(),
  });

  for (const root of adjacency.keys()) {
    if (finished.has(root)) {
      continue;
    }

    const stack = [frame(root)];
    active.add(root);
    let current = stack.at(-1);
    while (current) {
      const child = current.children.next();
      if (child.done) {
        active.delete(current.id);
        finished.add(current.id);
        stack.pop();
      } else if (child.value !== undefined) {
        if (active.has(child.value)) {
          yield { target: child.value, path: [...active, child.value] };
        } else if (!finished.has(child.value)) {
          active.add(child.value);
          stack.push(frame(child.value));
        }
      }
      current = stack.at(-1);
    }
  }
}
