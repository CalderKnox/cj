/* oxlint-disable anti-slop/no-object-parameters, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion -- guest probe intrinsic controller runs inside isolated realm */
/** Snapshot and restore all own descriptors of standard built-in constructors and prototypes. */
export function probeStateIntrinsicBaseline(
  g: Record<string, unknown>,
  descriptorMatches: (
    current: PropertyDescriptor | undefined,
    baseline: PropertyDescriptor
  ) => boolean,
  probeStateIntrinsicGraph: typeof import("./intrinsics.js").probeStateIntrinsicGraph
) {
  const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  const defineProperty = Object.defineProperty;
  const deleteProperty = Reflect.deleteProperty;
  const getPrototypeOf = Object.getPrototypeOf;
  const setPrototypeOf = Object.setPrototypeOf;
  const reflectOwnKeys = Reflect.ownKeys;
  const intrinsicRestorations: {
    target: object;
    key: PropertyKey;
    descriptor: PropertyDescriptor;
  }[] = [];
  const intrinsicTargets: {
    target: object;
    baselineKeys: PropertyKey[];
  }[] = [];
  const intrinsicPrototypes: {
    target: object;
    prototype: object | null;
  }[] = [];

  function findIntrinsicTarget(target: object) {
    for (let index = 0; index < intrinsicTargets.length; index++) {
      const entry = intrinsicTargets[index];
      if (entry && entry.target === target) {
        return entry;
      }
    }
    return null;
  }

  function containsPropertyKey(keys: readonly PropertyKey[], key: PropertyKey) {
    for (let index = 0; index < keys.length; index++) {
      if (keys[index] === key) {
        return true;
      }
    }
    return false;
  }

  function rememberIntrinsic(target: object, key: PropertyKey) {
    const descriptor = getOwnPropertyDescriptor(target, key);

    if (descriptor) {
      intrinsicRestorations[intrinsicRestorations.length] = {
        target,
        key,
        descriptor,
      };
    }
  }

  function rememberIntrinsicOwn(target: unknown) {
    if (
      !target ||
      (typeof target !== "object" && typeof target !== "function")
    ) {
      return;
    }
    let keys: PropertyKey[];
    let baselinePrototype: object | null;
    try {
      keys = reflectOwnKeys(target);
      baselinePrototype = getPrototypeOf(target);
    } catch {
      return;
    }
    let entry = findIntrinsicTarget(target);
    if (!entry) {
      entry = { target, baselineKeys: [] };
      intrinsicTargets[intrinsicTargets.length] = entry;
      intrinsicPrototypes[intrinsicPrototypes.length] = {
        target,
        prototype: baselinePrototype,
      };
    }
    // Keep the key snapshot as a plain array so restoration never depends on
    // guest-mutable Set / Map / Array iteration or membership protocols.
    entry.baselineKeys = keys;
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index];
      if (key !== undefined) {
        rememberIntrinsic(target, key);
      }
    }
  }

  const intrinsicNames = [
    "Object",
    "Function",
    "Array",
    "String",
    "Number",
    "Boolean",
    "Symbol",
    "BigInt",
    "Date",
    "RegExp",
    "Error",
    "EvalError",
    "RangeError",
    "ReferenceError",
    "SyntaxError",
    "TypeError",
    "URIError",
    "AggregateError",
    "Promise",
    "Map",
    "Set",
    "WeakMap",
    "WeakSet",
    "WeakRef",
    "FinalizationRegistry",
    "ArrayBuffer",
    "SharedArrayBuffer",
    "DataView",
    "Int8Array",
    "Uint8Array",
    "Uint8ClampedArray",
    "Int16Array",
    "Uint16Array",
    "Int32Array",
    "Uint32Array",
    "Float32Array",
    "Float64Array",
    "BigInt64Array",
    "BigUint64Array",
    "Math",
    "JSON",
    "Reflect",
    "Atomics",
    "Intl",
  ];

  for (let index = 0; index < intrinsicNames.length; index++) {
    const target = g[intrinsicNames[index] as string];
    rememberIntrinsicOwn(target);
    if (
      target &&
      (typeof target === "object" || typeof target === "function") &&
      "prototype" in target
    ) {
      const prototype = (target as { prototype?: unknown }).prototype;
      if (prototype !== target) {
        rememberIntrinsicOwn(prototype);
      }
    }
  }

  try {
    probeStateIntrinsicGraph(
      g,
      rememberIntrinsicOwn,
      (target: unknown) => findIntrinsicTarget(target as object) !== null
    );
  } catch (error) {
    void error;
  }

  return {
    restoreIntrinsics() {
      let restored = true;
      for (
        let targetIndex = 0;
        targetIndex < intrinsicTargets.length;
        targetIndex++
      ) {
        const entry = intrinsicTargets[targetIndex];
        if (!entry) {
          continue;
        }
        const target = entry.target;
        const baselineKeys = entry.baselineKeys;
        let currentKeys: PropertyKey[];
        try {
          currentKeys = reflectOwnKeys(target);
        } catch (error) {
          void error;
          restored = false;
          continue;
        }
        for (let index = 0; index < currentKeys.length; index++) {
          const key = currentKeys[index];
          if (key === undefined || containsPropertyKey(baselineKeys, key)) {
            continue;
          }
          try {
            deleteProperty(target, key);
          } catch (error) {
            void error;
            restored = false;
          }
          if (getOwnPropertyDescriptor(target, key)) {
            restored = false;
          }
        }
      }
      for (let index = 0; index < intrinsicRestorations.length; index++) {
        const entry = intrinsicRestorations[index];
        if (!entry) {
          continue;
        }
        const current = getOwnPropertyDescriptor(entry.target, entry.key);
        if (descriptorMatches(current, entry.descriptor)) {
          continue;
        }
        try {
          defineProperty(entry.target, entry.key, entry.descriptor);
        } catch (error) {
          void error;
          restored = false;
        }
        if (
          !descriptorMatches(
            getOwnPropertyDescriptor(entry.target, entry.key),
            entry.descriptor
          )
        ) {
          restored = false;
        }
      }
      for (
        let prototypeIndex = 0;
        prototypeIndex < intrinsicPrototypes.length;
        prototypeIndex++
      ) {
        const entry = intrinsicPrototypes[prototypeIndex];
        if (!entry) {
          continue;
        }
        const target = entry.target;
        const baselinePrototype = entry.prototype;
        let currentPrototype: object | null;
        try {
          currentPrototype = getPrototypeOf(target);
        } catch (error) {
          void error;
          restored = false;
          continue;
        }
        if (currentPrototype === baselinePrototype) {
          continue;
        }
        try {
          setPrototypeOf(target, baselinePrototype);
        } catch (error) {
          void error;
          restored = false;
        }
        try {
          if (getPrototypeOf(target) !== baselinePrototype) {
            restored = false;
          }
        } catch (error) {
          void error;
          restored = false;
        }
      }
      return restored;
    },
  };
}

/**
 * Discover shim constructors, DOM prototypes, global namespaces and global
 * instances reachable from `globalThis` so probe state restoration also covers
 * prototypes and objects outside the ECMAScript intrinsic list.
 */
export function probeStateIntrinsicGraph(
  g: Record<string, unknown>,
  remember: (target: unknown) => void,
  hasTarget: (target: unknown) => boolean
) {
  const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  const getPrototypeOf = Object.getPrototypeOf;
  const reflectOwnKeys = Reflect.ownKeys;
  const reflectApply = Reflect.apply;
  const processed: unknown[] = [];
  const queue: unknown[] = [];
  const kinds: number[] = [];
  const MAX_OBJECTS = 4096;
  let head = 0;

  function isObjectLike(value: unknown): value is object {
    return (
      value !== null &&
      (typeof value === "object" || typeof value === "function")
    );
  }

  function wasProcessed(value: unknown) {
    for (let index = 0; index < processed.length; index++) {
      if (processed[index] === value) {
        return true;
      }
    }
    return false;
  }

  function enqueue(value: unknown, kind: number) {
    if (!isObjectLike(value) || value === g || wasProcessed(value)) {
      return;
    }
    if (processed.length + queue.length >= MAX_OBJECTS) {
      return;
    }
    queue[queue.length] = value;
    kinds[kinds.length] = kind;
  }

  function ownDescriptor(target: object, key: PropertyKey) {
    let descriptor;
    try {
      descriptor = getOwnPropertyDescriptor(target, key);
    } catch {
      descriptor = undefined;
    }
    return descriptor;
  }

  function enqueueOwnDataValues(target: object, prototypeOnly: boolean) {
    let keys: PropertyKey[];
    try {
      keys = reflectOwnKeys(target);
    } catch {
      return;
    }
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index];
      if (key === undefined) {
        continue;
      }
      if (
        target === g &&
        typeof key === "string" &&
        (key === "localStorage" || key === "sessionStorage")
      ) {
        continue;
      }
      const descriptor = ownDescriptor(target, key);
      if (!descriptor) {
        continue;
      }
      let value: unknown;
      if ("value" in descriptor) {
        value = descriptor.value;
      } else if (target === g && typeof descriptor.get === "function") {
        try {
          value = reflectApply(descriptor.get, target, []);
        } catch {
          continue;
        }
      } else {
        continue;
      }
      if (!isObjectLike(value)) {
        continue;
      }
      if (typeof value === "function") {
        if (target === g || hasOwnPrototype(value)) {
          enqueue(value, 1);
        }
        continue;
      }
      if (!prototypeOnly) {
        enqueue(value, 2);
      }
    }
  }

  function hasOwnPrototype(target: object) {
    const descriptor = ownDescriptor(target, "prototype");
    return Boolean(
      descriptor &&
      "value" in descriptor &&
      isObjectLike(descriptor.value) &&
      descriptor.value !== target
    );
  }

  function enqueuePrototypeChain(target: unknown) {
    let prototype: object | null = null;
    try {
      prototype = getPrototypeOf(target as object);
    } catch {
      return;
    }
    if (prototype) {
      enqueue(prototype, 3);
    }
  }

  enqueueOwnDataValues(g, false);
  enqueuePrototypeChain(g);
  if (!hasTarget(g)) {
    remember(g);
  }

  while (head < queue.length) {
    const value = queue[head];
    const kind = kinds[head];
    head++;
    if (!isObjectLike(value) || wasProcessed(value)) {
      continue;
    }
    processed[processed.length] = value;
    if (!hasTarget(value)) {
      remember(value);
    }
    if (kind === 1) {
      const prototype = ownDescriptor(value, "prototype");
      if (prototype && "value" in prototype) {
        enqueue(prototype.value, 3);
      }
      continue;
    }
    enqueuePrototypeChain(value);
    if (kind === 2) {
      enqueueOwnDataValues(value, true);
    }
  }
}
