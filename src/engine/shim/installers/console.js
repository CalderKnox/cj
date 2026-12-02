/**
 * console：所有输出进入 guest 内部缓冲区，由宿主统一 drain。
 *
 * 库代码不直接触碰宿主 stdout；这样既避免宿主对象泄漏，也让日志成为
 * 可哈希的执行证据。
 */
export function installConsole(g, config, h) {
  void config;

  function toArray(args) {
    const list = [];

    for (let i = 0; i < args.length; i++) {
      list.push(args[i]);
    }

    return list;
  }

  const timers = Object.create(null);

  const consoleObject = {
    log() {
      h.log("log", toArray(arguments));
    },
    info() {
      h.log("info", toArray(arguments));
    },
    warn() {
      h.log("warn", toArray(arguments));
    },
    error() {
      h.log("error", toArray(arguments));
    },
    debug() {
      h.log("debug", toArray(arguments));
    },
    trace() {
      h.log("trace", toArray(arguments));
    },
    dir() {
      h.log("dir", toArray(arguments));
    },
    table() {
      h.log("table", toArray(arguments));
    },
    group() {
      h.log("group", toArray(arguments));
    },
    groupCollapsed() {
      h.log("group", toArray(arguments));
    },
    groupEnd() {},
    assert(condition) {
      if (!condition) {
        const rest = toArray(arguments);
        rest[0] = "Assertion failed:";
        h.log("error", rest);
      }
    },
    count(label) {
      const key = label === undefined ? "default" : String(label);
      counters[key] = (counters[key] || 0) + 1;
      h.log("info", [`${key}: ${counters[key]}`]);
    },
    countReset(label) {
      const key = label === undefined ? "default" : String(label);
      delete counters[key];
    },
    time(label) {
      const key = label === undefined ? "default" : String(label);
      timers[key] = h.now();
    },
    timeEnd(label) {
      const key = label === undefined ? "default" : String(label);
      if (timers[key] !== undefined) {
        h.log("info", [`${key}: ${h.now() - timers[key]} ms`]);
        delete timers[key];
      }
    },
    timeLog(label) {
      const key = label === undefined ? "default" : String(label);
      if (timers[key] !== undefined) {
        h.log("info", [`${key}: ${h.now() - timers[key]} ms`]);
      }
    },
    clear() {},
  };

  var counters = Object.create(null);

  for (const key in consoleObject) {
    if (typeof consoleObject[key] === "function") {
      h.mark(consoleObject[key], key);
    }
  }

  h.define(g, "console", consoleObject, {
    writable: true,
    enumerable: true,
    configurable: true,
  });
}
