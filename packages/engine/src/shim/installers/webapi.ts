/* oxlint-disable anti-slop/no-object-parameters, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-unsafe-type-assertion -- guest Web API shims intentionally model arbitrary browser realm values */
import type { JsonObject } from "../../hash.js";
import type {
  GuestClass,
  GuestGlobal,
  GuestInstallerSpec,
  GuestSourceFunction,
  HelperBag,
} from "./types.js";
import {
  webapiDefineAudioContext,
  webapiDefineMediaSource,
  webapiDefineMediaStreams,
} from "./webapi-media.js";

export const webapiInstaller: GuestInstallerSpec = Object.freeze({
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
interface DomRectValue {
  x: number;
  y: number;
  width: number;
  height: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

interface PortState {
  started: boolean;
  closed: boolean;
}

interface MessageChannelValue {
  port1: object;
  port2: object;
}

interface BroadcastChannelValue {
  name: string;
  onmessage: unknown;
  onmessageerror: unknown;
}

interface NotificationValue {
  title: string;
  body: string;
  icon: string;
  tag: string;
}

interface NotificationInit {
  readonly body?: unknown;
  readonly icon?: unknown;
  readonly tag?: unknown;
}

interface RTCSessionDescriptionValue {
  type: string;
  sdp: string;
}

interface RTCSessionDescriptionInit {
  readonly type?: unknown;
  readonly sdp?: unknown;
}

interface RTCIceCandidateValue {
  candidate: string;
  sdpMid: string | null;
  sdpMLineIndex: number | null;
}

interface RTCIceCandidateInit {
  readonly candidate?: unknown;
  readonly sdpMid?: unknown;
  readonly sdpMLineIndex?: unknown;
}

interface RTCDataChannelValue {
  label: string;
  readyState: string;
  binaryType: string;
  onmessage: unknown;
}

interface RTCPeerConnectionValue {
  localDescription: unknown;
  remoteDescription: unknown;
  signalingState: string;
  iceConnectionState: string;
  iceGatheringState: string;
  connectionState: string;
  onicecandidate: unknown;
  ondatachannel: unknown;
}

interface NavigationEntryValue {
  url: unknown;
  key: string;
  id: string;
  index: number;
  sameDocument: boolean;
  getState: () => unknown;
}

interface NavigationValue {
  readonly currentEntry: NavigationEntryValue;
  readonly transition: null;
  readonly activation: {
    readonly navigationType: string;
    readonly from: null;
    readonly entry: NavigationEntryValue;
  };
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly entries: () => NavigationEntryValue[];
  readonly navigate: () => Promise<object>;
  readonly reload: () => Promise<void>;
  readonly traverseTo: () => Promise<object>;
  readonly updateCurrentEntry: () => void;
  readonly addEventListener: () => void;
  readonly removeEventListener: () => void;
  readonly dispatchEvent: () => boolean;
}

interface SchedulerValue {
  readonly postTask: (callback: unknown) => Promise<unknown>;
  readonly yield: () => Promise<void>;
  readonly currentTaskSignal: null;
}

interface WebApiHelpers {
  readonly webapiDefineMediaStreams: (g: GuestGlobal, h: HelperBag) => void;
  readonly webapiDefineAudioContext: (g: GuestGlobal, h: HelperBag) => void;
  readonly webapiDefineMediaSource: (g: GuestGlobal, h: HelperBag) => void;
}

function installWebApi(
  g: GuestGlobal,
  config: JsonObject,
  h: HelperBag,
  helpers: WebApiHelpers
) {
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

function webapiDefineDomRect(g: GuestGlobal, h: HelperBag) {
  if (typeof g.DOMRect === "function") {
    return;
  }

  function initialize(
    rect: DomRectValue,
    x: unknown,
    y: unknown,
    width: unknown,
    height: unknown
  ) {
    rect.x = Number(x) || 0;
    rect.y = Number(y) || 0;
    rect.width = Number(width) || 0;
    rect.height = Number(height) || 0;
  }

  function rectAccessors(prototype: object) {
    const accessorSource: Record<string, unknown> & ThisType<DomRectValue> = {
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
    };

    h.accessors(prototype, accessorSource);
    h.methods(prototype, {
      toJSON(this: DomRectValue) {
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

  function DOMRectReadOnly(
    this: DomRectValue,
    x: unknown,
    y: unknown,
    width: unknown,
    height: unknown
  ) {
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
    h.mark((rect: unknown) => {
      // SAFETY: fromRect accepts an arbitrary JS object and reads optional fields.
      const source =
        rect && typeof rect === "object" ? (rect as Partial<DomRectValue>) : {};
      // SAFETY: the prototype defines the initialized DomRect data fields.
      const created = Object.create(DOMRectReadOnly.prototype) as DomRectValue;
      initialize(created, source.x, source.y, source.width, source.height);
      return created;
    }, "fromRect"),
    { writable: true, enumerable: true, configurable: true }
  );
  h.mark(DOMRectReadOnly, "DOMRectReadOnly");

  function DOMRect(
    this: DomRectValue,
    x: unknown,
    y: unknown,
    width: unknown,
    height: unknown
  ) {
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

function webapiDefineChannels(g: GuestGlobal, h: HelperBag) {
  if (typeof g.MessageChannel !== "function") {
    const portState = new WeakMap<object, PortState>();

    function MessagePort(this: object) {
      if (!new.target) {
        throw new TypeError(
          "Failed to construct 'MessagePort': Please use the 'new' operator."
        );
      }
      portState.set(this, { started: false, closed: false });
    }

    // SAFETY: EventTarget is installed by the events shim before this helper.
    const EventTarget = g.EventTarget as GuestClass;
    MessagePort.prototype = Object.create(EventTarget.prototype);
    h.define(MessagePort.prototype, "constructor", MessagePort, {
      writable: true,
      enumerable: false,
      configurable: true,
    });
    h.methods(MessagePort.prototype, {
      postMessage() {},
      start(this: object) {
        const state = portState.get(this);

        if (state) {
          state.started = true;
        }
      },
      close(this: object) {
        const state = portState.get(this);

        if (state) {
          state.closed = true;
        }
      },
    });
    h.tag(MessagePort.prototype, "MessagePort");
    h.mark(MessagePort, "MessagePort");

    function MessageChannel(this: MessageChannelValue) {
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
    function BroadcastChannel(this: BroadcastChannelValue, name: unknown) {
      if (!new.target) {
        throw new TypeError(
          "Failed to construct 'BroadcastChannel': Please use the 'new' operator."
        );
      }
      this.name = String(name);
      this.onmessage = null;
      this.onmessageerror = null;
    }

    BroadcastChannel.prototype = Object.create(EventTarget.prototype);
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

function webapiDefineRealtime(g: GuestGlobal, h: HelperBag) {
  if (typeof g.Notification !== "function") {
    function Notification(
      this: NotificationValue,
      title: unknown,
      options?: NotificationInit
    ) {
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

  function RTCSessionDescription(
    this: RTCSessionDescriptionValue,
    init?: RTCSessionDescriptionInit
  ) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'RTCSessionDescription': Please use the 'new' operator."
      );
    }
    this.type = init && init.type ? String(init.type) : "";
    this.sdp = init && init.sdp ? String(init.sdp) : "";
  }

  h.tag(RTCSessionDescription.prototype, "RTCSessionDescription");

  function RTCIceCandidate(
    this: RTCIceCandidateValue,
    init?: RTCIceCandidateInit
  ) {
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

  function RTCDataChannel(this: RTCDataChannelValue) {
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
    close(this: RTCDataChannelValue) {
      this.readyState = "closed";
    },
  });
  h.tag(RTCDataChannel.prototype, "RTCDataChannel");

  function RTCPeerConnection(
    this: RTCPeerConnectionValue,
    configuration: unknown
  ) {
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
    setLocalDescription(this: RTCPeerConnectionValue, description: unknown) {
      this.localDescription = description || null;
      return Promise.resolve();
    },
    setRemoteDescription(this: RTCPeerConnectionValue, description: unknown) {
      this.remoteDescription = description || null;
      return Promise.resolve();
    },
    addIceCandidate() {
      return Promise.resolve();
    },
    createDataChannel(this: RTCPeerConnectionValue, label: unknown) {
      // SAFETY: both casts are the documented constructor and instance surfaces.
      const channel =
        new (RTCDataChannel as GuestClass)() as RTCDataChannelValue;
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
    close(this: RTCPeerConnectionValue) {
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

  const constructors: readonly (readonly [string, GuestClass])[] = [
    // SAFETY: each function declaration has the constructor surface above.
    ["RTCSessionDescription", RTCSessionDescription as GuestClass],
    // SAFETY: each function declaration has the constructor surface above.
    ["RTCIceCandidate", RTCIceCandidate as GuestClass],
    // SAFETY: each function declaration has the constructor surface above.
    ["RTCDataChannel", RTCDataChannel as GuestClass],
    // SAFETY: each function declaration has the constructor surface above.
    ["RTCPeerConnection", RTCPeerConnection as GuestClass],
  ];

  for (const [name, Constructor] of constructors) {
    h.mark(Constructor, name);
    h.define(g, name, Constructor, { enumerable: true });
  }
}

function webapiDefineCustomElements(g: GuestGlobal, h: HelperBag) {
  if (typeof g.customElements === "object" && g.customElements) {
    return;
  }

  const registry: Record<string, unknown> = Object.create(null);
  const names = new Map<unknown, string>();

  const customElements = {
    define(name: unknown, definition: unknown) {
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
    get(name: unknown) {
      return registry[String(name)];
    },
    getName(definition: unknown) {
      return names.get(definition) || null;
    },
    whenDefined(name: unknown) {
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

function webapiDefineMisc(g: GuestGlobal, h: HelperBag, isChrome: boolean) {
  function cssEscape(value: unknown) {
    const text = String(value);
    let output = "";

    for (let index = 0; index < text.length; index++) {
      output += cssEscapeChar(
        text.charCodeAt(index),
        text.charAt(index),
        index,
        text
      );
    }

    return output;
  }

  function cssEscapeChar(
    code: number,
    character: string,
    index: number,
    text: string
  ) {
    const isDigit = code >= 48 && code <= 57;
    const isLetter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    const isControl = (code >= 0x01 && code <= 0x1f) || code === 0x7f;

    if (code === 0) return "\uFFFD";
    if (index === 0 && character === "-" && text.length === 1) return "\\-";
    if (
      isControl ||
      (index === 0 && isDigit) ||
      (index === 1 && isDigit && text.charAt(0) === "-")
    ) {
      return "\\" + code.toString(16) + " ";
    }
    if (
      code >= 0x80 ||
      character === "-" ||
      character === "_" ||
      isDigit ||
      isLetter
    ) {
      return character;
    }
    return "\\" + character;
  }

  if (typeof g.CSS !== "object" || !g.CSS) {
    const CSS = {
      supports(property: unknown, value: unknown) {
        const name = String(property);
        if (value === undefined) {
          return /^[-a-z]+$/.test(name);
        }
        return /^[-a-z]+$/.test(name) && String(value).length > 0;
      },
      escape(value: unknown) {
        return cssEscape(value);
      },
      px(value: unknown) {
        return String(Number(value)) + "px";
      },
      number(value: unknown) {
        return String(Number(value));
      },
      unit(value: unknown, unit: unknown) {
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
    const location = g.location;
    const href =
      location && typeof location === "object"
        ? Reflect.get(location, "href")
        : "";
    const entry: NavigationEntryValue = {
      url: href,
      key: "entry-0",
      id: "0",
      index: 0,
      sameDocument: true,
      getState: h.mark(() => null, "getState"),
    };
    h.tag(entry, "NavigationHistoryEntry");

    const navigation: NavigationValue = {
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

    const navigationMethods: readonly (readonly [
      string,
      GuestSourceFunction,
    ])[] = [
      ["entries", navigation.entries],
      ["navigate", navigation.navigate],
      ["reload", navigation.reload],
      ["traverseTo", navigation.traverseTo],
      ["updateCurrentEntry", navigation.updateCurrentEntry],
      ["addEventListener", navigation.addEventListener],
      ["removeEventListener", navigation.removeEventListener],
      ["dispatchEvent", navigation.dispatchEvent],
    ];

    for (const [name, method] of navigationMethods) {
      h.mark(method, name);
    }
    h.tag(navigation, "Navigation");
    h.windowAccessors({
      get navigation() {
        return navigation;
      },
    });
  }

  if (isChrome && !g.scheduler) {
    const scheduler: SchedulerValue = {
      postTask(callback: unknown) {
        if (typeof callback !== "function") {
          return Promise.reject(
            new TypeError(
              "Failed to execute 'postTask': callback must be a function."
            )
          );
        }

        try {
          return Promise.resolve(callback());
        } catch (error) {
          return Promise.reject(error);
        }
      },
      yield() {
        return Promise.resolve();
      },
      currentTaskSignal: null,
    };

    h.mark(scheduler.postTask, "postTask");
    h.mark(scheduler.yield, "yield");
    h.tag(scheduler, "Scheduler");
    h.windowAccessors({
      get scheduler() {
        return scheduler;
      },
    });
  }
}
