import { isRecord } from "./types.js";
import type { Probe, ProbeConfig } from "./types.js";

const DEFAULT_CHROMIUM_PLUGINS = [
  "PDF Viewer",
  "Chrome PDF Viewer",
  "Chromium PDF Viewer",
  "Microsoft Edge PDF Viewer",
  "WebKit built-in PDF",
];

function expectedPlugins(config: ProbeConfig) {
  const spec = config.navigator;

  if (Array.isArray(spec.plugins)) {
    return spec.plugins.map(String);
  }

  return String(spec.productSub) === "20030107" ? DEFAULT_CHROMIUM_PLUGINS : [];
}

function localeLanguage(locale: string) {
  return locale.toLowerCase().split("-")[0] || "en";
}

function numberSymbols(locale: string) {
  const language = localeLanguage(locale);

  if (
    [
      "de",
      "es",
      "it",
      "pt",
      "nl",
      "da",
      "sv",
      "nb",
      "fi",
      "pl",
      "cs",
      "tr",
    ].includes(language)
  ) {
    return { decimal: ",", group: "." };
  }
  if (language === "fr") {
    return { decimal: ",", group: " " };
  }
  if (language === "ru" || language === "uk") {
    return { decimal: ",", group: " " };
  }
  return { decimal: ".", group: "," };
}

function expectedDate(locale: string, offsetMinutes: number) {
  const local = new Date(-offsetMinutes * 60_000);
  const year = local.getUTCFullYear();
  const month = local.getUTCMonth() + 1;
  const day = local.getUTCDate();
  const language = localeLanguage(locale);
  const separator =
    language === "de" ||
    language === "ru" ||
    language === "pl" ||
    language === "tr" ||
    language === "fi" ||
    language === "cs"
      ? "."
      : "/";

  if (language === "ja" || language === "zh" || language === "ko") {
    return `${year}${separator}${month}${separator}${day}`;
  }
  const normalized = locale.toLowerCase();
  if (
    language === "en" &&
    !(
      normalized.startsWith("en-gb") ||
      normalized.startsWith("en-au") ||
      normalized.startsWith("en-nz") ||
      normalized.startsWith("en-ie")
    )
  ) {
    return `${month}${separator}${day}${separator}${year}`;
  }
  return `${day}${separator}${month}${separator}${year}`;
}

function expectedRelative(locale: string) {
  const language = localeLanguage(locale);

  if (language === "de") return "vor 1 Tag";
  if (language === "fr") return "il y a 1 jour";
  if (language === "es") return "hace 1 día";
  if (language === "it") return "1 giorno fa";
  if (language === "pt") return "há 1 dia";
  if (language === "ja") return "1 日前";
  if (language === "zh") return "1天前";
  if (language === "ko") return "1일 전";
  return "1 day ago";
}

function expectedPlural(locale: string) {
  const language = localeLanguage(locale);

  return ["ja", "zh", "ko", "th", "vi", "id", "ms"].includes(language)
    ? "other"
    : "one";
}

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
        isRecord(value) &&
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
        isRecord(value) &&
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
    description: "plugins / mimeTypes 表面与配置一致",
    code: "({ pluginLength: navigator.plugins.length, pluginNames: Array.prototype.map.call(navigator.plugins, function (plugin) { return plugin.name; }), hasItem: typeof navigator.plugins.item, hasNamed: typeof navigator.plugins.namedItem, mimeLength: navigator.mimeTypes.length })",
    check(value, context) {
      const expected = expectedPlugins(context.config);

      return (
        isRecord(value) &&
        value.pluginLength === expected.length &&
        Array.isArray(value.pluginNames) &&
        value.pluginNames.join(",") === expected.join(",") &&
        value.hasItem === "function" &&
        value.hasNamed === "function" &&
        value.mimeLength === (expected.length > 0 ? 1 : 0)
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
      const resolved = new URL("/a?b=1#c", context.config.location.href).href;

      return (
        isRecord(value) &&
        value.href === context.config.location.href &&
        value.origin === context.config.location.origin &&
        value.text === value.href &&
        value.resolved === resolved
      );
    },
  },
  {
    id: "identity.location-mutation",
    category: "identity",
    description: "location.hash 可写回读并同步 href",
    code: '(function () { var before = location.href; location.hash = "#probe"; var value = { hash: location.hash, href: location.href }; location.href = before; value.restored = location.href === before; return value; })()',
    check(value, context) {
      const base = context.config.location.href.split("#")[0] ?? "";

      return (
        isRecord(value) &&
        value.hash === "#probe" &&
        value.href === base + "#probe" &&
        value.restored === true
      );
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
        isRecord(value) &&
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
      return isRecord(value) && value.stored === "42" && value.gone === null;
    },
  },
  {
    id: "identity.storage-named",
    category: "identity",
    description: "Storage 命名属性与 getItem 同步",
    code: '(function () { localStorage.cjNamed = "bar"; var byMethod = localStorage.getItem("cjNamed"); var byProperty = localStorage.cjNamed; localStorage.removeItem("cjNamed"); return { byMethod: byMethod, byProperty: byProperty }; })()',
    check(value) {
      return (
        isRecord(value) &&
        value.byMethod === "bar" &&
        value.byProperty === "bar"
      );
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
  {
    id: "identity.intl",
    category: "identity",
    description: "Intl 类型、格式化与配置 locale / 时区一致",
    code: '({ tag: Object.prototype.toString.call(Intl), date: new Intl.DateTimeFormat().format(new Date(0)), number: new Intl.NumberFormat().format(1234.5), collator: new Intl.Collator().compare("a", "b"), plural: new Intl.PluralRules().select(1), relative: new Intl.RelativeTimeFormat().format(-1, "day"), timeZone: new Intl.DateTimeFormat().resolvedOptions().timeZone, locale: new Intl.DateTimeFormat().resolvedOptions().locale, numberLocale: new Intl.NumberFormat().resolvedOptions().locale, collatorLocale: new Intl.Collator().resolvedOptions().locale, pluralLocale: new Intl.PluralRules().resolvedOptions().locale, relativeLocale: new Intl.RelativeTimeFormat().resolvedOptions().locale, localeNumber: (1234.5).toLocaleString() })',
    check(value, context) {
      const locale = String(context.config.locale || "en-US");
      const symbols = numberSymbols(locale);
      const expectedNumber = `1${symbols.group}234${symbols.decimal}5`;

      return (
        isRecord(value) &&
        value.tag === "[object Intl]" &&
        value.date ===
          expectedDate(locale, context.config.clock.timezoneOffsetMinutes) &&
        value.number === expectedNumber &&
        value.collator === -1 &&
        value.plural === expectedPlural(locale) &&
        value.relative === expectedRelative(locale) &&
        value.timeZone === context.config.clock.timezoneId &&
        value.locale === locale &&
        value.numberLocale === locale &&
        value.collatorLocale === locale &&
        value.pluralLocale === locale &&
        value.relativeLocale === locale &&
        value.localeNumber === expectedNumber
      );
    },
  },
  {
    id: "identity.timezone-consistency",
    category: "identity",
    description: "Date 本地时间、偏移与 GMT 标签自洽",
    code: '({ offset: new Date(0).getTimezoneOffset(), hours: new Date(0).getHours(), utcHours: new Date(0).getUTCHours(), text: new Date(0).toString(), parsed: Date.parse("2020-01-01T00:00:00"), utcBase: Date.UTC(2020, 0, 1) })',
    check(value, context) {
      const offset = context.config.clock.timezoneOffsetMinutes;
      const expectedHour = Math.floor((((24 - offset / 60) % 24) + 24) % 24);
      const sign = offset <= 0 ? "+" : "-";
      const total = Math.abs(offset);
      const label =
        "GMT" +
        sign +
        String(Math.floor(total / 60)).padStart(2, "0") +
        String(total % 60).padStart(2, "0");

      return (
        isRecord(value) &&
        value.offset === offset &&
        value.hours === expectedHour &&
        value.utcHours === 0 &&
        typeof value.utcBase === "number" &&
        value.parsed === value.utcBase + offset * 60_000 &&
        typeof value.text === "string" &&
        value.text.includes(label) &&
        value.text.includes(context.config.clock.timezoneName)
      );
    },
  },
  {
    id: "identity.browser-apis",
    category: "identity",
    description: "现代浏览器平台 API 的存在性与标签",
    code: '({ clone: structuredClone({ a: [1] }).a[0], aborted: (function () { var controller = new AbortController(); controller.abort(); return controller.signal.aborted; })(), blobSize: new Blob(["x"]).size, form: typeof FormData, notification: typeof Notification, rtc: Object.prototype.toString.call(new RTCPeerConnection()), audio: Object.prototype.toString.call(new AudioContext()), channel: Object.prototype.toString.call(new MessageChannel()), broadcast: Object.prototype.toString.call(new BroadcastChannel("x")), css: Object.prototype.toString.call(CSS), viewport: Object.prototype.toString.call(visualViewport), registry: Object.prototype.toString.call(customElements), rect: Object.prototype.toString.call(new DOMRect(0, 0, 1, 1)) })',
    check(value) {
      return (
        isRecord(value) &&
        value.clone === 1 &&
        value.aborted === true &&
        value.blobSize === 1 &&
        value.form === "function" &&
        value.notification === "function" &&
        value.rtc === "[object RTCPeerConnection]" &&
        value.audio === "[object AudioContext]" &&
        value.channel === "[object MessageChannel]" &&
        value.broadcast === "[object BroadcastChannel]" &&
        value.css === "[object CSS]" &&
        value.viewport === "[object VisualViewport]" &&
        value.registry === "[object CustomElementRegistry]" &&
        value.rect === "[object DOMRect]"
      );
    },
  },
  {
    id: "identity.profile-presence",
    category: "identity",
    description: "navigator / window 属性存在性随 profile 变化",
    code: '({ oscpu: "oscpu" in navigator, buildID: "buildID" in navigator, deviceMemory: "deviceMemory" in navigator, userAgentData: "userAgentData" in navigator, connection: "connection" in navigator, pdf: "pdfViewerEnabled" in navigator, chrome: typeof chrome, safari: typeof safari, frozen: Object.isFrozen(navigator.languages) })',
    check(value, context) {
      const profile = String(context.config.profile);
      const isChrome = profile.indexOf("chrome") === 0;
      const isFirefox = profile.indexOf("firefox") === 0;
      const isSafari = profile.indexOf("safari") === 0;

      return (
        isRecord(value) &&
        value.frozen === true &&
        value.oscpu === isFirefox &&
        value.buildID === isFirefox &&
        value.deviceMemory === isChrome &&
        value.userAgentData === isChrome &&
        value.connection === isChrome &&
        value.pdf === true &&
        value.chrome === (isChrome ? "object" : "undefined") &&
        value.safari === (isSafari ? "object" : "undefined")
      );
    },
  },
] satisfies readonly Probe[];
