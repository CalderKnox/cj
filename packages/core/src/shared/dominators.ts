/** Solve immediate dominators in reverse postorder on the caller's graph domain. */
export function solveImmediateDominators<Id extends string | number>(
  root: Id,
  order: readonly Id[],
  predecessors: (id: Id) => readonly Id[],
  maxIterations: number,
  maxWork = Infinity
) {
  const rpoIndex = new Map(order.map((id, index) => [id, index]));
  const idom = new Map<Id, Id | null>([[root, root]]);
  let iterations = 0;
  let work = 0;

  while (iterations < maxIterations) {
    iterations++;
    let changed = false;

    for (const id of order) {
      if (id === root) {
        continue;
      }

      let next: Id | null = null;
      for (const pred of predecessors(id)) {
        if (!idom.has(pred)) {
          continue;
        }

        if (next === null) {
          next = pred;
        } else {
          if (++work > maxWork) {
            return {
              idom,
              rpoIndex,
              iterations,
              converged: false,
              workExceeded: true,
            };
          }
          next = intersectDominators(pred, next, rpoIndex, idom);
        }
      }

      if (next !== null && idom.get(id) !== next) {
        idom.set(id, next);
        changed = true;
      }
    }

    if (!changed) {
      return {
        idom,
        rpoIndex,
        iterations,
        converged: true,
        workExceeded: false,
      };
    }
  }

  return { idom, rpoIndex, iterations, converged: false, workExceeded: false };
}

function intersectDominators<Id extends string | number>(
  left: Id,
  right: Id,
  rpoIndex: ReadonlyMap<Id, number>,
  idom: ReadonlyMap<Id, Id | null>
) {
  let first = left;
  let second = right;

  while (first !== second) {
    while ((rpoIndex.get(first) ?? -1) > (rpoIndex.get(second) ?? -1)) {
      const next = idom.get(first);

      if (next == null || next === first) {
        return second;
      }

      first = next;
    }

    while ((rpoIndex.get(second) ?? -1) > (rpoIndex.get(first) ?? -1)) {
      const next = idom.get(second);

      if (next == null || next === second) {
        return first;
      }

      second = next;
    }
  }

  return first;
}
