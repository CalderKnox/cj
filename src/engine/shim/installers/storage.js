/**
 * localStorage / sessionStorage：Web Storage 语义 + 命名属性代理。
 */
export function installStorage(g, config, h) {
  const Storage = h.defineClass("Storage");
  const dataStore = new WeakMap();

  function dataOf(store) {
    let data = dataStore.get(store);

    if (!data) {
      data = Object.create(null);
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
    key(index) {
      const keys = Object.keys(dataOf(this));
      const position = Number(index);

      return position >= 0 && position < keys.length ? keys[position] : null;
    },
    getItem(key) {
      const data = dataOf(this);
      const name = String(key);

      return Object.hasOwn(data, name) ? data[name] : null;
    },
    setItem(key, value) {
      dataOf(this)[String(key)] = String(value);
    },
    removeItem(key) {
      delete dataOf(this)[String(key)];
    },
    clear() {
      const data = dataOf(this);

      for (const key in data) {
        delete data[key];
      }
    },
  });

  function createStorage(initial) {
    const target = Object.create(Storage.prototype);
    const data = Object.create(null);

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
