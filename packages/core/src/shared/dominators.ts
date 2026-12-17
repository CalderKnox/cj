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
  const iterationBudget = normalizeBudget(maxIterations);
  const workBudget = normalizeBudget(maxWork);
  let iterations = 0;
  let work = 0;
  const spendWork = () => {
    if (workBudget === Infinity) {
      return true;
    }

    work += 1;

    return work <= workBudget;
  };
  const failClosed = () => ({
    idom,
    rpoIndex,
    iterations,
    converged: false,
    workExceeded: true,
  });

  while (iterations < iterationBudget) {
    iterations++;
    let changed = false;

    for (const id of order) {
      if (id === root) {
        continue;
      }

      let next: Id | null = null;
      for (const pred of predecessors(id)) {
        if (!spendWork()) {
          return failClosed();
        }

        if (!idom.has(pred)) {
          continue;
        }

        if (next === null) {
          next = pred;
        } else {
          const intersection: Id | null = intersectDominators(
            pred,
            next,
            root,
            rpoIndex,
            idom,
            spendWork
          );

          if (intersection === null) {
            return failClosed();
          }

          next = intersection;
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

/**
 * Keep finite budgets as non-negative integers; invalid / non-finite budgets
 * must fail closed rather than silently allowing unbounded work.
 */
function normalizeBudget(value: number) {
  if (value === Infinity) {
    return Infinity;
  }

  if (!Number.isFinite(value)) {
    return 0;
  }

  const budget = Math.max(0, Math.floor(value));

  return Number.isSafeInteger(budget) ? budget : 0;
}

function rpoRank<Id extends string | number>(
  id: Id,
  root: Id,
  rpoIndex: ReadonlyMap<Id, number>
) {
  return id === root ? -1 : (rpoIndex.get(id) ?? -1);
}

function intersectDominators<Id extends string | number>(
  left: Id,
  right: Id,
  root: Id,
  rpoIndex: ReadonlyMap<Id, number>,
  idom: ReadonlyMap<Id, Id | null>,
  spendWork: () => boolean
) {
  let first = left;
  let second = right;
  const visited = new Set<Id>();

  while (first !== second) {
    if (!spendWork()) {
      return null;
    }

    if (visited.has(first) && visited.has(second)) {
      return first;
    }

    visited.add(first);
    visited.add(second);

    while (rpoRank(first, root, rpoIndex) > rpoRank(second, root, rpoIndex)) {
      if (!spendWork()) {
        return null;
      }

      const next = idom.get(first);

      if (next == null || next === first) {
        return second;
      }

      first = next;
    }

    while (rpoRank(second, root, rpoIndex) > rpoRank(first, root, rpoIndex)) {
      if (!spendWork()) {
        return null;
      }

      const next = idom.get(second);

      if (next == null || next === second) {
        return first;
      }

      second = next;
    }
  }

  return first;
}
