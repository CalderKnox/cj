/**
 * 身份面探针：window / navigator / location / screen / storage。
 */
export const identityProbes = [
  {
    id: "identity.window-alias",
    category: "identity",
    description: "window/self/top/parent/frames 同一对象",
    code: "window === self && window === top && window === parent && window === frames && window.window === window && window.self === window",
    check(value) {
      return value === true;
    },
  },
  {
    id: "identity.window-prototype",
    category: "identity",
    description: "window 原型链与构造器",
    code: "Object.getPrototypeOf(window) === Window.prototype && window instanceof Window && window.constructor === Window",
    check(value) {
      return value === true;
    },
  },
  {
    id: "identity.window-tag",
    category: "identity",
    description: "Object.prototype.toString 标识 window",
    code: "Object.prototype.toString.call(window)",
    check(value) {
      return value === "[object Window]";
    },
  },
  {
    id: "identity.window-metrics",
    category: "identity",
    description: "窗口度量与配置一致",
    code: "({ closed: window.closed, opener: window.opener, length: window.length, dpr: window.devicePixelRatio, innerWidth: window.innerWidth, innerHeight: window.innerHeight, outerWidth: window.outerWidth, secure: window.isSecureContext })",
    check(value, context) {
      return (
        value.closed === false &&
        value.opener === null &&
        value.length === 0 &&
        value.dpr === context.config.screen.devicePixelRatio &&
        value.innerWidth === context.config.screen.innerWidth &&
        value.innerHeight === context.config.screen.innerHeight &&
        value.outerWidth === context.config.screen.width &&
        value.secure === (context.config.location.protocol === "https:")
      );
    },
  },
  {
    id: "identity.window-keys",
    category: "identity",
    description: "Object.keys(window) 暴露主要接口",
    code: 'Object.keys(window).filter(function (name) { return ["window", "document", "navigator", "location", "screen", "localStorage", "sessionStorage", "history", "performance", "crypto", "setTimeout", "XMLHttpRequest", "fetch"].indexOf(name) >= 0; })',
    check(value) {
      return (
        Array.isArray(value) &&
        value.length === 13 &&
        value.indexOf("document") >= 0 &&
        value.indexOf("navigator") >= 0
      );
    },
  },
  {
    id: "identity.navigator-fields",
    category: "identity",
    description: "navigator 关键字段与 profile 一致",
    code: "({ ua: navigator.userAgent, platform: navigator.platform, language: navigator.language, languages: navigator.languages, webdriver: navigator.webdriver, cookieEnabled: navigator.cookieEnabled, hardwareConcurrency: navigator.hardwareConcurrency })",
    check(value, context) {
      const spec = context.config.navigator;

      return (
        value.ua === spec.userAgent &&
        value.platform === spec.platform &&
        value.language === spec.language &&
        Array.isArray(value.languages) &&
        value.languages.join(",") === spec.languages.join(",") &&
        value.webdriver === false &&
        value.cookieEnabled === true &&
        value.hardwareConcurrency === spec.hardwareConcurrency
      );
    },
  },
  {
    id: "identity.navigator-chain",
    category: "identity",
    description: "navigator 原型与标签",
    code: 'Object.getPrototypeOf(navigator) === Navigator.prototype && navigator.constructor === Navigator && Object.prototype.toString.call(navigator) === "[object Navigator]"',
    check(value) {
      return value === true;
    },
  },
  {
    id: "identity.navigator-plugins",
    category: "identity",
    description: "plugins / mimeTypes 表面完整",
    code: "({ pluginLength: navigator.plugins.length, hasItem: typeof navigator.plugins.item, hasNamed: typeof navigator.plugins.namedItem, mimeLength: navigator.mimeTypes.length })",
    check(value, context) {
      const isChromium = context.config.profile.indexOf("chrome") === 0;

      return (
        typeof value.pluginLength === "number" &&
        value.hasItem === "function" &&
        value.hasNamed === "function" &&
        typeof value.mimeLength === "number" &&
        (!isChromium || value.pluginLength === 5)
      );
    },
  },
  {
    id: "identity.navigator-ua-data",
    category: "identity",
    description: "Chromium 暴露 userAgentData，Firefox/Safari 不暴露",
    code: "typeof navigator.userAgentData",
    check(value, context) {
      const isChromium = context.config.profile.indexOf("chrome") === 0;

      return isChromium ? value === "object" : value === "undefined";
    },
  },
  {
    id: "identity.location-fields",
    category: "identity",
    description: "location 字段、字符串化与 URL 解析",
    code: '({ href: location.href, origin: location.origin, text: String(location), resolved: new URL("/a?b=1#c", location.href).href })',
    check(value, context) {
      return (
        value.href === context.config.location.href &&
        value.origin === context.config.location.origin &&
        value.text === value.href &&
        value.resolved === "https://example.com/a?b=1#c"
      );
    },
  },
  {
    id: "identity.location-mutation",
    category: "identity",
    description: "location.hash 可写回读",
    code: '(location.hash = "#probe", location.hash)',
    check(value) {
      return value === "#probe";
    },
  },
  {
    id: "identity.screen-fields",
    category: "identity",
    description: "screen 尺寸 / 色深 / orientation",
    code: "({ width: screen.width, height: screen.height, availWidth: screen.availWidth, colorDepth: screen.colorDepth, orientation: screen.orientation.type, tag: Object.prototype.toString.call(screen) })",
    check(value, context) {
      const spec = context.config.screen;

      return (
        value.width === spec.width &&
        value.height === spec.height &&
        value.availWidth === spec.availWidth &&
        value.colorDepth === spec.colorDepth &&
        value.orientation === spec.orientation.type &&
        value.tag === "[object Screen]"
      );
    },
  },
  {
    id: "identity.storage-roundtrip",
    category: "identity",
    description: "localStorage getItem/setItem/removeItem",
    code: '(function () { localStorage.setItem("cj.probe", "42"); var stored = localStorage.getItem("cj.probe"); localStorage.removeItem("cj.probe"); return { stored: stored, gone: localStorage.getItem("cj.probe") }; })()',
    check(value) {
      return value.stored === "42" && value.gone === null;
    },
  },
  {
    id: "identity.storage-named",
    category: "identity",
    description: "Storage 命名属性与 getItem 同步",
    code: '(function () { localStorage.cjNamed = "bar"; var byMethod = localStorage.getItem("cjNamed"); var byProperty = localStorage.cjNamed; localStorage.removeItem("cjNamed"); return { byMethod: byMethod, byProperty: byProperty }; })()',
    check(value) {
      return value.byMethod === "bar" && value.byProperty === "bar";
    },
  },
  {
    id: "identity.storage-tag",
    category: "identity",
    description: "Storage 的 toStringTag",
    code: "Object.prototype.toString.call(localStorage)",
    check(value) {
      return value === "[object Storage]";
    },
  },
];
