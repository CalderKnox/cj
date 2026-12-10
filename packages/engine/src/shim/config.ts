import type { JsonObject, JsonSerializable } from "../hash.js";
import { DEFAULT_SEED, normalizeSeed } from "./identity.js";

/**
 * 浏览器身份配置：把「像哪个浏览器」与「怎么运行」解耦。
 *
 * 每个 profile 只描述可被页面观测的身份面（UA / 屏幕 / 时区 / 语言
 * 等），执行策略与资源限制不在 profile 中。调用方可用 `overrides` 或
 * 顶层同名 section 做逐字段覆盖。
 */

const CHROME_MACOS_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const CHROME_WINDOWS_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const FIREFOX_WINDOWS_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:121.0) Gecko/20100101 Firefox/121.0";

const SAFARI_MACOS_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Safari/605.1.15";

const BASE_LOCATION = Object.freeze({
  href: "https://example.com/",
  origin: "https://example.com",
  protocol: "https:",
  host: "example.com",
  hostname: "example.com",
  port: "",
  pathname: "/",
  search: "",
  hash: "",
  username: "",
  password: "",
});

const BASE_STORAGE = Object.freeze({ local: {}, session: {} });

const BASE_POLICY = Object.freeze({
  cloakNative: true,
  scrubStack: true,
  captureStack: true,
  freezeIntrinsics: false,
  codeGeneration: "allow",
});

/**
 * 内置浏览器 profile。
 *
 * 数值来自对应版本的典型桌面安装；它们不是“指纹伪装的最优解”，而是
 * 一组自洽、可复现、可测试的身份基线。
 */
export const PROFILES = Object.freeze({
  "chrome-120-macos": Object.freeze({
    locale: "en-US",
    clock: Object.freeze({
      mode: "virtual",
      startEpochMs: 1_700_000_000_000,
      performanceOriginMs: 1_700_000_000_000,
      timezoneOffsetMinutes: 480,
      timezoneId: "America/Los_Angeles",
      timezoneShort: "PST",
      timezoneName: "Pacific Standard Time",
    }),
    navigator: Object.freeze({
      userAgent: CHROME_MACOS_UA,
      appVersion: CHROME_MACOS_UA.replace(/^Mozilla\//, ""),
      appName: "Netscape",
      appCodeName: "Mozilla",
      product: "Gecko",
      productSub: "20030107",
      vendor: "Google Inc.",
      vendorSub: "",
      platform: "MacIntel",
      language: "en-US",
      languages: Object.freeze(["en-US", "en"]),
      onLine: true,
      cookieEnabled: true,
      hardwareConcurrency: 8,
      deviceMemory: 8,
      maxTouchPoints: 0,
      webdriver: false,
      doNotTrack: null,
      userAgentData: Object.freeze({
        brands: Object.freeze([
          Object.freeze({ brand: "Not_A Brand", version: "8" }),
          Object.freeze({ brand: "Chromium", version: "120" }),
          Object.freeze({ brand: "Google Chrome", version: "120" }),
        ]),
        mobile: false,
        platform: "macOS",
      }),
    }),
    screen: Object.freeze({
      width: 1512,
      height: 982,
      availWidth: 1512,
      availHeight: 944,
      availLeft: 0,
      availTop: 25,
      colorDepth: 30,
      pixelDepth: 30,
      devicePixelRatio: 2,
      innerWidth: 1512,
      innerHeight: 877,
      orientation: Object.freeze({ type: "landscape-primary", angle: 0 }),
    }),
    location: BASE_LOCATION,
    document: Object.freeze({
      title: "",
      referrer: "",
      cookie: "",
      readyState: "complete",
      contentType: "text/html",
      characterSet: "UTF-8",
      compatMode: "CSS1Compat",
    }),
    storage: BASE_STORAGE,
    window: Object.freeze({ name: "" }),
    network: Object.freeze({ enabled: false }),
    random: Object.freeze({ deterministic: true }),
    policy: BASE_POLICY,
  }),
  "chrome-120-windows": Object.freeze({
    locale: "en-US",
    clock: Object.freeze({
      mode: "virtual",
      startEpochMs: 1_700_000_000_000,
      performanceOriginMs: 1_700_000_000_000,
      timezoneOffsetMinutes: 300,
      timezoneId: "America/New_York",
      timezoneShort: "EST",
      timezoneName: "Eastern Standard Time",
    }),
    navigator: Object.freeze({
      userAgent: CHROME_WINDOWS_UA,
      appVersion: CHROME_WINDOWS_UA.replace(/^Mozilla\//, ""),
      appName: "Netscape",
      appCodeName: "Mozilla",
      product: "Gecko",
      productSub: "20030107",
      vendor: "Google Inc.",
      vendorSub: "",
      platform: "Win32",
      language: "en-US",
      languages: Object.freeze(["en-US", "en"]),
      onLine: true,
      cookieEnabled: true,
      hardwareConcurrency: 12,
      deviceMemory: 8,
      maxTouchPoints: 0,
      webdriver: false,
      doNotTrack: null,
      userAgentData: Object.freeze({
        brands: Object.freeze([
          Object.freeze({ brand: "Not_A Brand", version: "8" }),
          Object.freeze({ brand: "Chromium", version: "120" }),
          Object.freeze({ brand: "Google Chrome", version: "120" }),
        ]),
        mobile: false,
        platform: "Windows",
      }),
    }),
    screen: Object.freeze({
      width: 1920,
      height: 1080,
      availWidth: 1920,
      availHeight: 1040,
      availLeft: 0,
      availTop: 0,
      colorDepth: 24,
      pixelDepth: 24,
      devicePixelRatio: 1,
      innerWidth: 1920,
      innerHeight: 947,
      orientation: Object.freeze({ type: "landscape-primary", angle: 0 }),
    }),
    location: BASE_LOCATION,
    document: Object.freeze({
      title: "",
      referrer: "",
      cookie: "",
      readyState: "complete",
      contentType: "text/html",
      characterSet: "UTF-8",
      compatMode: "CSS1Compat",
    }),
    storage: BASE_STORAGE,
    window: Object.freeze({ name: "" }),
    network: Object.freeze({ enabled: false }),
    random: Object.freeze({ deterministic: true }),
    policy: BASE_POLICY,
  }),
  "firefox-121-windows": Object.freeze({
    locale: "en-US",
    clock: Object.freeze({
      mode: "virtual",
      startEpochMs: 1_700_000_000_000,
      performanceOriginMs: 1_700_000_000_000,
      timezoneOffsetMinutes: 300,
      timezoneId: "America/New_York",
      timezoneShort: "EST",
      timezoneName: "Eastern Standard Time",
    }),
    navigator: Object.freeze({
      userAgent: FIREFOX_WINDOWS_UA,
      appVersion: "5.0 (Windows)",
      appName: "Netscape",
      appCodeName: "Mozilla",
      product: "Gecko",
      productSub: "20100101",
      vendor: "",
      vendorSub: "",
      platform: "Win32",
      language: "en-US",
      languages: Object.freeze(["en-US", "en"]),
      onLine: true,
      cookieEnabled: true,
      hardwareConcurrency: 12,
      maxTouchPoints: 0,
      webdriver: false,
      doNotTrack: null,
      oscpu: "Windows NT 10.0; Win64; x64",
      buildID: "20100101",
    }),
    screen: Object.freeze({
      width: 1920,
      height: 1080,
      availWidth: 1920,
      availHeight: 1040,
      availLeft: 0,
      availTop: 0,
      colorDepth: 24,
      pixelDepth: 24,
      devicePixelRatio: 1,
      innerWidth: 1920,
      innerHeight: 947,
      orientation: Object.freeze({ type: "landscape-primary", angle: 0 }),
    }),
    location: BASE_LOCATION,
    document: Object.freeze({
      title: "",
      referrer: "",
      cookie: "",
      readyState: "complete",
      contentType: "text/html",
      characterSet: "UTF-8",
      compatMode: "CSS1Compat",
    }),
    storage: BASE_STORAGE,
    window: Object.freeze({ name: "" }),
    network: Object.freeze({ enabled: false }),
    random: Object.freeze({ deterministic: true }),
    policy: BASE_POLICY,
  }),
  "safari-17-macos": Object.freeze({
    locale: "en-US",
    clock: Object.freeze({
      mode: "virtual",
      startEpochMs: 1_700_000_000_000,
      performanceOriginMs: 1_700_000_000_000,
      timezoneOffsetMinutes: 480,
      timezoneId: "America/Los_Angeles",
      timezoneShort: "PST",
      timezoneName: "Pacific Standard Time",
    }),
    navigator: Object.freeze({
      userAgent: SAFARI_MACOS_UA,
      appVersion: SAFARI_MACOS_UA.replace(/^Mozilla\//, ""),
      appName: "Netscape",
      appCodeName: "Mozilla",
      product: "Gecko",
      productSub: "20030107",
      vendor: "Apple Computer, Inc.",
      vendorSub: "",
      platform: "MacIntel",
      language: "en-US",
      languages: Object.freeze(["en-US", "en"]),
      onLine: true,
      cookieEnabled: true,
      hardwareConcurrency: 8,
      maxTouchPoints: 0,
      webdriver: false,
      doNotTrack: null,
    }),
    screen: Object.freeze({
      width: 1512,
      height: 982,
      availWidth: 1512,
      availHeight: 944,
      availLeft: 0,
      availTop: 25,
      colorDepth: 30,
      pixelDepth: 30,
      devicePixelRatio: 2,
      innerWidth: 1512,
      innerHeight: 877,
      orientation: Object.freeze({ type: "landscape-primary", angle: 0 }),
    }),
    location: BASE_LOCATION,
    document: Object.freeze({
      title: "",
      referrer: "",
      cookie: "",
      readyState: "complete",
      contentType: "text/html",
      characterSet: "UTF-8",
      compatMode: "CSS1Compat",
    }),
    storage: BASE_STORAGE,
    window: Object.freeze({ name: "" }),
    network: Object.freeze({ enabled: false }),
    random: Object.freeze({ deterministic: true }),
    policy: BASE_POLICY,
  }),
});

const PROFILE_SECTIONS = Object.freeze([
  "clock",
  "navigator",
  "screen",
  "location",
  "document",
  "storage",
  "window",
  "network",
  "random",
  "policy",
] as const);

/** 内置 profile 名称。 */
export type ProfileName = keyof typeof PROFILES;

/** Caller input accepted by resolveConfig(). */
export type ShimConfigInput = JsonObject & {
  profile?: string;
  seed?: number | string;
  shims?: string[];
  locale?: string;
  overrides?: JsonObject;
  clock?: JsonObject;
  navigator?: JsonObject;
  screen?: JsonObject;
  location?: JsonObject;
  document?: JsonObject;
  storage?: JsonObject;
  window?: JsonObject;
  network?: JsonObject;
  random?: JsonObject;
  policy?: JsonObject;
};

/** 默认 profile 名。 */
export const DEFAULT_PROFILE = "chrome-120-macos";

/** 默认启用的 shim 安装顺序。 */
export const DEFAULT_SHIMS = Object.freeze([
  "core",
  "events",
  "navigator",
  "location",
  "screen",
  "document",
  "storage",
  "timers",
  "performance",
  "crypto",
  "console",
  "network",
  "intl",
  "platform",
  "webapi",
  "stealth",
]);

/**
 * 解析并规范化完整配置。
 *
 * 优先级：profile 默认值 < `overrides` < 顶层同名 section < 显式
 * `seed` / `profile` / `shims`。输入对象不会被修改。
 */
export function resolveConfig(input: ShimConfigInput = {}) {
  const profileName = input.profile ?? DEFAULT_PROFILE;

  if (!Object.hasOwn(PROFILES, profileName)) {
    throw new Error(`unknown profile: ${profileName}`);
  }

  // SAFETY: Object.hasOwn() established that the profile key exists, and all
  // profiles are recursively composed from JSON literals.
  const profile = PROFILES[profileName as ProfileName] as JsonSerializable;
  const config = requireRecord(clone(profile), "profile");

  if (input.overrides) {
    deepMerge(config, input.overrides);
  }

  for (const section of PROFILE_SECTIONS) {
    const sectionValue = input[section];

    if (sectionValue !== undefined) {
      deepMerge(config, { [section]: requireRecord(sectionValue, section) });
    }
  }

  config.profile = profileName;
  config.seed = normalizeSeed(input.seed ?? DEFAULT_SEED);
  config.locale = input.locale ?? config.locale ?? "en-US";
  config.shims = Array.isArray(input.shims)
    ? [...input.shims]
    : [...DEFAULT_SHIMS];
  config.policy = {
    ...BASE_POLICY,
    ...requireRecord(config.policy ?? {}, "policy"),
  };

  validateConfig(config);

  return config;
}

/** 校验配置中最容易被写错的身份字段。 */
export function validateConfig(config: JsonObject) {
  if (!Array.isArray(config.shims) || config.shims.length === 0) {
    throw new Error("config.shims must be a non-empty array");
  }

  if (typeof config.locale !== "string") {
    throw new Error("config.locale must be a string");
  }

  for (const section of [
    "navigator",
    "screen",
    "location",
    "document",
    "clock",
  ] as const) {
    requireRecord(config[section], `config.${section}`);
  }

  const clock = requireRecord(config.clock, "config.clock");
  const navigatorConfig = requireRecord(config.navigator, "config.navigator");
  const locationConfig = requireRecord(config.location, "config.location");

  if (!Number.isFinite(clock.startEpochMs)) {
    throw new Error("config.clock.startEpochMs must be a finite number");
  }

  if (!Number.isFinite(clock.performanceOriginMs)) {
    throw new Error("config.clock.performanceOriginMs must be a finite number");
  }

  if (typeof navigatorConfig.userAgent !== "string") {
    throw new Error("config.navigator.userAgent must be a string");
  }

  if (typeof locationConfig.href !== "string") {
    throw new Error("config.location.href must be a string");
  }
}

type CloneJson = (
  value: JsonSerializable | undefined
) => JsonSerializable | undefined;

const clone: CloneJson = (value) => {
  if (Array.isArray(value)) {
    const result: JsonSerializable[] = [];

    for (const item of value) {
      const cloned = clone(item);

      if (cloned !== undefined) {
        result.push(cloned);
      }
    }

    return result;
  }

  if (isJsonObject(value)) {
    const result: JsonObject = {};

    for (const key of Object.keys(value)) {
      result[key] = clone(value[key]);
    }

    return result;
  }

  return value;
};

const UNSAFE_MERGE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function deepMerge(target: JsonObject, source: JsonObject): JsonObject {
  for (const key of Object.keys(source)) {
    if (UNSAFE_MERGE_KEYS.has(key)) {
      continue;
    }

    const value = source[key];
    const current = Object.hasOwn(target, key) ? target[key] : undefined;

    if (isJsonObject(value)) {
      const nested = isJsonObject(current) ? current : {};
      target[key] = nested;
      deepMerge(nested, value);
    } else {
      target[key] = clone(value);
    }
  }

  return target;
}

type IsJsonObject = (
  value: JsonSerializable | undefined
) => value is JsonObject;

// SAFETY: the predicate checks the runtime object/array boundary used by JSON.
const isJsonObject = ((value: JsonSerializable | undefined) =>
  Boolean(value) &&
  typeof value === "object" &&
  !Array.isArray(value)) as IsJsonObject;

function requireRecord(value: JsonSerializable | undefined, field: string) {
  if (!isJsonObject(value)) {
    throw new Error(`${field} must be an object`);
  }

  return value;
}
