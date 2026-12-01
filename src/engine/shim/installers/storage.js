/**
 * localStorage / sessionStorage：Web Storage 语义 + 命名属性代理。
 */
export function installStorage(g, config, h) {
  var Storage = h.defineClass("Storage");
  var dataStore = new WeakMap();

  function dataOf(store) {
    var data = dataStore.get(store);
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
      var keys = Object.keys(dataOf(this));
      var position = Number(index);
      return position >= 0 && position < keys.length ? keys[position] : null;
    },
    getItem(key) {
      var data = dataOf(this);
      var name = String(key);
      return Object.prototype.hasOwnProperty.call(data, name) ? data[name] : null;
    },
    setItem(key, value) {
      dataOf(this)[String(key)] = String(value);
    },
    removeItem(key) {
      delete dataOf(this)[String(key)];
    },
    clear() {
      var data = dataOf(this);
      for (var key in data) delete data[key];
    },
  });

  function createStorage(initial) {
    var target = Object.create(Storage.prototype);
    var data = Object.create(null);
    for (var key in initial) {
      if (Object.prototype.hasOwnProperty.call(initial, key)) data[key] = String(initial[key]);
    }
    dataStore.set(target, data);

    var proxy = new Proxy(target, {
      get: function (inner, key) {
        if (typeof key !== "symbol" && Object.prototype.hasOwnProperty.call(data, key)) {
          return data[key];
        }
        return Reflect.get(inner, key);
      },
      set: function (inner, key, value) {
        if (typeof key === "symbol" || key in Storage.prototype || key === "length") {
          return Reflect.set(inner, key, value);
        }
        data[key] = String(value);
        return true;
      },
      has: function (inner, key) {
        if (typeof key !== "symbol" && Object.prototype.hasOwnProperty.call(data, key)) return true;
        return Reflect.has(inner, key);
      },
      ownKeys: function () {
        return Object.keys(data);
      },
      getOwnPropertyDescriptor: function (inner, key) {
        if (typeof key !== "symbol" && Object.prototype.hasOwnProperty.call(data, key)) {
          return { value: data[key], writable: true, enumerable: true, configurable: true };
        }
        return Reflect.getOwnPropertyDescriptor(inner, key);
      },
    });

    dataStore.set(proxy, data);
    return proxy;
  }

  var localStorage = createStorage(config.storage.local || {});
  var sessionStorage = createStorage(config.storage.session || {});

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
