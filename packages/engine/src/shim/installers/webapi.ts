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
    webapiDefineNotification,
    webapiDefineRtcState,
    webapiDefineRtc,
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

  const rectState = new WeakMap<object, DomRectValue>();

  function rectOf(rect: object) {
    const state = rectState.get(rect);

    if (!state) {
      throw new TypeError("Illegal invocation");
    }

    return state;
  }

  function initialize(
    rect: object,
    x: unknown,
    y: unknown,
    width: unknown,
    height: unknown
  ) {
    rectState.set(rect, {
      x: Number(x) || 0,
      y: Number(y) || 0,
      width: Number(width) || 0,
      height: Number(height) || 0,
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
    });
  }

  function rectAccessors(prototype: object) {
    h.accessors(prototype, {
      get x() {
        return rectOf(this).x;
      },
      get y() {
        return rectOf(this).y;
      },
      get width() {
        return rectOf(this).width;
      },
      get height() {
        return rectOf(this).height;
      },
      get top() {
        return rectOf(this).y;
      },
      get right() {
        const state = rectOf(this);
        return state.x + state.width;
      },
      get bottom() {
        const state = rectOf(this);
        return state.y + state.height;
      },
      get left() {
        return rectOf(this).x;
      },
    });
    h.methods(prototype, {
      toJSON(this: object) {
        const state = rectOf(this);
        return {
          x: state.x,
          y: state.y,
          width: state.width,
          height: state.height,
          top: state.y,
          right: state.x + state.width,
          bottom: state.y + state.height,
          left: state.x,
        };
      },
    });
    h.tag(prototype, "DOMRect");
  }

  function DOMRectReadOnly(
    this: object,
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
      const created = Object.create(DOMRectReadOnly.prototype);
      initialize(created, source.x, source.y, source.width, source.height);
      return created;
    }, "fromRect"),
    { writable: true, enumerable: true, configurable: true }
  );
  h.mark(DOMRectReadOnly, "DOMRectReadOnly");

  function DOMRect(
    this: object,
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
  h.accessors(DOMRect.prototype, {
    get x() {
      return rectOf(this).x;
    },
    set x(value: unknown) {
      rectOf(this).x = Number(value) || 0;
    },
    get y() {
      return rectOf(this).y;
    },
    set y(value: unknown) {
      rectOf(this).y = Number(value) || 0;
    },
    get width() {
      return rectOf(this).width;
    },
    set width(value: unknown) {
      rectOf(this).width = Number(value) || 0;
    },
    get height() {
      return rectOf(this).height;
    },
    set height(value: unknown) {
      rectOf(this).height = Number(value) || 0;
    },
  });
  h.tag(DOMRect.prototype, "DOMRect");
  h.mark(DOMRect, "DOMRect");

  h.define(g, "DOMRectReadOnly", DOMRectReadOnly, { enumerable: true });
  h.define(g, "DOMRect", DOMRect, { enumerable: true });
}

function webapiDefineChannels(g: GuestGlobal, h: HelperBag) {
  // SAFETY: EventTarget is installed by the events shim before this helper.
  const EventTarget = g.EventTarget as GuestClass;

  if (typeof g.MessageChannel !== "function") {
    const portState = new WeakMap<object, PortState>();
    const channelState = new WeakMap<object, MessageChannelValue>();

    function channelOf(channel: object) {
      const state = channelState.get(channel);

      if (!state) {
        throw new TypeError("Illegal invocation");
      }

      return state;
    }

    function MessagePort(this: object) {
      if (!new.target) {
        throw new TypeError(
          "Failed to construct 'MessagePort': Please use the 'new' operator."
        );
      }
      portState.set(this, { started: false, closed: false });
    }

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

    function MessageChannel(this: object) {
      if (!new.target) {
        throw new TypeError(
          "Failed to construct 'MessageChannel': Please use the 'new' operator."
        );
      }
      const port1 = Object.create(MessagePort.prototype);
      const port2 = Object.create(MessagePort.prototype);
      channelState.set(this, { port1, port2 });
      portState.set(port1, { started: false, closed: false });
      portState.set(port2, { started: false, closed: false });
    }

    h.define(MessageChannel.prototype, "constructor", MessageChannel, {
      writable: true,
      enumerable: false,
      configurable: true,
    });
    h.accessors(MessageChannel.prototype, {
      get port1() {
        return channelOf(this).port1;
      },
      get port2() {
        return channelOf(this).port2;
      },
    });
    h.tag(MessageChannel.prototype, "MessageChannel");
    h.mark(MessageChannel, "MessageChannel");
    h.define(g, "MessagePort", MessagePort, { enumerable: true });
    h.define(g, "MessageChannel", MessageChannel, { enumerable: true });
  }

  if (typeof g.BroadcastChannel !== "function") {
    const broadcastState = new WeakMap<object, BroadcastChannelValue>();

    function broadcastOf(channel: object) {
      const state = broadcastState.get(channel);

      if (!state) {
        throw new TypeError("Illegal invocation");
      }

      return state;
    }

    function BroadcastChannel(this: object, name: unknown) {
      if (!new.target) {
        throw new TypeError(
          "Failed to construct 'BroadcastChannel': Please use the 'new' operator."
        );
      }
      broadcastState.set(this, {
        name: String(name),
        onmessage: null,
        onmessageerror: null,
      });
    }

    BroadcastChannel.prototype = Object.create(EventTarget.prototype);
    h.define(BroadcastChannel.prototype, "constructor", BroadcastChannel, {
      writable: true,
      enumerable: false,
      configurable: true,
    });
    h.accessors(BroadcastChannel.prototype, {
      get name() {
        return broadcastOf(this).name;
      },
      get onmessage() {
        return broadcastOf(this).onmessage;
      },
      set onmessage(value: unknown) {
        broadcastOf(this).onmessage = value;
      },
      get onmessageerror() {
        return broadcastOf(this).onmessageerror;
      },
      set onmessageerror(value: unknown) {
        broadcastOf(this).onmessageerror = value;
      },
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

function webapiDefineNotification(g: GuestGlobal, h: HelperBag) {
  if (typeof g.Notification !== "function") {
    const notificationState = new WeakMap<object, NotificationValue>();

    function notificationOf(item: object) {
      const state = notificationState.get(item);

      if (!state) {
        throw new TypeError("Illegal invocation");
      }

      return state;
    }

    function Notification(
      this: object,
      title: unknown,
      options?: NotificationInit
    ) {
      if (!new.target) {
        throw new TypeError(
          "Failed to construct 'Notification': Please use the 'new' operator."
        );
      }
      notificationState.set(this, {
        title: String(title),
        body: options && options.body ? String(options.body) : "",
        icon: options && options.icon ? String(options.icon) : "",
        tag: options && options.tag ? String(options.tag) : "",
      });
    }

    h.accessors(Notification.prototype, {
      get title() {
        return notificationOf(this).title;
      },
      get body() {
        return notificationOf(this).body;
      },
      get icon() {
        return notificationOf(this).icon;
      },
      get tag() {
        return notificationOf(this).tag;
      },
    });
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
}

function webapiDefineRtcState() {
  const sessionDescriptionState = new WeakMap<
    object,
    RTCSessionDescriptionValue
  >();
  const iceCandidateState = new WeakMap<object, RTCIceCandidateValue>();
  const dataChannelState = new WeakMap<object, RTCDataChannelValue>();
  const peerConnectionState = new WeakMap<object, RTCPeerConnectionValue>();

  function sessionOf(value: object) {
    const state = sessionDescriptionState.get(value);

    if (!state) {
      throw new TypeError("Illegal invocation");
    }

    return state;
  }

  function candidateOf(value: object) {
    const state = iceCandidateState.get(value);

    if (!state) {
      throw new TypeError("Illegal invocation");
    }

    return state;
  }

  function dataChannelOf(value: object) {
    const state = dataChannelState.get(value);

    if (!state) {
      throw new TypeError("Illegal invocation");
    }

    return state;
  }

  function peerConnectionOf(value: object) {
    const state = peerConnectionState.get(value);

    if (!state) {
      throw new TypeError("Illegal invocation");
    }

    return state;
  }

  return {
    sessionDescriptionState,
    iceCandidateState,
    dataChannelState,
    peerConnectionState,
    sessionOf,
    candidateOf,
    dataChannelOf,
    peerConnectionOf,
  };
}

function webapiDefineRtc(g: GuestGlobal, h: HelperBag) {
  if (typeof g.RTCSessionDescription === "function") {
    return;
  }
  const {
    sessionDescriptionState,
    iceCandidateState,
    dataChannelState,
    peerConnectionState,
    sessionOf,
    candidateOf,
    dataChannelOf,
    peerConnectionOf,
  } = webapiDefineRtcState();

  function RTCSessionDescription(
    this: object,
    init?: RTCSessionDescriptionInit
  ) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'RTCSessionDescription': Please use the 'new' operator."
      );
    }
    sessionDescriptionState.set(this, {
      type: init && init.type ? String(init.type) : "",
      sdp: init && init.sdp ? String(init.sdp) : "",
    });
  }

  h.accessors(RTCSessionDescription.prototype, {
    get type() {
      return sessionOf(this).type;
    },
    get sdp() {
      return sessionOf(this).sdp;
    },
  });
  h.tag(RTCSessionDescription.prototype, "RTCSessionDescription");

  function RTCIceCandidate(this: object, init?: RTCIceCandidateInit) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'RTCIceCandidate': Please use the 'new' operator."
      );
    }
    iceCandidateState.set(this, {
      candidate: init && init.candidate ? String(init.candidate) : "",
      sdpMid: init && init.sdpMid ? String(init.sdpMid) : null,
      sdpMLineIndex:
        init && init.sdpMLineIndex !== undefined
          ? Number(init.sdpMLineIndex)
          : null,
    });
  }

  h.accessors(RTCIceCandidate.prototype, {
    get candidate() {
      return candidateOf(this).candidate;
    },
    get sdpMid() {
      return candidateOf(this).sdpMid;
    },
    get sdpMLineIndex() {
      return candidateOf(this).sdpMLineIndex;
    },
  });
  h.tag(RTCIceCandidate.prototype, "RTCIceCandidate");

  function RTCDataChannel(this: object) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'RTCDataChannel': Please use the 'new' operator."
      );
    }
    dataChannelState.set(this, {
      label: "",
      readyState: "connecting",
      binaryType: "blob",
      onmessage: null,
    });
  }

  h.accessors(RTCDataChannel.prototype, {
    get label() {
      return dataChannelOf(this).label;
    },
    get readyState() {
      return dataChannelOf(this).readyState;
    },
    get binaryType() {
      return dataChannelOf(this).binaryType;
    },
    set binaryType(value: unknown) {
      dataChannelOf(this).binaryType = String(value);
    },
    get onmessage() {
      return dataChannelOf(this).onmessage;
    },
    set onmessage(value: unknown) {
      dataChannelOf(this).onmessage = value;
    },
  });
  h.methods(RTCDataChannel.prototype, {
    send() {},
    close(this: object) {
      dataChannelOf(this).readyState = "closed";
    },
  });
  h.tag(RTCDataChannel.prototype, "RTCDataChannel");

  function RTCPeerConnection(this: object, configuration: unknown) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'RTCPeerConnection': Please use the 'new' operator."
      );
    }
    void configuration;
    peerConnectionState.set(this, {
      localDescription: null,
      remoteDescription: null,
      signalingState: "stable",
      iceConnectionState: "new",
      iceGatheringState: "new",
      connectionState: "new",
      onicecandidate: null,
      ondatachannel: null,
    });
  }

  h.accessors(RTCPeerConnection.prototype, {
    get localDescription() {
      return peerConnectionOf(this).localDescription;
    },
    get remoteDescription() {
      return peerConnectionOf(this).remoteDescription;
    },
    get signalingState() {
      return peerConnectionOf(this).signalingState;
    },
    get iceConnectionState() {
      return peerConnectionOf(this).iceConnectionState;
    },
    get iceGatheringState() {
      return peerConnectionOf(this).iceGatheringState;
    },
    get connectionState() {
      return peerConnectionOf(this).connectionState;
    },
    get onicecandidate() {
      return peerConnectionOf(this).onicecandidate;
    },
    set onicecandidate(value: unknown) {
      peerConnectionOf(this).onicecandidate = value;
    },
    get ondatachannel() {
      return peerConnectionOf(this).ondatachannel;
    },
    set ondatachannel(value: unknown) {
      peerConnectionOf(this).ondatachannel = value;
    },
  });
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
    setLocalDescription(this: object, description: unknown) {
      peerConnectionOf(this).localDescription = description || null;
      return Promise.resolve();
    },
    setRemoteDescription(this: object, description: unknown) {
      peerConnectionOf(this).remoteDescription = description || null;
      return Promise.resolve();
    },
    addIceCandidate() {
      return Promise.resolve();
    },
    createDataChannel(this: object, label: unknown) {
      void peerConnectionOf(this);
      // SAFETY: RTCDataChannel is the constructor function declared above.
      const channel = new (RTCDataChannel as GuestClass)();
      dataChannelOf(channel).label = String(label);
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
    close(this: object) {
      const state = peerConnectionOf(this);
      state.connectionState = "closed";
      state.signalingState = "closed";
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

function webapiDefineRealtime(g: GuestGlobal, h: HelperBag) {
  webapiDefineNotification(g, h);
  webapiDefineRtc(g, h);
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
