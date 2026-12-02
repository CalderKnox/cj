export const networkInstaller = Object.freeze({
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
function installNetwork(g, config, h) {
  void config;
  networkDefineXhr(g, h);
  networkDefineFetchTypes(g, h);
  networkDefineSocketTypes(g, h);
}

function networkFireEvent(g, h, target, type) {
  let event;

  try {
    event = new g.Event(type);
  } catch (error) {
    h.log("error", ["event creation failed", error]);

    return;
  }

  event.target = target;
  const handler = target[`on${type}`];

  if (typeof handler === "function") {
    try {
      handler.call(target, event);
    } catch (error) {
      h.log("error", ["event handler threw", error]);
    }
  }

  if (g.EventTarget && g.EventTarget.prototype.isPrototypeOf(target)) {
    try {
      g.EventTarget.prototype.dispatchEvent.call(target, event);
    } catch (error) {
      h.log("error", ["event dispatch threw", error]);
    }
  }
}

function networkDefineXhr(g, h) {
  const xhrState = new WeakMap();

  function stateOf(xhr) {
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

  function XMLHttpRequest() {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'XMLHttpRequest': Please use the 'new' operator."
      );
    }

    xhrState.set(this, stateOf(this));
  }

  XMLHttpRequest.prototype = Object.create(g.EventTarget.prototype);
  h.define(XMLHttpRequest.prototype, "constructor", XMLHttpRequest, {
    writable: true,
    enumerable: false,
    configurable: true,
  });
  h.tag(XMLHttpRequest.prototype, "XMLHttpRequest");

  h.accessors(XMLHttpRequest.prototype, {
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
  });

  h.methods(XMLHttpRequest.prototype, {
    open(method, url) {
      const state = stateOf(this);
      state.method = String(method || "GET").toUpperCase();
      state.url = String(url || "");
      state.readyState = 1;
      networkFireEvent(g, h, this, "readystatechange");
    },
    setRequestHeader() {},
    send() {
      const state = stateOf(this);

      if (state.readyState === 0) {
        throw new Error(
          "InvalidStateError: Failed to execute 'send' on 'XMLHttpRequest': The object's state must be OPENED."
        );
      }

      const self = this;
      h.schedule(
        () => {
          state.readyState = 4;
          state.status = 0;
          state.statusText = "";
          networkFireEvent(g, h, self, "readystatechange");
          networkFireEvent(g, h, self, "error");
          networkFireEvent(g, h, self, "loadend");
        },
        0,
        [],
        false
      );
    },
    abort() {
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

  var uploadTarget = {
    onprogress: null,
    onload: null,
    onerror: null,
    addEventListener() {},
    removeEventListener() {},
  };

  for (const uploadKey in uploadTarget) {
    if (typeof uploadTarget[uploadKey] === "function") {
      h.mark(uploadTarget[uploadKey], uploadKey);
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

function networkDefineFetchTypes(g, h) {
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

  const headerStore = new WeakMap();

  function Headers(init) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'Headers': Please use the 'new' operator."
      );
    }

    const map = Object.create(null);

    if (init && typeof init === "object") {
      if (typeof init.forEach === "function" && !Array.isArray(init)) {
        init.forEach((value, key) => {
          map[String(key).toLowerCase()] = String(value);
        });
      } else {
        const keys = Object.keys(init);

        for (let i = 0; i < keys.length; i++) {
          map[keys[i].toLowerCase()] = String(init[keys[i]]);
        }
      }
    }

    headerStore.set(this, map);
  }

  h.methods(Headers.prototype, {
    append(key, value) {
      const map = headerStore.get(this);
      const name = String(key).toLowerCase();
      map[name] =
        map[name] === undefined
          ? String(value)
          : `${map[name]}, ${String(value)}`;
    },
    delete(key) {
      delete headerStore.get(this)[String(key).toLowerCase()];
    },
    get(key) {
      const value = headerStore.get(this)[String(key).toLowerCase()];

      return value === undefined ? null : value;
    },
    has(key) {
      return headerStore.get(this)[String(key).toLowerCase()] !== undefined;
    },
    set(key, value) {
      headerStore.get(this)[String(key).toLowerCase()] = String(value);
    },
    forEach(callback, thisArg) {
      const map = headerStore.get(this);
      const keys = Object.keys(map);

      for (let i = 0; i < keys.length; i++) {
        callback.call(thisArg, map[keys[i]], keys[i], this);
      }
    },
  });
  h.tag(Headers.prototype, "Headers");
  h.mark(Headers, "Headers");

  function Request(input, init) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'Request': Please use the 'new' operator."
      );
    }

    init = init || {};
    this.url = typeof input === "string" ? input : String(input && input.url);
    this.method = String(init.method || "GET").toUpperCase();
    this.headers = new Headers(init.headers || {});
    this.body = init.body || null;
  }

  h.mark(Request, "Request");

  const responseStore = new WeakMap();

  function Response(body, init) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'Response': Please use the 'new' operator."
      );
    }

    init = init || {};
    responseStore.set(this, {
      body: body === undefined ? "" : body,
      status: init.status === undefined ? 200 : Number(init.status),
      statusText: init.statusText === undefined ? "" : String(init.statusText),
      headers: new Headers(init.headers || {}),
    });
  }

  h.accessors(Response.prototype, {
    get ok() {
      const { status } = responseStore.get(this);

      return status >= 200 && status < 300;
    },
    get status() {
      return responseStore.get(this).status;
    },
    get statusText() {
      return responseStore.get(this).statusText;
    },
    get headers() {
      return responseStore.get(this).headers;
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
  });
  h.methods(Response.prototype, {
    text() {
      return Promise.resolve(String(responseStore.get(this).body));
    },
    json() {
      const body = String(responseStore.get(this).body);

      return Promise.resolve().then(() => JSON.parse(body));
    },
    arrayBuffer() {
      return Promise.resolve(new ArrayBuffer(0));
    },
    clone() {
      const state = responseStore.get(this);

      return new Response(state.body, state);
    },
  });
  h.tag(Response.prototype, "Response");
  h.mark(Response, "Response");

  h.operations(Response, {
    json(data) {
      return new Response(JSON.stringify(data), {
        headers: { "content-type": "application/json" },
      });
    },
    text(data) {
      return new Response(String(data));
    },
    error() {
      return new Response(null, { status: 0 });
    },
  });

  h.define(g, "Headers", Headers, { enumerable: true });
  h.define(g, "Request", Request, { enumerable: true });
  h.define(g, "Response", Response, { enumerable: true });
}

function networkDefineSocketTypes(g, h) {
  function WebSocket(url) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'WebSocket': Please use the 'new' operator."
      );
    }

    this.url = String(url);
    this.readyState = 0;
    this.protocol = "";
    this.extensions = "";
    this.bufferedAmount = 0;
    this.binaryType = "blob";
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    const self = this;
    h.schedule(
      () => {
        self.readyState = 3;
        networkFireEvent(g, h, self, "error");
        networkFireEvent(g, h, self, "close");
      },
      0,
      [],
      false
    );
  }

  h.methods(WebSocket.prototype, {
    send() {},
    close() {
      this.readyState = 3;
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

  function Worker(url) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'Worker': Please use the 'new' operator."
      );
    }

    this.url = String(url);
    this.onmessage = null;
    this.onerror = null;
  }

  h.methods(Worker.prototype, {
    postMessage() {},
    terminate() {},
    addEventListener() {},
    removeEventListener() {},
  });
  h.mark(Worker, "Worker");

  function EventSource(url) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'EventSource': Please use the 'new' operator."
      );
    }

    this.url = String(url);
    this.readyState = 0;
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
  }

  h.methods(EventSource.prototype, {
    close() {
      this.readyState = 2;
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

  function Image(width, height) {
    const element = g.document ? g.document.createElement("img") : {};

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
