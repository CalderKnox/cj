/* oxlint-disable anti-slop/no-object-parameters, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion -- guest probe intrinsic controller runs inside isolated realm */
/** Snapshot and restore all own descriptors of standard built-in constructors and prototypes. */
export function probeStateIntrinsicBaseline(
  g: Record<string, unknown>,
  descriptorMatches: (
    current: PropertyDescriptor | undefined,
    baseline: PropertyDescriptor
  ) => boolean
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
