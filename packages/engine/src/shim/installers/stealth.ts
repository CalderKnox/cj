export const stealthInstaller = Object.freeze({
  main: installStealth,
  helpers: [
    stealthRemoveGlobals,
    stealthDefineChrome,
    stealthDefineBrowserQuirks,
    guestNavigator,
  ],
});

/**
 * 最后一层“去特征”安装器（注入 guest 执行）。
 *
 * 清理 quickjs-wasi 自带但目标浏览器没有的全局；补齐浏览器专有的
 * window.chrome / moz* / safari 表面。删除只影响 guest 可观测面，不改变
 * 引擎内部的隔离与序列化路径。
 */
function installStealth(
  g: GuestGlobal,
  config: { readonly profile?: string },
  h: HelperBag
) {
  const profile = String(config.profile || "");
  const isFirefox = profile.indexOf("firefox") === 0;
  const isChrome = profile.indexOf("chrome") === 0;
  const isSafari = profile.indexOf("safari") === 0;

  // QuickJS-NG 自带、但 Chrome 120 / Firefox 121 / Safari 17 都没有的
  // 全局；保留任意一个都足以让 typeof 探测识别出解释器。
  const alwaysRemove = [
    "SuppressedError",
    "DisposableStack",
    "AsyncDisposableStack",
    "Float16Array",
    "Iterator",
    // 非 crossOriginIsolated 页面不暴露共享内存。
    "SharedArrayBuffer",
    "Atomics",
  ];

  if (!isFirefox) {
    alwaysRemove.push("InternalError");
  }

  stealthRemoveGlobals(g, alwaysRemove);

  // V8 的 captureStackTrace 只存在于宿主 / Node；prelude 已删除。
  if (h.isQuickJS) {
    stealthRemoveGlobals(g, ["prepareStackTrace"]);
  }

  if (isChrome) {
    stealthDefineChrome(g, h);
  }

  stealthDefineBrowserQuirks(g, h, { isChrome, isFirefox, isSafari });

  // 引导期全局即使被 cleanup 漏掉，也不允许留到用户代码阶段。
  const leftovers = Object.getOwnPropertyNames(g).filter((name) => {
    return name.indexOf("__cj") === 0;
  });
  stealthRemoveGlobals(g, leftovers);
}

function stealthRemoveGlobals(g: GuestGlobal, names: readonly string[]) {
  for (let index = 0; index < names.length; index++) {
    try {
      const name = names[index];

      if (name !== undefined) {
        delete g[name];
      }
    } catch (error) {
      void error;
    }
  }
}

function stealthDefineChrome(g: GuestGlobal, h: HelperBag) {
  const chrome = {
    app: {
      isInstalled: false,
      InstallState: {
        DISABLED: "disabled",
        INSTALLED: "installed",
        NOT_INSTALLED: "not_installed",
      },
      RunningState: {
        CANNOT_RUN: "cannot_run",
        READY_TO_RUN: "ready_to_run",
        RUNNING: "running",
      },
    },
    csi() {
      const now = h.now();
      return {
        onloadT: 1000,
        startE: Number.isFinite(now) ? now - 1000 : 0,
        pageT: 1000,
        tran: 15,
      };
    },
    loadTimes() {
      return {
        requestTime: 1_700_000_000,
        startLoadTime: 1_700_000_000,
        commitLoadTime: 1_700_000_001,
        finishDocumentLoadTime: 1_700_000_002,
        finishLoadTime: 1_700_000_002,
        firstPaintTime: 1_700_000_001,
        firstPaintAfterLoadTime: 0,
        navigationType: "Other",
        wasFetchedViaSpdy: true,
        wasNpnNegotiated: true,
        npnNegotiatedProtocol: "h2",
        wasAlternateProtocolAvailable: false,
        connectionInfo: "h2",
      };
    },
    runtime: {
      id: undefined,
      connect() {
        return {
          onDisconnect: { addListener() {}, removeListener() {} },
          onMessage: { addListener() {}, removeListener() {} },
          postMessage() {},
          disconnect() {},
        };
      },
      sendMessage() {},
      getManifest() {
        return {};
      },
    },
  };

  h.mark(chrome.csi, "csi");
  h.mark(chrome.loadTimes, "loadTimes");
  h.mark(chrome.runtime.connect, "connect");
  h.mark(chrome.runtime.sendMessage, "sendMessage");
  h.mark(chrome.runtime.getManifest, "getManifest");
  h.define(g, "chrome", chrome, { enumerable: true });
}

function stealthDefineBrowserQuirks(
  g: GuestGlobal,
  h: HelperBag,
  flags: StealthFlags
) {
  if (flags.isFirefox) {
    h.windowAccessors({
      get mozInnerScreenX() {
        return 0;
      },
      get mozInnerScreenY() {
        return 0;
      },
      get mozPaintCount() {
        return 1;
      },
      get scrollMaxX() {
        return 0;
      },
      get scrollMaxY() {
        return 0;
      },
    });
  }

  if (flags.isSafari) {
    const navigator = guestNavigator(g);
    const safari = {
      pushNotification: {
        permission: "default",
        requestPermission() {
          return Promise.resolve("default");
        },
      },
      userAgent: navigator?.userAgent ?? "",
    };

    h.mark(safari.pushNotification.requestPermission, "requestPermission");
    h.define(g, "safari", safari, { enumerable: true });
    h.define(g, "webkit", { messageHandlers: {} }, { enumerable: true });
  }

  if (flags.isChrome || flags.isSafari) {
    // Chromium / WebKit 都暴露过 webkitGetUserMedia；这里只补最常见的前缀
    // 接口形状，不伪造媒体能力。
    const navigator = guestNavigator(g);

    if (navigator && typeof navigator.webkitGetUserMedia !== "function") {
      h.define(
        navigator,
        "webkitGetUserMedia",
        h.mark(() => {
          return Promise.reject(
            new TypeError("NotSupportedError: media capture is unavailable")
          );
        }, "webkitGetUserMedia"),
        { enumerable: false }
      );
    }
  }
}
import type { GuestCallback, GuestGlobal, HelperBag } from "./types.js";

/** 当前 profile 的浏览器族标记。 */
export interface StealthFlags {
  readonly isChrome: boolean;
  readonly isFirefox: boolean;
  readonly isSafari: boolean;
}

interface GuestNavigator {
  readonly userAgent: string;
  webkitGetUserMedia?: GuestCallback;
}

function guestNavigator(g: GuestGlobal) {
  const navigator = g.navigator;

  // SAFETY: the navigator installer defines userAgent on this guest object.
  return navigator && typeof navigator === "object"
    ? (navigator as GuestNavigator)
    : null;
}
