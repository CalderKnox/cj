import type {
  GuestClass,
  GuestGlobal,
  GuestObject,
  GuestValue,
  HelperBag,
} from "./types.js";

type StorageData = Record<string, string>;

/** Seed values accepted for localStorage / sessionStorage. */
type StorageSeed = Readonly<Record<string, string | number | boolean>>;

interface StorageConfig {
  readonly storage: {
    readonly local?: StorageSeed;
    readonly session?: StorageSeed;
  };
}

/**
 * localStorage / sessionStorage：Web Storage 语义 + 命名属性代理。
 */
export function installStorage(
  g: GuestGlobal,
  config: StorageConfig,
  h: HelperBag
) {
  const Storage: GuestClass = h.defineClass("Storage");
  const dataStore = new WeakMap<object, StorageData>();

  function dataOf(store: GuestObject) {
    let data = dataStore.get(store);

    if (!data) {
      // SAFETY: Object.create(null) yields a prototype-less string dictionary.
      data = Object.create(null) as StorageData;
      dataStore.set(store, data);
    }

    return data;
  }

  h.accessors(Storage.prototype, {
    get length() {
      return Object.keys(dataOf(this)).length;
    },
  });

  h.methods(Storage.prototype, {
    key(this: GuestObject, index: GuestValue) {
      const keys = Object.keys(dataOf(this));
      const position = Number(index);

      return position >= 0 && position < keys.length
        ? (keys[position] ?? null)
        : null;
    },
    getItem(this: GuestObject, key: GuestValue) {
      const data = dataOf(this);
      const name = String(key);

      return Object.hasOwn(data, name) ? (data[name] ?? null) : null;
    },
    setItem(this: GuestObject, key: GuestValue, value: GuestValue) {
      dataOf(this)[String(key)] = String(value);
    },
    removeItem(this: GuestObject, key: GuestValue) {
      delete dataOf(this)[String(key)];
    },
    clear(this: GuestObject) {
      const data = dataOf(this);

      for (const key in data) {
        delete data[key];
      }
    },
  });

  function createStorage(initial: StorageSeed) {
    const target: object = Object.create(Storage.prototype);
    // SAFETY: Object.create(null) yields a prototype-less string dictionary.
    const data = Object.create(null) as StorageData;

    for (const key in initial) {
      if (Object.hasOwn(initial, key)) {
        data[key] = String(initial[key]);
      }
    }

    dataStore.set(target, data);

    const proxy = new Proxy(target, {
      get(inner, key) {
        if (
          typeof key !== "symbol" &&
          Object.prototype.hasOwnProperty.call(data, key)
        ) {
          return data[key];
        }
        return Reflect.get(inner, key);
      },
      set(inner, key, value) {
        if (
          typeof key === "symbol" ||
          key in Storage.prototype ||
          key === "length"
        ) {
          return Reflect.set(inner, key, value);
        }
        data[key] = String(value);
        return true;
      },
      has(inner, key) {
        if (
          typeof key !== "symbol" &&
          Object.prototype.hasOwnProperty.call(data, key)
        )
          return true;
        return Reflect.has(inner, key);
      },
      deleteProperty(inner, key) {
        if (
          typeof key !== "symbol" &&
          !(key in Storage.prototype) &&
          key !== "length"
        ) {
          delete data[key];
          return true;
        }
        return Reflect.deleteProperty(inner, key);
      },
      ownKeys() {
        return Object.keys(data);
      },
      getOwnPropertyDescriptor(inner, key) {
        if (
          typeof key !== "symbol" &&
          Object.prototype.hasOwnProperty.call(data, key)
        ) {
          return {
            value: data[key],
            writable: true,
            enumerable: true,
            configurable: true,
          };
        }
        return Reflect.getOwnPropertyDescriptor(inner, key);
      },
    });

    dataStore.set(proxy, data);

    return proxy;
  }

  const localStorage = createStorage(config.storage.local || {});
  const sessionStorage = createStorage(config.storage.session || {});

  h.windowAccessors({
    get localStorage() {
      return localStorage;
    },
    get sessionStorage() {
      return sessionStorage;
    },
  });

  h.define(g, "Storage", Storage, { enumerable: true });
}
