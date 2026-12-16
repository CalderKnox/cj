/* oxlint-disable anti-slop/no-object-parameters, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-chained-type-assertions -- guest Web API shims intentionally accept arbitrary realm values */
import type { JsonObject } from "../../hash.js";
import type {
  GuestCallback,
  GuestClass,
  GuestGlobal,
  GuestInstallerSpec,
  HelperBag,
} from "./types.js";

export const eventsInstaller: GuestInstallerSpec = Object.freeze({
  main: installEvents,
  helpers: [
    eventsDefineTarget,
    eventsDefineClasses,
    eventsDefineObserver,
    eventsCreateHistory,
  ],
});

interface GuestEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  composed: boolean;
  target: unknown;
  currentTarget: unknown;
  eventPhase: number;
  defaultPrevented: boolean;
  cancelBubble: boolean;
  detail?: unknown;
  data?: unknown;
  origin?: string;
  lastEventId?: string;
  source?: unknown;
  ports?: unknown;
  message?: string;
  filename?: string;
  lineno?: number;
  colno?: number;
  error?: unknown;
}

interface GuestEventInit {
  readonly bubbles?: unknown;
  readonly cancelable?: unknown;
  readonly composed?: unknown;
  readonly detail?: unknown;
  readonly data?: unknown;
  readonly origin?: unknown;
  readonly lastEventId?: unknown;
  readonly source?: unknown;
  readonly ports?: unknown;
  readonly message?: unknown;
  readonly filename?: unknown;
  readonly lineno?: unknown;
  readonly colno?: unknown;
  readonly error?: unknown;
}

interface EventListenerObject {
  readonly handleEvent: (event: GuestEvent) => unknown;
}

interface ListenerEntry {
  readonly listener: GuestCallback | EventListenerObject;
  readonly once: boolean;
  readonly capture: boolean;
}

type ListenerBucket = Record<string, ListenerEntry[]>;

interface ObserverState {
  readonly callback: unknown;
  records: unknown[];
}

interface EventsConfig extends JsonObject {
  readonly clock?: {
    readonly performanceOriginMs?: number;
  };
}

interface GuestHistory {
  length: number;
  scrollRestoration: string;
  state: unknown;
  readonly pushState: (state: unknown) => void;
  readonly replaceState: (state: unknown) => void;
  readonly back: () => void;
  readonly forward: () => void;
  readonly go: () => void;
}

/**
 * 事件模型安装器（注入 guest 执行）。
 */
function installEvents(g: GuestGlobal, config: EventsConfig, h: HelperBag) {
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

function eventsDefineTarget(
  g: GuestGlobal,
  h: HelperBag,
  listenerStore: WeakMap<object, ListenerBucket>
) {
  function listenersFor(target: object) {
    const existing = listenerStore.get(target);

    if (existing) {
      return existing;
    }

    const created: ListenerBucket = Object.create(null);
    listenerStore.set(target, created);

    return created;
  }

  function EventTarget(this: object) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'EventTarget': Please use the 'new' operator."
      );
    }

    listenerStore.set(this, Object.create(null));
  }

  h.methods(EventTarget.prototype, {
    addEventListener(this: object, type: unknown, listener: unknown) {
      // SAFETY: WebIDL options are the optional third argument; it is read from
      // arguments so the function's required arity remains exactly two.
      const options = arguments[2] as
        | { readonly once?: unknown; readonly capture?: unknown }
        | boolean
        | undefined;

      if (
        typeof listener !== "function" &&
        (typeof listener !== "object" || listener === null)
      ) {
        return;
      }

      const capture =
        typeof options === "boolean"
          ? options
          : Boolean(options && options.capture);
      const once =
        typeof options === "boolean" ? false : Boolean(options && options.once);
      const key = String(type);
      const listeners = listenersFor(this);
      let bucket = listeners[key];

      if (!bucket) {
        bucket = listeners[key] = [];
      }

      for (const entry of bucket) {
        if (entry.listener === listener && entry.capture === capture) {
          return;
        }
      }

      // SAFETY: the JavaScript validation above narrows listener to a callable or object.
      bucket.push({
        listener: listener as GuestCallback | EventListenerObject,
        once,
        capture,
      });
    },
    removeEventListener(this: object, type: unknown, listener: unknown) {
      // SAFETY: WebIDL options are the optional third argument; it is read from
      // arguments so the function's required arity remains exactly two.
      const options = arguments[2] as
        | { readonly capture?: unknown }
        | boolean
        | undefined;
      const capture =
        typeof options === "boolean"
          ? options
          : Boolean(options && options.capture);
      const listeners = listenersFor(this);
      const bucket = listeners[String(type)];

      if (!bucket) {
        return;
      }

      for (let i = 0; i < bucket.length; i++) {
        const entry = bucket[i];

        if (entry && entry.listener === listener && entry.capture === capture) {
          bucket.splice(i, 1);
          return;
        }
      }
    },
    dispatchEvent(this: object, event: GuestEvent) {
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

        for (const entry of snapshot) {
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

      event.currentTarget = null;

      return !event.defaultPrevented;
    },
  });
  h.tag(EventTarget.prototype, "EventTarget");
  h.mark(EventTarget, "EventTarget");
  h.define(g, "EventTarget", EventTarget, { enumerable: true });

  // SAFETY: EventTarget is a constructor function with the GuestClass surface.
  return EventTarget as GuestClass;
}

function eventsDefineClasses(
  g: GuestGlobal,
  config: EventsConfig,
  h: HelperBag
) {
  function initializeEvent(
    event: GuestEvent,
    type: unknown,
    initializer?: GuestEventInit
  ) {
    const init = initializer ?? {};
    h.define(event, "type", String(type), {
      writable: false,
      enumerable: false,
      configurable: true,
    });
    h.define(event, "bubbles", Boolean(init.bubbles), {
      writable: false,
      enumerable: false,
      configurable: true,
    });
    h.define(event, "cancelable", Boolean(init.cancelable), {
      writable: false,
      enumerable: false,
      configurable: true,
    });
    h.define(event, "composed", Boolean(init.composed), {
      writable: false,
      enumerable: false,
      configurable: true,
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
    h.define(
      event,
      "timeStamp",
      h.now() - (config.clock?.performanceOriginMs ?? 0),
      {
        writable: false,
        enumerable: false,
        configurable: false,
      }
    );
  }

  function Event(this: GuestEvent, type: unknown, init?: GuestEventInit) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'Event': Please use the 'new' operator."
      );
    }

    initializeEvent(this, type, init);
  }

  h.methods(Event.prototype, {
    preventDefault(this: GuestEvent) {
      if (this.cancelable) {
        this.defaultPrevented = true;
      }
    },
    stopPropagation(this: GuestEvent) {
      this.cancelBubble = true;
    },
    stopImmediatePropagation(this: GuestEvent) {
      this.cancelBubble = true;
    },
    composedPath(this: GuestEvent) {
      return this.target ? [this.target] : [];
    },
    initEvent(
      this: GuestEvent,
      type: unknown,
      bubbles: unknown,
      cancelable: unknown
    ) {
      h.define(this, "type", String(type), {
        writable: false,
        enumerable: false,
        configurable: true,
      });
      h.define(this, "bubbles", Boolean(bubbles), {
        writable: false,
        enumerable: false,
        configurable: true,
      });
      h.define(this, "cancelable", Boolean(cancelable), {
        writable: false,
        enumerable: false,
        configurable: true,
      });
      this.target = null;
      this.currentTarget = null;
      this.eventPhase = 0;
      this.defaultPrevented = false;
      this.cancelBubble = false;
    },
  });
  h.tag(Event.prototype, "Event");
  h.mark(Event, "Event");
  h.define(g, "Event", Event, { enumerable: true });

  function CustomEvent(this: GuestEvent, type: unknown, init?: GuestEventInit) {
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

  function MessageEvent(
    this: GuestEvent,
    type: unknown,
    initializer?: GuestEventInit
  ) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'MessageEvent': Please use the 'new' operator."
      );
    }

    const init = initializer ?? {};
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

  function ErrorEvent(
    this: GuestEvent,
    type: unknown,
    initializer?: GuestEventInit
  ) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'ErrorEvent': Please use the 'new' operator."
      );
    }

    const init = initializer ?? {};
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

function eventsCreateHistory(h: HelperBag) {
  const history: GuestHistory = {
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

  // SAFETY: Object.keys(history) returns the keys of this exact interface.
  for (const key of Object.keys(history) as (keyof GuestHistory)[]) {
    const value = history[key];

    if (typeof value === "function") {
      // SAFETY: the typeof guard above establishes a callable function.
      h.mark(value as GuestCallback, key);
    }
  }

  h.tag(history, "History");

  return history;
}

function eventsDefineObserver(g: GuestGlobal, h: HelperBag, name: string) {
  const store = new WeakMap<object, ObserverState>();

  const Observer = function Observer(this: object, callback: unknown) {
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
    disconnect(this: object) {
      const state = store.get(this);

      if (state) {
        state.records = [];
      }
    },
    takeRecords(this: object) {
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

  // SAFETY: Observer is a constructor function with the GuestClass surface.
  return Observer as GuestClass;
}
