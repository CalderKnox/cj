/* oxlint-disable anti-slop/no-object-parameters, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-unsafe-type-assertion -- guest network shims intentionally model arbitrary browser realm values */
import type { JsonObject } from "../../hash.js";
import type {
  GuestClass,
  GuestGlobal,
  GuestInstallerSpec,
  GuestSourceFunction,
  HelperBag,
} from "./types.js";

interface GuestMutableEvent {
  type: string;
  target: unknown;
}

interface XhrState {
  readyState: number;
  status: number;
  statusText: string;
  responseText: string;
  responseType: string;
  responseURL: string;
  timeout: number;
  withCredentials: boolean;
  method: string;
  url: string;
}

interface UploadTarget {
  onprogress: null;
  onload: null;
  onerror: null;
  readonly addEventListener: () => void;
  readonly removeEventListener: () => void;
}

interface HeadersValue {
  map: Record<string, string>;
}

interface RequestInitLike {
  readonly method?: unknown;
  readonly headers?: unknown;
  readonly body?: unknown;
}

interface RequestValue {
  url: string;
  method: string;
  headers: HeadersValue;
  body: unknown;
}

interface ResponseInitLike {
  readonly status?: unknown;
  readonly statusText?: unknown;
  readonly headers?: unknown;
}

interface ResponseState {
  readonly body: unknown;
  readonly status: number;
  readonly statusText: string;
  readonly headers: HeadersValue;
}

interface WebSocketValue {
  url: string;
  readyState: number;
  protocol: string;
  extensions: string;
  bufferedAmount: number;
  binaryType: string;
  onopen: unknown;
  onmessage: unknown;
  onerror: unknown;
  onclose: unknown;
}

interface WorkerValue {
  url: string;
  onmessage: unknown;
  onerror: unknown;
}

interface EventSourceValue {
  url: string;
  readyState: number;
  onopen: unknown;
  onmessage: unknown;
  onerror: unknown;
}

interface DocumentLike {
  readonly createElement: (tag: string) => {
    readonly setAttribute?: (name: string, value: unknown) => void;
  };
}

export const networkInstaller: GuestInstallerSpec = Object.freeze({
  main: installNetwork,
  helpers: [
    networkFireEvent,
    networkDefineXhr,
    networkDefineFetchTypes,
    networkDefineSocketTypes,
  ],
});

/**
 * 网络 API 安装器（注入 guest 执行）。
 *
 * 沙箱没有真实网络：XHR / WebSocket / fetch 都以确定性的“失败”事件或
 * 拒绝 Promise 结束，既保留构造 / 方法表面，又不产生外部副作用。
 */
function installNetwork(g: GuestGlobal, config: JsonObject, h: HelperBag) {
  void config;
  networkDefineXhr(g, h);
  networkDefineFetchTypes(g, h);
  networkDefineSocketTypes(g, h);
}

function networkFireEvent(
  g: GuestGlobal,
  h: HelperBag,
  target: object,
  type: string
) {
  let event;

  try {
    // SAFETY: events installer defines Event as a constructor before network helpers.
    const Event = g.Event as GuestClass;
    // SAFETY: Event construction yields the mutable event shape used below.
    event = new Event(type) as GuestMutableEvent;
  } catch (error) {
    h.log("error", ["event creation failed", error]);

    return;
  }

  event.target = target;
  const handler = Reflect.get(target, `on${type}`);

  if (typeof handler === "function") {
    try {
      handler.call(target, event);
    } catch (error) {
      h.log("error", ["event handler threw", error]);
    }
  }

  // SAFETY: optional EventTarget is installed by the events shim.
  const EventTarget = g.EventTarget as GuestClass | undefined;

  if (EventTarget?.prototype.isPrototypeOf(target)) {
    try {
      const dispatchEvent = Reflect.get(EventTarget.prototype, "dispatchEvent");

      if (typeof dispatchEvent === "function") {
        dispatchEvent.call(target, event);
      }
    } catch (error) {
      h.log("error", ["event dispatch threw", error]);
    }
  }
}

function networkDefineXhr(g: GuestGlobal, h: HelperBag) {
  const xhrState = new WeakMap<object, XhrState>();

  function stateOf(xhr: object) {
    let state = xhrState.get(xhr);

    if (!state) {
      state = {
        readyState: 0,
        status: 0,
        statusText: "",
        responseText: "",
        responseType: "",
        responseURL: "",
        timeout: 0,
        withCredentials: false,
        method: "GET",
        url: "",
      };
      xhrState.set(xhr, state);
    }

    return state;
  }

  function XMLHttpRequest(this: object) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'XMLHttpRequest': Please use the 'new' operator."
      );
    }

    xhrState.set(this, stateOf(this));
  }

  // SAFETY: EventTarget is installed by the events shim before network helpers.
  const EventTarget = g.EventTarget as GuestClass;
  XMLHttpRequest.prototype = Object.create(EventTarget.prototype);
  h.define(XMLHttpRequest.prototype, "constructor", XMLHttpRequest, {
    writable: true,
    enumerable: false,
    configurable: true,
  });
  h.tag(XMLHttpRequest.prototype, "XMLHttpRequest");

  const xhrAccessors: Record<string, unknown> & ThisType<object> = {
    get readyState() {
      return stateOf(this).readyState;
    },
    get status() {
      return stateOf(this).status;
    },
    get statusText() {
      return stateOf(this).statusText;
    },
    get responseText() {
      return stateOf(this).responseText;
    },
    get response() {
      return stateOf(this).responseText;
    },
    get responseURL() {
      return stateOf(this).responseURL;
    },
    get responseType() {
      return stateOf(this).responseType;
    },
    set responseType(value) {
      stateOf(this).responseType = String(value);
    },
    get timeout() {
      return stateOf(this).timeout;
    },
    set timeout(value) {
      stateOf(this).timeout = Number(value) || 0;
    },
    get withCredentials() {
      return stateOf(this).withCredentials;
    },
    set withCredentials(value) {
      stateOf(this).withCredentials = Boolean(value);
    },
    get upload() {
      return uploadTarget;
    },
    get responseXML() {
      return null;
    },
  };

  h.accessors(XMLHttpRequest.prototype, xhrAccessors);

  h.methods(XMLHttpRequest.prototype, {
    open(this: object, method: unknown, url: unknown) {
      const state = stateOf(this);
      state.method = String(method || "GET").toUpperCase();
      state.url = String(url || "");
      state.readyState = 1;
      networkFireEvent(g, h, this, "readystatechange");
    },
    setRequestHeader() {},
    send(this: object) {
      const state = stateOf(this);

      if (state.readyState === 0) {
        throw new Error(
          "InvalidStateError: Failed to execute 'send' on 'XMLHttpRequest': The object's state must be OPENED."
        );
      }

      h.schedule(
        () => {
          state.readyState = 4;
          state.status = 0;
          state.statusText = "";
          networkFireEvent(g, h, this, "readystatechange");
          networkFireEvent(g, h, this, "error");
          networkFireEvent(g, h, this, "loadend");
        },
        0,
        [],
        false
      );
    },
    abort(this: object) {
      const state = stateOf(this);
      state.readyState = 0;
      networkFireEvent(g, h, this, "abort");
      networkFireEvent(g, h, this, "loadend");
    },
    getResponseHeader() {
      return null;
    },
    getAllResponseHeaders() {
      return "";
    },
    overrideMimeType() {},
  });

  const uploadTarget: UploadTarget = {
    onprogress: null,
    onload: null,
    onerror: null,
    addEventListener() {},
    removeEventListener() {},
  };

  for (const [uploadKey, uploadValue] of Object.entries(uploadTarget)) {
    if (typeof uploadValue === "function") {
      // SAFETY: the typeof guard above establishes a callable helper.
      h.mark(uploadValue as GuestSourceFunction, uploadKey);
    }
  }

  const handlerNames = [
    "readystatechange",
    "loadstart",
    "progress",
    "abort",
    "error",
    "load",
    "timeout",
    "loadend",
  ];

  for (let index = 0; index < handlerNames.length; index++) {
    h.define(XMLHttpRequest.prototype, `on${handlerNames[index]}`, null, {
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }

  h.mark(XMLHttpRequest, "XMLHttpRequest");
  h.define(g, "XMLHttpRequest", XMLHttpRequest, { enumerable: true });
}

function networkDefineFetchTypes(g: GuestGlobal, h: HelperBag) {
  const fetchObject = {
    fetch() {
      return Promise.reject(new TypeError("Failed to fetch"));
    },
  };

  h.mark(fetchObject.fetch, "fetch");
  h.define(g, "fetch", fetchObject.fetch, {
    writable: true,
    enumerable: true,
    configurable: true,
  });

  const headerStore = new WeakMap<object, Record<string, string>>();

  function Headers(this: object, init: unknown) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'Headers': Please use the 'new' operator."
      );
    }

    const map: Record<string, string> = Object.create(null);

    if (init && typeof init === "object") {
      if (Array.isArray(init)) {
        for (const pair of init) {
          if (Array.isArray(pair) && pair.length >= 2) {
            map[String(pair[0]).toLowerCase()] = String(pair[1]);
          }
        }
      } else {
        const forEach = Reflect.get(init, "forEach");

        if (typeof forEach === "function") {
          forEach.call(init, (value: unknown, key: unknown) => {
            map[String(key).toLowerCase()] = String(value);
          });
        } else {
          // SAFETY: the object guard above accepts a string-keyed init record.
          const record = init as Record<string, unknown>;
          // SAFETY: Object.keys(record) returns only string keys.
          for (const key of Object.keys(record) as string[]) {
            map[key.toLowerCase()] = String(record[key]);
          }
        }
      }
    }

    headerStore.set(this, map);
  }

  h.methods(Headers.prototype, {
    append(this: object, key: unknown, value: unknown) {
      const map = headerStore.get(this);

      if (!map) {
        return;
      }
      const name = String(key).toLowerCase();
      map[name] =
        map[name] === undefined
          ? String(value)
          : `${map[name]}, ${String(value)}`;
    },
    delete(this: object, key: unknown) {
      const map = headerStore.get(this);

      if (map) {
        delete map[String(key).toLowerCase()];
      }
    },
    get(this: object, key: unknown) {
      const value = headerStore.get(this)?.[String(key).toLowerCase()];

      return value === undefined ? null : value;
    },
    has(this: object, key: unknown) {
      return headerStore.get(this)?.[String(key).toLowerCase()] !== undefined;
    },
    set(this: object, key: unknown, value: unknown) {
      const map = headerStore.get(this);

      if (map) {
        map[String(key).toLowerCase()] = String(value);
      }
    },
    forEach(this: object, callback: unknown, thisArg: unknown) {
      const map = headerStore.get(this);

      if (!map || typeof callback !== "function") {
        return;
      }
      for (const key of Object.keys(map)) {
        callback.call(thisArg, map[key], key, this);
      }
    },
  });
  h.tag(Headers.prototype, "Headers");
  h.mark(Headers, "Headers");

  const requestStore = new WeakMap<object, RequestValue>();

  function requestOf(request: object) {
    const state = requestStore.get(request);

    if (!state) {
      throw new TypeError("Illegal invocation");
    }

    return state;
  }

  function Request(
    this: object,
    input: unknown,
    initializer?: RequestInitLike
  ) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'Request': Please use the 'new' operator."
      );
    }

    const init = initializer ?? {};
    requestStore.set(this, {
      url:
        typeof input === "string"
          ? input
          : String(
              input && typeof input === "object"
                ? Reflect.get(input, "url")
                : input
            ),
      method: String(init.method || "GET").toUpperCase(),
      // SAFETY: Headers is a constructor function and returns a HeadersValue.
      headers: new (Headers as GuestClass)(init.headers || {}) as HeadersValue,
      body: init.body || null,
    });
  }

  h.accessors(Request.prototype, {
    get url() {
      return requestOf(this).url;
    },
    get method() {
      return requestOf(this).method;
    },
    get headers() {
      return requestOf(this).headers;
    },
    get body() {
      return requestOf(this).body;
    },
  });
  h.tag(Request.prototype, "Request");
  h.mark(Request, "Request");

  const responseStore = new WeakMap<object, ResponseState>();

  function Response(
    this: object,
    body: unknown,
    initializer?: ResponseInitLike
  ) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'Response': Please use the 'new' operator."
      );
    }

    const init = initializer ?? {};
    responseStore.set(this, {
      body: body === undefined ? "" : body,
      status: init.status === undefined ? 200 : Number(init.status),
      statusText: init.statusText === undefined ? "" : String(init.statusText),
      // SAFETY: Headers is a constructor function and returns a HeadersValue.
      headers: new (Headers as GuestClass)(init.headers || {}) as HeadersValue,
    });
  }

  // SAFETY: Response is a constructor function with the GuestClass surface.
  const ResponseConstructor = Response as GuestClass;

  const responseAccessors: Record<string, unknown> & ThisType<object> = {
    get ok() {
      const state = responseStore.get(this);
      const status = state?.status ?? 0;

      return status >= 200 && status < 300;
    },
    get status() {
      return responseStore.get(this)?.status ?? 0;
    },
    get statusText() {
      return responseStore.get(this)?.statusText ?? "";
    },
    get headers() {
      return responseStore.get(this)?.headers;
    },
    get url() {
      return "";
    },
    get redirected() {
      return false;
    },
    get type() {
      return "default";
    },
  };

  h.accessors(Response.prototype, responseAccessors);

  h.methods(Response.prototype, {
    text(this: object) {
      return Promise.resolve(String(responseStore.get(this)?.body ?? ""));
    },
    json(this: object) {
      const body = String(responseStore.get(this)?.body ?? "");

      return Promise.resolve().then(() => JSON.parse(body));
    },
    arrayBuffer(this: object) {
      return Promise.resolve(new ArrayBuffer(0));
    },
    clone(this: object) {
      const state = responseStore.get(this);

      // SAFETY: Response is a constructor function and returns a Response value.
      return new ResponseConstructor(state?.body, state);
    },
  });
  h.tag(Response.prototype, "Response");
  h.mark(Response, "Response");

  h.operations(Response, {
    json(data: unknown) {
      return new ResponseConstructor(JSON.stringify(data), {
        headers: { "content-type": "application/json" },
      });
    },
    text(data: unknown) {
      return new ResponseConstructor(String(data));
    },
    error() {
      return new ResponseConstructor(null, { status: 0 });
    },
  });

  h.define(g, "Headers", Headers, { enumerable: true });
  h.define(g, "Request", Request, { enumerable: true });
  h.define(g, "Response", Response, { enumerable: true });
}

function networkDefineSocketTypes(g: GuestGlobal, h: HelperBag) {
  const socketStore = new WeakMap<object, WebSocketValue>();
  const workerStore = new WeakMap<object, WorkerValue>();
  const eventSourceStore = new WeakMap<object, EventSourceValue>();

  function socketOf(socket: object) {
    const state = socketStore.get(socket);

    if (!state) {
      throw new TypeError("Illegal invocation");
    }

    return state;
  }

  function workerOf(worker: object) {
    const state = workerStore.get(worker);

    if (!state) {
      throw new TypeError("Illegal invocation");
    }

    return state;
  }

  function eventSourceOf(source: object) {
    const state = eventSourceStore.get(source);

    if (!state) {
      throw new TypeError("Illegal invocation");
    }

    return state;
  }

  function WebSocket(this: object, url: unknown) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'WebSocket': Please use the 'new' operator."
      );
    }

    socketStore.set(this, {
      url: String(url),
      readyState: 0,
      protocol: "",
      extensions: "",
      bufferedAmount: 0,
      binaryType: "blob",
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
    });
    h.schedule(
      () => {
        const state = socketStore.get(this);

        if (!state) {
          return;
        }
        state.readyState = 3;
        networkFireEvent(g, h, this, "error");
        networkFireEvent(g, h, this, "close");
      },
      0,
      [],
      false
    );
  }

  h.accessors(WebSocket.prototype, {
    get url() {
      return socketOf(this).url;
    },
    get readyState() {
      return socketOf(this).readyState;
    },
    get protocol() {
      return socketOf(this).protocol;
    },
    get extensions() {
      return socketOf(this).extensions;
    },
    get bufferedAmount() {
      return socketOf(this).bufferedAmount;
    },
    get binaryType() {
      return socketOf(this).binaryType;
    },
    set binaryType(value: unknown) {
      socketOf(this).binaryType = String(value);
    },
    get onopen() {
      return socketOf(this).onopen;
    },
    set onopen(value: unknown) {
      socketOf(this).onopen = value;
    },
    get onmessage() {
      return socketOf(this).onmessage;
    },
    set onmessage(value: unknown) {
      socketOf(this).onmessage = value;
    },
    get onerror() {
      return socketOf(this).onerror;
    },
    set onerror(value: unknown) {
      socketOf(this).onerror = value;
    },
    get onclose() {
      return socketOf(this).onclose;
    },
    set onclose(value: unknown) {
      socketOf(this).onclose = value;
    },
  });
  h.methods(WebSocket.prototype, {
    send() {},
    close(this: object) {
      socketOf(this).readyState = 3;
    },
  });
  h.define(WebSocket, "CONNECTING", 0, {
    writable: false,
    enumerable: true,
    configurable: false,
  });
  h.define(WebSocket, "OPEN", 1, {
    writable: false,
    enumerable: true,
    configurable: false,
  });
  h.define(WebSocket, "CLOSING", 2, {
    writable: false,
    enumerable: true,
    configurable: false,
  });
  h.define(WebSocket, "CLOSED", 3, {
    writable: false,
    enumerable: true,
    configurable: false,
  });
  h.mark(WebSocket, "WebSocket");
  h.tag(WebSocket.prototype, "WebSocket");

  function Worker(this: object, url: unknown) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'Worker': Please use the 'new' operator."
      );
    }

    workerStore.set(this, {
      url: String(url),
      onmessage: null,
      onerror: null,
    });
  }

  h.accessors(Worker.prototype, {
    get url() {
      return workerOf(this).url;
    },
    get onmessage() {
      return workerOf(this).onmessage;
    },
    set onmessage(value: unknown) {
      workerOf(this).onmessage = value;
    },
    get onerror() {
      return workerOf(this).onerror;
    },
    set onerror(value: unknown) {
      workerOf(this).onerror = value;
    },
  });
  h.methods(Worker.prototype, {
    postMessage() {},
    terminate() {},
    addEventListener() {},
    removeEventListener() {},
  });
  h.mark(Worker, "Worker");
  h.tag(Worker.prototype, "Worker");

  function EventSource(this: object, url: unknown) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'EventSource': Please use the 'new' operator."
      );
    }

    eventSourceStore.set(this, {
      url: String(url),
      readyState: 0,
      onopen: null,
      onmessage: null,
      onerror: null,
    });
  }

  h.accessors(EventSource.prototype, {
    get url() {
      return eventSourceOf(this).url;
    },
    get readyState() {
      return eventSourceOf(this).readyState;
    },
    get onopen() {
      return eventSourceOf(this).onopen;
    },
    set onopen(value: unknown) {
      eventSourceOf(this).onopen = value;
    },
    get onmessage() {
      return eventSourceOf(this).onmessage;
    },
    set onmessage(value: unknown) {
      eventSourceOf(this).onmessage = value;
    },
    get onerror() {
      return eventSourceOf(this).onerror;
    },
    set onerror(value: unknown) {
      eventSourceOf(this).onerror = value;
    },
  });
  h.methods(EventSource.prototype, {
    close(this: object) {
      eventSourceOf(this).readyState = 2;
    },
  });
  h.define(EventSource, "CONNECTING", 0, {
    writable: false,
    enumerable: true,
    configurable: false,
  });
  h.define(EventSource, "OPEN", 1, {
    writable: false,
    enumerable: true,
    configurable: false,
  });
  h.define(EventSource, "CLOSED", 2, {
    writable: false,
    enumerable: true,
    configurable: false,
  });
  h.mark(EventSource, "EventSource");
  h.tag(EventSource.prototype, "EventSource");

  function Image(width: unknown, height: unknown) {
    // SAFETY: the document shim, when present, implements createElement.
    const document = g.document as DocumentLike | undefined;
    const element = document ? document.createElement("img") : {};

    if (width !== undefined && element.setAttribute) {
      element.setAttribute("width", width);
    }

    if (height !== undefined && element.setAttribute) {
      element.setAttribute("height", height);
    }

    return element;
  }

  h.mark(Image, "Image");

  h.define(g, "WebSocket", WebSocket, { enumerable: true });
  h.define(g, "Worker", Worker, { enumerable: true });
  h.define(g, "SharedWorker", Worker, { enumerable: true });
  h.define(g, "EventSource", EventSource, { enumerable: true });
  h.define(g, "Image", Image, { enumerable: true });
}
