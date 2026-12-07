export const eventsInstaller = Object.freeze({
  main: installEvents,
  helpers: [
    eventsDefineTarget,
    eventsDefineClasses,
    eventsDefineObserver,
    eventsCreateHistory,
  ],
});

/**
 * 事件模型安装器（注入 guest 执行）。
 */
function installEvents(g, config, h) {
  const listenerStore = new WeakMap();
  const EventTarget = eventsDefineTarget(g, h, listenerStore);

  if (h.windowProto) {
    try {
      Object.setPrototypeOf(h.windowProto, EventTarget.prototype);
    } catch (error) {
      void error;
    }
  }

  eventsDefineClasses(g, config, h);

  const history = eventsCreateHistory(h);
  h.windowAccessors({
    get history() {
      return history;
    },
  });

  eventsDefineObserver(g, h, "MutationObserver");
  eventsDefineObserver(g, h, "ResizeObserver");
  eventsDefineObserver(g, h, "IntersectionObserver");
  eventsDefineObserver(g, h, "PerformanceObserver");
}

function eventsDefineTarget(g, h, listenerStore) {
  function listenersFor(target) {
    let listeners = listenerStore.get(target);

    if (!listeners) {
      listeners = Object.create(null);
      listenerStore.set(target, listeners);
    }

    return listeners;
  }

  function EventTarget() {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'EventTarget': Please use the 'new' operator."
      );
    }

    listenerStore.set(this, Object.create(null));
  }

  h.methods(EventTarget.prototype, {
    addEventListener(type, listener) {
      const options = arguments[2];

      if (
        typeof listener !== "function" &&
        (typeof listener !== "object" || listener === null)
      ) {
        return;
      }

      const key = String(type);
      const listeners = listenersFor(this);
      let bucket = listeners[key];

      if (!bucket) {
        bucket = listeners[key] = [];
      }

      for (let i = 0; i < bucket.length; i++) {
        if (bucket[i].listener === listener) {
          return;
        }
      }

      bucket.push({ listener, once: Boolean(options && options.once) });
    },
    removeEventListener(type, listener) {
      const listeners = listenersFor(this);
      const bucket = listeners[type];

      if (!bucket) {
        return;
      }

      for (let i = 0; i < bucket.length; i++) {
        if (bucket[i].listener === listener) {
          bucket.splice(i, 1);

          return;
        }
      }
    },
    dispatchEvent(event) {
      if (!event || typeof event.type !== "string") {
        throw new TypeError(
          "Failed to execute 'dispatchEvent': parameter 1 is not of type 'Event'."
        );
      }

      if (event.target === undefined || event.target === null) {
        event.target = this;
      }

      event.currentTarget = this;
      const bucket = listenersFor(this)[event.type];

      if (bucket) {
        const snapshot = [...bucket];

        for (let i = 0; i < snapshot.length; i++) {
          const entry = snapshot[i];

          if (entry.once) {
            const index = bucket.indexOf(entry);

            if (index !== -1) {
              bucket.splice(index, 1);
            }
          }

          try {
            if (typeof entry.listener === "function") {
              entry.listener.call(this, event);
            } else if (typeof entry.listener.handleEvent === "function") {
              entry.listener.handleEvent(event);
            }
          } catch (error) {
            h.log("error", ["event listener threw", error]);
          }

          if (event.cancelBubble) {
            break;
          }
        }
      }

      return !event.defaultPrevented;
    },
  });
  h.tag(EventTarget.prototype, "EventTarget");
  h.mark(EventTarget, "EventTarget");
  h.define(g, "EventTarget", EventTarget, { enumerable: true });

  return EventTarget;
}

function eventsDefineClasses(g, config, h) {
  function initializeEvent(event, type, init) {
    init = init || {};
    h.define(event, "type", String(type), {
      writable: false,
      enumerable: false,
      configurable: false,
    });
    h.define(event, "bubbles", Boolean(init.bubbles), {
      writable: false,
      enumerable: false,
      configurable: false,
    });
    h.define(event, "cancelable", Boolean(init.cancelable), {
      writable: false,
      enumerable: false,
      configurable: false,
    });
    h.define(event, "composed", Boolean(init.composed), {
      writable: false,
      enumerable: false,
      configurable: false,
    });
    h.define(event, "target", null, {
      writable: true,
      enumerable: false,
      configurable: true,
    });
    h.define(event, "currentTarget", null, {
      writable: true,
      enumerable: false,
      configurable: true,
    });
    h.define(event, "eventPhase", 0, {
      writable: true,
      enumerable: false,
      configurable: true,
    });
    h.define(event, "defaultPrevented", false, {
      writable: true,
      enumerable: false,
      configurable: true,
    });
    h.define(event, "cancelBubble", false, {
      writable: true,
      enumerable: false,
      configurable: true,
    });
    h.define(event, "isTrusted", false, {
      writable: false,
      enumerable: false,
      configurable: false,
    });
    h.define(event, "timeStamp", h.now() - config.clock.performanceOriginMs, {
      writable: false,
      enumerable: false,
      configurable: false,
    });
  }

  function Event(type, init) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'Event': Please use the 'new' operator."
      );
    }

    initializeEvent(this, type, init);
  }

  h.methods(Event.prototype, {
    preventDefault() {
      if (this.cancelable) {
        this.defaultPrevented = true;
      }
    },
    stopPropagation() {
      this.cancelBubble = true;
    },
    stopImmediatePropagation() {
      this.cancelBubble = true;
    },
    composedPath() {
      return this.target ? [this.target] : [];
    },
    initEvent(type, bubbles, cancelable) {
      initializeEvent(this, type, { bubbles, cancelable });
    },
  });
  h.tag(Event.prototype, "Event");
  h.mark(Event, "Event");
  h.define(g, "Event", Event, { enumerable: true });

  function CustomEvent(type, init) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'CustomEvent': Please use the 'new' operator."
      );
    }

    initializeEvent(this, type, init);
    h.define(this, "detail", init && "detail" in init ? init.detail : null, {
      writable: false,
      enumerable: false,
      configurable: false,
    });
  }

  CustomEvent.prototype = Object.create(Event.prototype);
  h.define(CustomEvent.prototype, "constructor", CustomEvent, {
    writable: true,
    enumerable: false,
    configurable: true,
  });
  h.tag(CustomEvent.prototype, "CustomEvent");
  h.mark(CustomEvent, "CustomEvent");
  h.define(g, "CustomEvent", CustomEvent, { enumerable: true });

  function MessageEvent(type, init) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'MessageEvent': Please use the 'new' operator."
      );
    }

    init = init || {};
    initializeEvent(this, type, init);
    h.define(this, "data", "data" in init ? init.data : null, {
      writable: false,
      enumerable: false,
    });
    h.define(this, "origin", String(init.origin || ""), {
      writable: false,
      enumerable: false,
    });
    h.define(this, "lastEventId", String(init.lastEventId || ""), {
      writable: false,
      enumerable: false,
    });
    h.define(this, "source", init.source || null, {
      writable: false,
      enumerable: false,
    });
    h.define(this, "ports", init.ports || [], {
      writable: false,
      enumerable: false,
    });
  }

  MessageEvent.prototype = Object.create(Event.prototype);
  h.define(MessageEvent.prototype, "constructor", MessageEvent, {
    writable: true,
    enumerable: false,
    configurable: true,
  });
  h.tag(MessageEvent.prototype, "MessageEvent");
  h.mark(MessageEvent, "MessageEvent");
  h.define(g, "MessageEvent", MessageEvent, { enumerable: true });

  function ErrorEvent(type, init) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'ErrorEvent': Please use the 'new' operator."
      );
    }

    init = init || {};
    initializeEvent(this, type, init);
    h.define(this, "message", String(init.message || ""), {
      writable: false,
      enumerable: false,
    });
    h.define(this, "filename", String(init.filename || ""), {
      writable: false,
      enumerable: false,
    });
    h.define(this, "lineno", Number(init.lineno || 0), {
      writable: false,
      enumerable: false,
    });
    h.define(this, "colno", Number(init.colno || 0), {
      writable: false,
      enumerable: false,
    });
    h.define(this, "error", init.error || null, {
      writable: false,
      enumerable: false,
    });
  }

  ErrorEvent.prototype = Object.create(Event.prototype);
  h.define(ErrorEvent.prototype, "constructor", ErrorEvent, {
    writable: true,
    enumerable: false,
    configurable: true,
  });
  h.tag(ErrorEvent.prototype, "ErrorEvent");
  h.mark(ErrorEvent, "ErrorEvent");
  h.define(g, "ErrorEvent", ErrorEvent, { enumerable: true });
}

function eventsCreateHistory(h) {
  var history = {
    length: 1,
    scrollRestoration: "auto",
    state: null,
    pushState(state) {
      history.state = state;
    },
    replaceState(state) {
      history.state = state;
    },
    back() {},
    forward() {},
    go() {},
  };

  for (const key in history) {
    if (typeof history[key] === "function") {
      h.mark(history[key], key);
    }
  }

  h.tag(history, "History");

  return history;
}

function eventsDefineObserver(g, h, name) {
  const store = new WeakMap();

  const Observer = function Observer(callback) {
    if (!new.target) {
      throw new TypeError(
        `Failed to construct '${name}': Please use the 'new' operator.`
      );
    }

    store.set(this, { callback, records: [] });
  };

  h.methods(Observer.prototype, {
    observe() {},
    unobserve() {},
    disconnect() {
      const state = store.get(this);

      if (state) {
        state.records = [];
      }
    },
    takeRecords() {
      const state = store.get(this);

      if (!state) {
        return [];
      }

      const records = [...state.records];
      state.records = [];

      return records;
    },
  });
  h.tag(Observer.prototype, name);
  h.mark(Observer, name);
  h.define(g, name, Observer, { enumerable: true });

  return Observer;
}
