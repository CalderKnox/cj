import type { GuestGlobal, GuestValue, HelperBag } from "./types.js";

interface CoreConfig {
  readonly window: { name: string };
  readonly screen: {
    readonly devicePixelRatio: number;
    readonly innerWidth: number;
    readonly innerHeight: number;
    readonly width: number;
    readonly height: number;
  };
  readonly location: { readonly protocol: string; readonly origin: string };
}

/**
 * 基础全局：window/self/top/parent/frames 身份、Window 原型、窗口尺寸、
 * 基础 codec（Date / Math.random / base64 / URL / TextEncoder）。
 *
 * 该函数只会被 `toString()` 后注入 guest realm，绝不在宿主执行。
 */
export function installCore(g: GuestGlobal, config: CoreConfig, h: HelperBag) {
  h.installDateShim();
  h.installRandom();
  h.installBase64();
  h.installUrl();
  h.installTextCodec();

  const windowProto: object = Object.create(Object.prototype);
  let linked = true;

  try {
    Object.setPrototypeOf(g, windowProto);
  } catch (error) {
    linked = false;
    void error;
  }

  function Window() {
    throw new TypeError("Illegal constructor");
  }

  Window.prototype = linked ? windowProto : g;
  h.define(Window.prototype, "constructor", Window, {
    writable: true,
    enumerable: false,
    configurable: true,
  });
  h.tag(Window.prototype, "Window");

  // QuickJS 给全局对象自带 own Symbol.toStringTag = "global"；浏览器里
  // window 的 tag 来自 Window.prototype。删除 own tag 后仍然通过原型
  // 返回 [object Window]，同时不再留下引擎特有的自有符号。
  try {
    delete g[Symbol.toStringTag];
  } catch (error) {
    void error;
  }

  h.mark(Window, "Window");
  h.windowProto = Window.prototype;

  // vm 的 global proxy 会把 `.constructor` 解析到宿主 realm（经典逃逸面）。
  // 用 own data property 固定到 guest Window，使 `window.constructor` 与
  // 真实浏览器一致，也切断 `this.constructor.constructor` 的宿主路径。
  try {
    if (g.constructor !== Window) {
      Object.defineProperty(g, "constructor", {
        value: Window,
        writable: true,
        enumerable: false,
        configurable: true,
      });
    }
  } catch (error) {
    void error;
  }

  h.define(g, "window", g, { enumerable: true });
  h.define(g, "self", g, { enumerable: true });
  h.define(g, "top", g, { enumerable: true });
  h.define(g, "parent", g, { enumerable: true });
  h.define(g, "frames", g, { enumerable: true });
  h.define(g, "Window", Window, { enumerable: true });

  h.accessors(
    Window.prototype,
    {
      get closed() {
        return false;
      },
      get opener() {
        return null;
      },
      get name() {
        return config.window.name;
      },
      set name(value: GuestValue) {
        config.window.name = String(value);
      },
      get length() {
        return 0;
      },
      get frameElement() {
        return null;
      },
      get devicePixelRatio() {
        return config.screen.devicePixelRatio;
      },
      get innerWidth() {
        return config.screen.innerWidth;
      },
      get innerHeight() {
        return config.screen.innerHeight;
      },
      get outerWidth() {
        return config.screen.width;
      },
      get outerHeight() {
        return config.screen.height;
      },
      get screenX() {
        return 0;
      },
      get screenY() {
        return 0;
      },
      get screenLeft() {
        return 0;
      },
      get screenTop() {
        return 0;
      },
      get scrollX() {
        return 0;
      },
      get scrollY() {
        return 0;
      },
      get pageXOffset() {
        return 0;
      },
      get pageYOffset() {
        return 0;
      },
      get isSecureContext() {
        return config.location.protocol === "https:";
      },
      get crossOriginIsolated() {
        return false;
      },
      get originAgentCluster() {
        return false;
      },
      get origin() {
        return config.location.origin;
      },
      get clientInformation() {
        return g.navigator;
      },
    },
    { enumerable: true }
  );

  function emptyStyle() {
    const style = {
      getPropertyValue(name: GuestValue) {
        void name;
        return "";
      },
      getPropertyPriority(name: GuestValue) {
        void name;
        return "";
      },
      setProperty(name: GuestValue, value: GuestValue) {
        void name;
        void value;
      },
      removeProperty(name: GuestValue) {
        void name;
        return "";
      },
      item(index: GuestValue) {
        void index;
        return "";
      },
    };

    h.define(style, "length", 0, {
      writable: false,
      enumerable: false,
      configurable: true,
    });
    h.define(style, "cssText", "", {
      writable: true,
      enumerable: false,
      configurable: true,
    });

    for (const [key, value] of Object.entries(style)) {
      if (typeof value === "function") {
        h.mark(value, key);
      }
    }

    return style;
  }

  h.operations(
    g,
    {
      alert() {},
      confirm() {
        return false;
      },
      prompt() {
        return null;
      },
      focus() {},
      blur() {},
      close() {},
      stop() {},
      print() {},
      scroll() {},
      scrollTo() {},
      scrollBy() {},
      open() {
        return null;
      },
      postMessage() {},
      getSelection() {
        return null;
      },
      getComputedStyle() {
        return emptyStyle();
      },
      matchMedia(query: GuestValue) {
        const list = {
          matches: false,
          media: String(query),
          onchange: null,
          addListener() {},
          removeListener() {},
          addEventListener() {},
          removeEventListener() {},
          dispatchEvent() {
            return true;
          },
        };

        for (const [key, value] of Object.entries(list)) {
          if (typeof value === "function") {
            h.mark(value, key);
          }
        }

        h.tag(list, "MediaQueryList");

        return list;
      },
    },
    { enumerable: true }
  );
}
