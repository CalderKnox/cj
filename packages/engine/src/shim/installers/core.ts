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
interface CoreHelpers {
  readonly coreEmptyStyle: (h: HelperBag) => object;
  readonly coreMatchMediaList: (h: HelperBag, query: GuestValue) => object;
}

export const coreInstaller = Object.freeze({
  main: installCore,
  helpers: [coreEmptyStyle, coreMatchMediaList],
});

/** 安装 window/self 身份、Window 原型、基础 codec 与窗口操作。 */
export function installCore(
  g: GuestGlobal,
  config: CoreConfig,
  h: HelperBag,
  helpers: CoreHelpers
) {
  /* oxlint-disable anti-slop/no-object-parameters, anti-slop/no-unknown-parameters -- guest bootstrap descriptors are internal invariants, not host input */
  function verifyProductionDescriptor(
    target: object,
    key: PropertyKey,
    value: unknown,
    label: string,
    writable = true
  ) {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    if (
      !descriptor ||
      !("value" in descriptor) ||
      descriptor.value !== value ||
      descriptor.writable !== writable ||
      descriptor.enumerable !== false ||
      descriptor.configurable !== true
    ) {
      throw new Error(`core bootstrap failed: ${label} postcondition`);
    }
  }
  /* oxlint-enable anti-slop/no-object-parameters, anti-slop/no-unknown-parameters */

  h.installDateShim();
  h.installRandom();
  h.installBase64();
  h.installUrl();
  h.installTextCodec();

  const windowProto: object = Object.create(Object.prototype);

  try {
    Object.setPrototypeOf(g, windowProto);
  } catch (error) {
    throw new Error(
      "core bootstrap failed: setPrototypeOf(globalThis, Window.prototype)",
      { cause: error }
    );
  }

  if (Object.getPrototypeOf(g) !== windowProto) {
    throw new Error("core bootstrap failed: Window.prototype linkage");
  }

  function Window() {
    throw new TypeError("Illegal constructor");
  }

  Window.prototype = windowProto;
  h.define(Window.prototype, "constructor", Window, {
    writable: true,
    enumerable: false,
    configurable: true,
  });
  verifyProductionDescriptor(
    Window.prototype,
    "constructor",
    Window,
    "Window.prototype.constructor"
  );
  h.tag(Window.prototype, "Window");
  verifyProductionDescriptor(
    Window.prototype,
    Symbol.toStringTag,
    "Window",
    "Window.prototype[Symbol.toStringTag]",
    false
  );

  // QuickJS 给全局对象自带 own Symbol.toStringTag = "global"；浏览器里
  // window 的 tag 来自 Window.prototype。删除 own tag 后仍然通过原型
  // 返回 [object Window]，同时不再留下引擎特有的自有符号。
  try {
    delete g[Symbol.toStringTag];
  } catch {
    // A failed delete is tolerated only when the property is already absent.
  }
  if (Object.getOwnPropertyDescriptor(g, Symbol.toStringTag) !== undefined) {
    throw new Error(
      "core bootstrap failed: remove globalThis[Symbol.toStringTag]"
    );
  }

  h.mark(Window, "Window");
  h.windowProto = windowProto;

  // vm 的 global proxy 会把 `.constructor` 解析到宿主 realm（经典逃逸面）。
  // 用 own data property 固定到 guest Window，使 `window.constructor` 与
  // 真实浏览器一致，也切断 `this.constructor.constructor` 的宿主路径。
  try {
    Object.defineProperty(g, "constructor", {
      value: Window,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  } catch (error) {
    throw new Error("core bootstrap failed: define globalThis.constructor", {
      cause: error,
    });
  }
  verifyProductionDescriptor(
    g,
    "constructor",
    Window,
    "globalThis.constructor"
  );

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
        return helpers.coreEmptyStyle(h);
      },
      matchMedia(query: GuestValue) {
        return helpers.coreMatchMediaList(h, query);
      },
    },
    { enumerable: true }
  );
}

function coreEmptyStyle(h: HelperBag) {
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

function coreMatchMediaList(h: HelperBag, query: GuestValue) {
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
}
