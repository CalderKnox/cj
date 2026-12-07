import {
  webapiDefineAudioContext,
  webapiDefineMediaSource,
  webapiDefineMediaStreams,
} from "./webapi-media.js";

export const webapiInstaller = Object.freeze({
  main: installWebApi,
  helpers: [
    webapiDefineDomRect,
    webapiDefineChannels,
    webapiDefineMediaStreams,
    webapiDefineAudioContext,
    webapiDefineMediaSource,
    webapiDefineRealtime,
    webapiDefineCustomElements,
    webapiDefineMisc,
  ],
});

/**
 * 其余现代 Web API 的形状补环境（注入 guest 执行）。
 *
 * 目标不是实现媒体 / WebRTC / 音频栈，而是让 `typeof`、原型链、标签与
 * 构造器 arity 与 Chrome 120 一致；真正的 I/O 仍以拒绝或空结果结束，
 * 避免产生外部副作用。
 */
function installWebApi(g, config, h, helpers) {
  const isChrome = String(config.profile || "").indexOf("chrome") === 0;
  webapiDefineDomRect(g, h);
  webapiDefineChannels(g, h);
  helpers.webapiDefineMediaStreams(g, h);
  helpers.webapiDefineAudioContext(g, h);
  helpers.webapiDefineMediaSource(g, h);
  webapiDefineRealtime(g, h);
  webapiDefineCustomElements(g, h);
  webapiDefineMisc(g, h, isChrome);
}

function webapiDefineDomRect(g, h) {
  if (typeof g.DOMRect === "function") {
    return;
  }

  function initialize(rect, x, y, width, height) {
    rect.x = Number(x) || 0;
    rect.y = Number(y) || 0;
    rect.width = Number(width) || 0;
    rect.height = Number(height) || 0;
  }

  function rectAccessors(prototype) {
    h.accessors(prototype, {
      get top() {
        return this.y;
      },
      get right() {
        return this.x + this.width;
      },
      get bottom() {
        return this.y + this.height;
      },
      get left() {
        return this.x;
      },
    });
    h.methods(prototype, {
      toJSON() {
        return {
          x: this.x,
          y: this.y,
          width: this.width,
          height: this.height,
          top: this.top,
          right: this.right,
          bottom: this.bottom,
          left: this.left,
        };
      },
    });
    h.tag(prototype, "DOMRect");
  }

  function DOMRectReadOnly(x, y, width, height) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'DOMRectReadOnly': Please use the 'new' operator."
      );
    }
    initialize(this, x, y, width, height);
  }

  rectAccessors(DOMRectReadOnly.prototype);
  h.tag(DOMRectReadOnly.prototype, "DOMRectReadOnly");
  h.define(
    DOMRectReadOnly,
    "fromRect",
    h.mark((rect) => {
      const source = rect || {};
      return new DOMRectReadOnly(
        source.x,
        source.y,
        source.width,
        source.height
      );
    }, "fromRect"),
    { writable: true, enumerable: true, configurable: true }
  );
  h.mark(DOMRectReadOnly, "DOMRectReadOnly");

  function DOMRect(x, y, width, height) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'DOMRect': Please use the 'new' operator."
      );
    }
    initialize(this, x, y, width, height);
  }

  DOMRect.prototype = Object.create(DOMRectReadOnly.prototype);
  h.define(DOMRect.prototype, "constructor", DOMRect, {
    writable: true,
    enumerable: false,
    configurable: true,
  });
  rectAccessors(DOMRect.prototype);
  h.tag(DOMRect.prototype, "DOMRect");
  h.mark(DOMRect, "DOMRect");

  h.define(g, "DOMRectReadOnly", DOMRectReadOnly, { enumerable: true });
  h.define(g, "DOMRect", DOMRect, { enumerable: true });
}

function webapiDefineChannels(g, h) {
  if (typeof g.MessageChannel !== "function") {
    const portState = new WeakMap();

    function MessagePort() {
      if (!new.target) {
        throw new TypeError(
          "Failed to construct 'MessagePort': Please use the 'new' operator."
        );
      }
      portState.set(this, { started: false, closed: false });
    }

    MessagePort.prototype = Object.create(g.EventTarget.prototype);
    h.define(MessagePort.prototype, "constructor", MessagePort, {
      writable: true,
      enumerable: false,
      configurable: true,
    });
    h.methods(MessagePort.prototype, {
      postMessage() {},
      start() {
        portState.get(this).started = true;
      },
      close() {
        portState.get(this).closed = true;
      },
    });
    h.tag(MessagePort.prototype, "MessagePort");
    h.mark(MessagePort, "MessagePort");

    function MessageChannel() {
      if (!new.target) {
        throw new TypeError(
          "Failed to construct 'MessageChannel': Please use the 'new' operator."
        );
      }
      this.port1 = Object.create(MessagePort.prototype);
      this.port2 = Object.create(MessagePort.prototype);
      portState.set(this.port1, { started: false, closed: false });
      portState.set(this.port2, { started: false, closed: false });
    }

    h.tag(MessageChannel.prototype, "MessageChannel");
    h.mark(MessageChannel, "MessageChannel");
    h.define(g, "MessagePort", MessagePort, { enumerable: true });
    h.define(g, "MessageChannel", MessageChannel, { enumerable: true });
  }

  if (typeof g.BroadcastChannel !== "function") {
    function BroadcastChannel(name) {
      if (!new.target) {
        throw new TypeError(
          "Failed to construct 'BroadcastChannel': Please use the 'new' operator."
        );
      }
      this.name = String(name);
      this.onmessage = null;
      this.onmessageerror = null;
    }

    BroadcastChannel.prototype = Object.create(g.EventTarget.prototype);
    h.define(BroadcastChannel.prototype, "constructor", BroadcastChannel, {
      writable: true,
      enumerable: false,
      configurable: true,
    });
    h.methods(BroadcastChannel.prototype, {
      postMessage() {},
      close() {},
    });
    h.tag(BroadcastChannel.prototype, "BroadcastChannel");
    h.mark(BroadcastChannel, "BroadcastChannel");
    h.define(g, "BroadcastChannel", BroadcastChannel, { enumerable: true });
  }
}

function webapiDefineRealtime(g, h) {
  if (typeof g.Notification !== "function") {
    function Notification(title, options) {
      if (!new.target) {
        throw new TypeError(
          "Failed to construct 'Notification': Please use the 'new' operator."
        );
      }
      this.title = String(title);
      this.body = options && options.body ? String(options.body) : "";
      this.icon = options && options.icon ? String(options.icon) : "";
      this.tag = options && options.tag ? String(options.tag) : "";
    }

    h.methods(Notification.prototype, {
      close() {},
    });

    h.define(Notification, "permission", "default", {
      writable: false,
      enumerable: true,
      configurable: false,
    });
    h.define(Notification, "maxActions", 2, {
      writable: false,
      enumerable: true,
      configurable: false,
    });
    h.define(
      Notification,
      "requestPermission",
      h.mark(() => {
        return Promise.resolve("default");
      }, "requestPermission"),
      { writable: true, enumerable: true, configurable: true }
    );
    h.tag(Notification.prototype, "Notification");
    h.mark(Notification, "Notification");
    h.define(g, "Notification", Notification, { enumerable: true });
  }

  if (typeof g.RTCSessionDescription === "function") {
    return;
  }

  function RTCSessionDescription(init) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'RTCSessionDescription': Please use the 'new' operator."
      );
    }
    this.type = init && init.type ? String(init.type) : "";
    this.sdp = init && init.sdp ? String(init.sdp) : "";
  }

  h.tag(RTCSessionDescription.prototype, "RTCSessionDescription");

  function RTCIceCandidate(init) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'RTCIceCandidate': Please use the 'new' operator."
      );
    }
    this.candidate = init && init.candidate ? String(init.candidate) : "";
    this.sdpMid = init && init.sdpMid ? String(init.sdpMid) : null;
    this.sdpMLineIndex =
      init && init.sdpMLineIndex !== undefined
        ? Number(init.sdpMLineIndex)
        : null;
  }

  h.tag(RTCIceCandidate.prototype, "RTCIceCandidate");

  function RTCDataChannel() {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'RTCDataChannel': Please use the 'new' operator."
      );
    }
    this.label = "";
    this.readyState = "connecting";
    this.binaryType = "blob";
    this.onmessage = null;
  }

  h.methods(RTCDataChannel.prototype, {
    send() {},
    close() {
      this.readyState = "closed";
    },
  });
  h.tag(RTCDataChannel.prototype, "RTCDataChannel");

  function RTCPeerConnection(configuration) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'RTCPeerConnection': Please use the 'new' operator."
      );
    }
    void configuration;
    this.localDescription = null;
    this.remoteDescription = null;
    this.signalingState = "stable";
    this.iceConnectionState = "new";
    this.iceGatheringState = "new";
    this.connectionState = "new";
    this.onicecandidate = null;
    this.ondatachannel = null;
  }

  h.methods(RTCPeerConnection.prototype, {
    createOffer() {
      return Promise.resolve({
        type: "offer",
        sdp: "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n",
      });
    },
    createAnswer() {
      return Promise.resolve({
        type: "answer",
        sdp: "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n",
      });
    },
    setLocalDescription(description) {
      this.localDescription = description || null;
      return Promise.resolve();
    },
    setRemoteDescription(description) {
      this.remoteDescription = description || null;
      return Promise.resolve();
    },
    addIceCandidate() {
      return Promise.resolve();
    },
    createDataChannel(label) {
      const channel = new RTCDataChannel();
      channel.label = String(label);
      return channel;
    },
    getStats() {
      return Promise.resolve(new Map());
    },
    getSenders() {
      return [];
    },
    getReceivers() {
      return [];
    },
    getTransceivers() {
      return [];
    },
    addTrack() {
      return {};
    },
    removeTrack() {},
    addTransceiver() {
      return {};
    },
    restartIce() {},
    close() {
      this.connectionState = "closed";
      this.signalingState = "closed";
    },
  });
  h.define(
    RTCPeerConnection,
    "generateCertificate",
    h.mark(() => {
      return Promise.reject(
        new Error("NotSupportedError: certificates are unavailable")
      );
    }, "generateCertificate"),
    { writable: true, enumerable: true, configurable: true }
  );
  h.tag(RTCPeerConnection.prototype, "RTCPeerConnection");

  for (const [name, Constructor] of [
    ["RTCSessionDescription", RTCSessionDescription],
    ["RTCIceCandidate", RTCIceCandidate],
    ["RTCDataChannel", RTCDataChannel],
    ["RTCPeerConnection", RTCPeerConnection],
  ]) {
    h.mark(Constructor, name);
    h.define(g, name, Constructor, { enumerable: true });
  }
}

function webapiDefineCustomElements(g, h) {
  if (typeof g.customElements === "object" && g.customElements) {
    return;
  }

  const registry = Object.create(null);
  const names = new Map();

  const customElements = {
    define(name, definition) {
      const key = String(name);
      if (!/^[a-z][a-z0-9._]*-[a-z0-9._-]*$/.test(key)) {
        throw new SyntaxError(
          "Failed to execute 'define' on 'CustomElementRegistry': \"" +
            key +
            '" is not a valid custom element name'
        );
      }
      registry[key] = definition;
      names.set(definition, key);
    },
    get(name) {
      return registry[String(name)];
    },
    getName(definition) {
      return names.get(definition) || null;
    },
    whenDefined(name) {
      return Promise.resolve(registry[String(name)]);
    },
    upgrade() {},
  };

  h.mark(customElements.define, "define");
  h.mark(customElements.get, "get");
  h.mark(customElements.getName, "getName");
  h.mark(customElements.whenDefined, "whenDefined");
  h.mark(customElements.upgrade, "upgrade");
  h.tag(customElements, "CustomElementRegistry");
  h.define(g, "customElements", customElements, { enumerable: true });
}

function webapiDefineMisc(g, h, isChrome) {
  if (typeof g.CSS !== "object" || !g.CSS) {
    const CSS = {
      supports(property, value) {
        const name = String(property);
        if (value === undefined) {
          return /^[-a-z]+$/.test(name);
        }
        return /^[-a-z]+$/.test(name) && String(value).length > 0;
      },
      escape(value) {
        const text = String(value);
        let output = "";
        for (let index = 0; index < text.length; index++) {
          const code = text.charCodeAt(index);
          const character = text.charAt(index);
          if (
            (code >= 48 && code <= 57) ||
            (code >= 65 && code <= 90) ||
            (code >= 97 && code <= 122) ||
            character === "-" ||
            character === "_"
          ) {
            output += character;
          } else if (code < 32 || code > 126) {
            output += "\\" + code.toString(16) + " ";
          } else {
            output += "\\" + character;
          }
        }
        return output;
      },
      px(value) {
        return String(Number(value)) + "px";
      },
      number(value) {
        return String(Number(value));
      },
      unit(value, unit) {
        return String(Number(value)) + String(unit);
      },
    };

    h.mark(CSS.supports, "supports");
    h.mark(CSS.escape, "escape");
    h.mark(CSS.px, "px");
    h.mark(CSS.number, "number");
    h.mark(CSS.unit, "unit");
    h.tag(CSS, "CSS");
    h.define(g, "CSS", CSS, { enumerable: true });
  }

  if (!g.visualViewport) {
    const visualViewport = {
      width: g.innerWidth,
      height: g.innerHeight,
      offsetLeft: 0,
      offsetTop: 0,
      pageLeft: 0,
      pageTop: 0,
      scale: 1,
      onresize: null,
      onscroll: null,
    };

    for (const key of ["addEventListener", "removeEventListener"]) {
      const listener = h.mark(() => {}, key);
      h.define(visualViewport, key, listener, { enumerable: true });
    }

    h.tag(visualViewport, "VisualViewport");
    h.windowAccessors({
      get visualViewport() {
        return visualViewport;
      },
    });
  }

  if (isChrome && !g.navigation) {
    const entry = {
      url: g.location.href,
      key: "entry-0",
      id: "0",
      index: 0,
      sameDocument: true,
    };

    entry.getState = h.mark(() => {
      return null;
    }, "getState");
    h.tag(entry, "NavigationHistoryEntry");

    const navigation = {
      currentEntry: entry,
      transition: null,
      activation: { navigationType: "replace", from: null, entry },
      canGoBack: false,
      canGoForward: false,
      entries() {
        return [entry];
      },
      navigate() {
        return Promise.resolve({
          committed: Promise.resolve(entry),
          finished: Promise.resolve(entry),
        });
      },
      reload() {
        return Promise.resolve();
      },
      traverseTo() {
        return Promise.resolve({
          committed: Promise.resolve(entry),
          finished: Promise.resolve(entry),
        });
      },
      updateCurrentEntry() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {
        return true;
      },
    };

    for (const name of [
      "entries",
      "navigate",
      "reload",
      "traverseTo",
      "updateCurrentEntry",
      "addEventListener",
      "removeEventListener",
      "dispatchEvent",
    ]) {
      h.mark(navigation[name], name);
    }
    h.tag(navigation, "Navigation");
    h.windowAccessors({
      get navigation() {
        return navigation;
      },
    });
  }

  if (isChrome && !g.scheduler) {
    const scheduler = {
      postTask(callback) {
        return Promise.resolve(
          typeof callback === "function" ? callback() : undefined
        );
      },
      yield() {
        return Promise.resolve();
      },
      currentTaskSignal: null,
    };

    for (const name of ["postTask", "yield"]) {
      h.mark(scheduler[name], name);
    }
    h.tag(scheduler, "Scheduler");
    h.windowAccessors({
      get scheduler() {
        return scheduler;
      },
    });
  }
}
