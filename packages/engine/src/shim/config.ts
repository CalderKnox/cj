import { types } from "node:util";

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

function profileDefaults() {
  return {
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
  };
}

function macScreen() {
  return Object.freeze({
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
  });
}

function windowsScreen() {
  return Object.freeze({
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
  });
}

function pacificClock() {
  return Object.freeze({
    mode: "virtual",
    startEpochMs: 1_700_000_000_000,
    performanceOriginMs: 1_700_000_000_000,
    timezoneOffsetMinutes: 480,
    timezoneId: "America/Los_Angeles",
    timezoneShort: "PST",
    timezoneName: "Pacific Standard Time",
  });
}

function easternClock() {
  return Object.freeze({
    mode: "virtual",
    startEpochMs: 1_700_000_000_000,
    performanceOriginMs: 1_700_000_000_000,
    timezoneOffsetMinutes: 300,
    timezoneId: "America/New_York",
    timezoneShort: "EST",
    timezoneName: "Eastern Standard Time",
  });
}

function chromeNavigator<
  UA extends string,
  Platform extends string,
  Cores extends number,
  OS extends string,
>(userAgent: UA, platform: Platform, hardwareConcurrency: Cores, system: OS) {
  return Object.freeze({
    userAgent,
    appVersion: userAgent.replace(/^Mozilla\//, ""),
    appName: "Netscape",
    appCodeName: "Mozilla",
    product: "Gecko",
    productSub: "20030107",
    vendor: "Google Inc.",
    vendorSub: "",
    platform,
    language: "en-US",
    languages: Object.freeze(["en-US", "en"]),
    onLine: true,
    cookieEnabled: true,
    hardwareConcurrency,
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
      platform: system,
    }),
  });
}

/**
 * 内置浏览器 profile。
 *
 * 数值来自对应版本的典型桌面安装；它们不是“指纹伪装的最优解”，而是
 * 一组自洽、可复现、可测试的身份基线。
 */
export const PROFILES = Object.freeze({
  "chrome-120-macos": Object.freeze({
    locale: "en-US",
    clock: pacificClock(),
    navigator: chromeNavigator(CHROME_MACOS_UA, "MacIntel", 8, "macOS"),
    screen: macScreen(),
    ...profileDefaults(),
  }),
  "chrome-120-windows": Object.freeze({
    locale: "en-US",
    clock: easternClock(),
    navigator: chromeNavigator(CHROME_WINDOWS_UA, "Win32", 12, "Windows"),
    screen: windowsScreen(),
    ...profileDefaults(),
  }),
  "firefox-121-windows": Object.freeze({
    locale: "en-US",
    clock: easternClock(),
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
    screen: windowsScreen(),
    ...profileDefaults(),
  }),
  "safari-17-macos": Object.freeze({
    locale: "en-US",
    clock: pacificClock(),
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
    screen: macScreen(),
    ...profileDefaults(),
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
  requirePlainObject(input, "config");
  for (const key of Object.keys(input)) {
    if (UNSAFE_MERGE_KEYS.has(key)) {
      continue;
    }
    if (!TOP_LEVEL_INPUT_FIELDS.has(key)) {
      throw new Error(`unknown config field: ${key}`);
    }
  }

  const profileName = readDataField(input, "profile") ?? DEFAULT_PROFILE;

  if (
    typeof profileName !== "string" ||
    !Object.hasOwn(PROFILES, profileName)
  ) {
    throw new Error(`unknown profile: ${String(profileName)}`);
  }

  // SAFETY: Object.hasOwn() established that the profile key exists, and all
  // profiles are recursively composed from JSON literals.
  const profile = PROFILES[profileName as ProfileName] as JsonSerializable;
  const config = requireRecord(cloneValue(profile, "profile"), "profile");

  const overridesValue = readDataField(input, "overrides");
  const overrides =
    overridesValue === undefined
      ? undefined
      : requireRecord(overridesValue, "overrides");
  const sectionValues: Partial<
    Record<(typeof PROFILE_SECTIONS)[number], JsonObject>
  > = {};

  for (const section of PROFILE_SECTIONS) {
    const sectionValue = readDataField(input, section);

    if (sectionValue !== undefined) {
      sectionValues[section] = requireRecord(sectionValue, section);
    }
  }

  if (overrides !== undefined) {
    validateRecordKeys(overrides, "overrides", OVERRIDES_FIELDS);
    deepMerge(config, overrides, "overrides");
  }

  for (const section of PROFILE_SECTIONS) {
    const sectionValue = sectionValues[section];

    if (sectionValue !== undefined) {
      validateRecordKeys(sectionValue, section, sectionFields(section));
      deepMerge(config, { [section]: sectionValue }, section);
    }
  }

  const explicitLocationKeys = new Set<string>();

  collectExplicitLocationKeys(
    overrides?.location,
    "overrides.location",
    explicitLocationKeys
  );
  collectExplicitLocationKeys(
    sectionValues.location,
    "location",
    explicitLocationKeys
  );
  normalizeLocation(
    requireRecord(config.location, "config.location"),
    explicitLocationKeys
  );

  config.profile = profileName;
  const seedValue = readDataField(input, "seed");

  if (
    seedValue !== undefined &&
    typeof seedValue !== "number" &&
    typeof seedValue !== "string"
  ) {
    throw new Error("config.seed must be a finite number or string");
  }

  config.seed = normalizeSeed(seedValue ?? DEFAULT_SEED);

  const localeValue = readDataField(input, "locale");

  if (localeValue !== undefined && typeof localeValue !== "string") {
    throw new Error("config.locale must be a string");
  }

  config.locale = localeValue ?? config.locale ?? "en-US";

  const shimsValue = readDataField(input, "shims");

  config.shims =
    shimsValue === undefined
      ? [...DEFAULT_SHIMS]
      : normalizeShims(shimsValue, "config.shims");

  const policy = requireRecord(config.policy ?? {}, "policy");

  validateRecordKeys(policy, "policy", sectionFields("policy"));
  config.policy = {
    ...BASE_POLICY,
    ...policy,
  };

  validateConfig(config);

  return config;
}

/** 校验配置中最容易被写错的身份字段。 */
export function validateConfig(config: JsonObject) {
  requirePlainObject(config, "config");

  for (const key of Object.keys(config)) {
    if (!TOP_LEVEL_RESOLVED_FIELDS.has(key)) {
      throw new Error(`unknown config field: ${key}`);
    }
  }

  if (!Array.isArray(config.shims) || config.shims.length === 0) {
    throw new Error("config.shims must be a non-empty array");
  }

  const shims = config.shims;
  const shimNames: string[] = [];

  for (const name of shims) {
    if (typeof name !== "string") {
      throw new Error("config.shims must be a non-empty array");
    }

    shimNames.push(name);
  }

  const canonical = canonicalShims(shimNames, "config.shims");

  if (
    new Set(shimNames).size !== shimNames.length ||
    canonical.join("\u0000") !== shimNames.join("\u0000")
  ) {
    throw new Error("config.shims must be a canonical duplicate-free order");
  }

  if (typeof config.locale !== "string") {
    throw new Error("config.locale must be a string");
  }

  for (const section of PROFILE_SECTIONS) {
    const value = config[section];

    if (value === undefined) {
      continue;
    }

    const record = requireRecord(value, `config.${section}`);
    validateRecordKeys(record, `config.${section}`, sectionFields(section));
  }

  const clock = requireRecord(config.clock, "config.clock");
  const navigatorConfig = requireRecord(config.navigator, "config.navigator");
  const locationConfig = requireRecord(config.location, "config.location");
  const screenConfig = requireRecord(config.screen, "config.screen");
  const documentConfig = requireRecord(config.document, "config.document");

  validateClock(clock);
  validateNavigator(navigatorConfig);
  validateScreen(screenConfig);
  validateDocument(documentConfig);
  validateLocation(locationConfig);
  validateOptionalSection(config, "storage", validateStorage);
  validateOptionalSection(config, "window", (record) => {
    optionalString(record, "name", "config.window");
  });
  validateOptionalSection(config, "network", (record) => {
    optionalBooleans(record, "config.network", ["enabled"]);
  });
  validateOptionalSection(config, "random", (record) => {
    optionalBooleans(record, "config.random", ["deterministic"]);
  });
  validateOptionalSection(config, "policy", validatePolicy);
}

const UNSAFE_MERGE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const LOCATION_FIELDS = new Set([
  "href",
  "origin",
  "protocol",
  "host",
  "hostname",
  "port",
  "pathname",
  "search",
  "hash",
  "username",
  "password",
]);

const NAVIGATOR_FIELDS = new Set([
  "userAgent",
  "appVersion",
  "appName",
  "appCodeName",
  "product",
  "productSub",
  "vendor",
  "vendorSub",
  "platform",
  "language",
  "languages",
  "onLine",
  "cookieEnabled",
  "hardwareConcurrency",
  "deviceMemory",
  "maxTouchPoints",
  "webdriver",
  "doNotTrack",
  "oscpu",
  "buildID",
  "userAgentData",
  "plugins",
]);

const SECTION_FIELD_SETS: Readonly<Record<string, ReadonlySet<string>>> =
  Object.freeze({
    clock: new Set([
      "mode",
      "startEpochMs",
      "performanceOriginMs",
      "timezoneOffsetMinutes",
      "timezoneId",
      "timezoneShort",
      "timezoneName",
    ]),
    navigator: NAVIGATOR_FIELDS,
    screen: new Set([
      "width",
      "height",
      "availWidth",
      "availHeight",
      "availLeft",
      "availTop",
      "colorDepth",
      "pixelDepth",
      "devicePixelRatio",
      "innerWidth",
      "innerHeight",
      "orientation",
    ]),
    location: LOCATION_FIELDS,
    document: new Set([
      "title",
      "referrer",
      "cookie",
      "readyState",
      "contentType",
      "characterSet",
      "compatMode",
    ]),
    storage: new Set(["local", "session"]),
    window: new Set(["name"]),
    network: new Set(["enabled"]),
    random: new Set(["deterministic"]),
    policy: new Set([
      "cloakNative",
      "scrubStack",
      "captureStack",
      "freezeIntrinsics",
      "codeGeneration",
    ]),
  });

const OVERRIDES_FIELDS = new Set<string>(PROFILE_SECTIONS);

const TOP_LEVEL_INPUT_FIELDS = new Set<string>([
  ...PROFILE_SECTIONS,
  "profile",
  "seed",
  "shims",
  "locale",
  "overrides",
  "runtime",
  "limits",
  "codeGeneration",
  "name",
  "trust",
  "externalIsolation",
]);

const TOP_LEVEL_RESOLVED_FIELDS = new Set<string>([
  ...PROFILE_SECTIONS,
  "profile",
  "seed",
  "shims",
  "locale",
]);

function sectionFields(section: string) {
  const fields = SECTION_FIELD_SETS[section];
  if (!fields) {
    throw new Error(`unknown config section: ${section}`);
  }
  return fields;
}

function validateRecordKeys(
  record: JsonObject,
  field: string,
  allowed: ReadonlySet<string>
) {
  for (const key of Object.keys(record)) {
    if (UNSAFE_MERGE_KEYS.has(key)) {
      continue;
    }
    if (!allowed.has(key)) {
      throw new Error(`unknown ${field} field: ${key}`);
    }
  }
}

/** Validate and canonicalize a shim selection list. */
export function normalizeShims(
  value: JsonSerializable | undefined,
  field = "config.shims"
) {
  if (!Array.isArray(value) || types.isProxy(value) || value.length === 0) {
    throw new Error(`${field} must be a non-empty array`);
  }
  assertDataProperties(value, field);
  const names: string[] = [];
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !("value" in descriptor)) {
      throw new Error(`${field} must be a non-empty array`);
    }
    // SAFETY: the array was checked for own data properties above.
    const name = descriptor.value as JsonSerializable | undefined;
    if (typeof name !== "string") {
      throw new Error(`${field} must be a non-empty array`);
    }
    names.push(name);
  }
  return canonicalShims(names, field);
}

function canonicalShims(names: readonly string[], field: string) {
  const selected = new Set<string>();
  for (const name of names) {
    if (!DEFAULT_SHIMS.includes(name)) {
      throw new Error(
        name.length === 0
          ? `${field} must not contain an empty shim name`
          : `unknown shim: ${name}`
      );
    }
    selected.add(name);
  }
  return DEFAULT_SHIMS.filter((name) => selected.has(name));
}

function isPlainObjectValue(
  value: JsonSerializable | undefined
): value is JsonObject {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    types.isProxy(value)
  ) {
    return false;
  }
  try {
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
}

function requirePlainObject(
  value: JsonSerializable | undefined,
  field: string
): asserts value is JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${field} must be an object`);
  }
  if (types.isProxy(value)) {
    throw new Error(`${field} must be an object (proxy rejected)`);
  }
  if (!isPlainObjectValue(value)) {
    throw new Error(`${field} must be a plain object`);
  }
  assertDataProperties(value, field);
}

// oxlint-disable-next-line anti-slop/no-object-parameters -- JSON config records and arrays are validated at the host boundary
function assertDataProperties(
  target: JsonObject | readonly JsonSerializable[],
  field: string
) {
  let names: PropertyKey[];
  try {
    names = [
      ...Object.getOwnPropertyNames(target),
      ...Object.getOwnPropertySymbols(target),
    ];
  } catch (error) {
    throw new Error(`${field} must be a plain object`, { cause: error });
  }
  for (const name of names) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(target, name);
    } catch (error) {
      throw new Error(`${field} must be a plain object`, { cause: error });
    }
    if (!descriptor || !("value" in descriptor)) {
      throw new Error(`${field}.${String(name)} must be a data property`);
    }
  }
}

function readDataField(record: JsonObject, key: string) {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  let value: JsonSerializable | undefined;
  if (descriptor) {
    if (!("value" in descriptor)) {
      throw new Error(`config.${key} must be a data property`);
    }
    // SAFETY: descriptors of plain JSON configuration records hold JSON values.
    value = descriptor.value as JsonSerializable | undefined;
  }
  return value;
}

function cloneValue(
  value: JsonSerializable | undefined,
  field: string
): JsonSerializable | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`${field} must be a finite number`);
    }
    return value;
  }
  if (Array.isArray(value)) {
    return cloneArray(value, field);
  }
  if (typeof value === "object") {
    requirePlainObject(value, field);
    const result: JsonObject = {};
    for (const key of Object.keys(value)) {
      if (UNSAFE_MERGE_KEYS.has(key)) {
        continue;
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !("value" in descriptor)) {
        throw new Error(`${field}.${key} must be a data property`);
      }
      // SAFETY: plain config records hold JSON values in their data properties.
      const cloned = cloneValue(
        descriptor.value as JsonSerializable | undefined,
        `${field}.${key}`
      );
      Object.defineProperty(result, key, {
        value: cloned,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return result;
  }
  throw new Error(`${field} must be a JSON-serializable value`);
}

function cloneArray(value: readonly JsonSerializable[], field: string) {
  if (types.isProxy(value)) {
    throw new Error(`${field} must not be a proxy`);
  }
  let prototype: object | null;
  try {
    prototype = Object.getPrototypeOf(value);
  } catch (error) {
    throw new Error(`${field} must be a plain array`, { cause: error });
  }
  if (prototype !== Array.prototype) {
    throw new Error(`${field} must be a plain array`);
  }
  assertDataProperties(value, field);
  const result: JsonSerializable[] = [];
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor) {
      throw new Error(`${field}[${index}] must not be empty`);
    }
    if (!("value" in descriptor)) {
      throw new Error(`${field}[${index}] must be a data property`);
    }
    // SAFETY: plain JSON arrays hold JSON values in their data properties.
    const cloned = cloneValue(
      descriptor.value as JsonSerializable | undefined,
      `${field}[${index}]`
    );
    if (cloned === undefined) {
      throw new Error(`${field}[${index}] must be a JSON-serializable value`);
    }
    result.push(cloned);
  }
  return result;
}

function collectExplicitLocationKeys(
  value: JsonSerializable | undefined,
  field: string,
  keys: Set<string>
) {
  if (value === undefined || !isPlainObjectValue(value)) {
    return;
  }
  assertDataProperties(value, field);
  for (const key of Object.keys(value)) {
    if (LOCATION_FIELDS.has(key) && key !== "href") {
      keys.add(key);
    }
  }
}

function normalizeLocation(
  location: JsonObject,
  explicitKeys: ReadonlySet<string>
) {
  const href = location.href;
  if (typeof href !== "string" || href.length === 0) {
    throw new Error("config.location.href must be a non-empty string");
  }
  const url = URL.parse(href);
  if (!url) {
    throw new Error("config.location.href must be a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("config.location.href must use http or https");
  }
  const expected = locationFieldsFor(url);
  for (const [key, value] of Object.entries(expected)) {
    const current = location[key];
    if (current !== undefined && typeof current !== "string") {
      throw new Error(`config.location.${key} must be a string`);
    }
    if (explicitKeys.has(key) && current !== value) {
      throw new Error(`config.location.${key} must match config.location.href`);
    }
    location[key] = value;
  }
}

function locationFieldsFor(url: URL) {
  return {
    href: url.href,
    origin: url.origin,
    protocol: url.protocol,
    host: url.host,
    hostname: url.hostname,
    port: url.port,
    pathname: url.pathname,
    search: url.search,
    hash: url.hash,
    username: url.username,
    password: url.password,
  };
}

function deepMerge(target: JsonObject, source: JsonObject, field: string) {
  for (const key of Object.keys(source)) {
    if (UNSAFE_MERGE_KEYS.has(key)) {
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (!descriptor || !("value" in descriptor)) {
      throw new Error(`${field}.${key} must be a data property`);
    }
    // SAFETY: plain config records hold JSON values in their data properties.
    const value = descriptor.value as JsonSerializable | undefined;
    const current = Object.hasOwn(target, key) ? target[key] : undefined;
    if (Array.isArray(value)) {
      Object.defineProperty(target, key, {
        value: cloneValue(value, `${field}.${key}`),
        writable: true,
        enumerable: true,
        configurable: true,
      });
      continue;
    }
    if (value !== null && typeof value === "object") {
      requirePlainObject(value, `${field}.${key}`);
      let nested = isPlainObjectValue(current) ? current : undefined;
      if (!nested) {
        nested = {};
        Object.defineProperty(target, key, {
          value: nested,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
      deepMerge(nested, value, `${field}.${key}`);
      continue;
    }
    Object.defineProperty(target, key, {
      value: cloneValue(value, `${field}.${key}`),
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return target;
}

function requireRecord(value: JsonSerializable | undefined, field: string) {
  requirePlainObject(value, field);
  return value;
}

function requireFiniteNumber(
  value: JsonSerializable | undefined,
  field: string,
  options: { integer?: boolean; max?: number; min?: number } = {}
) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${field} must be a finite number`);
  }
  if (options.integer && !Number.isInteger(value)) {
    throw new Error(`${field} must be an integer`);
  }
  if (options.min !== undefined && value < options.min) {
    throw new Error(`${field} must be at least ${options.min}`);
  }
  if (options.max !== undefined && value > options.max) {
    throw new Error(`${field} must be at most ${options.max}`);
  }
  return value;
}

function requireString(
  value: JsonSerializable | undefined,
  field: string,
  nonEmpty = false
) {
  if (typeof value !== "string") {
    throw new Error(`${field} must be a string`);
  }
  if (nonEmpty && value.length === 0) {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value;
}

function requireBoolean(value: JsonSerializable | undefined, field: string) {
  if (typeof value !== "boolean") {
    throw new Error(`${field} must be a boolean`);
  }
  return value;
}

function optionalField(record: JsonObject, key: string) {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function optionalString(
  record: JsonObject,
  key: string,
  field: string,
  nonEmpty = false
) {
  const value = optionalField(record, key);
  if (value !== undefined) {
    requireString(value, `${field}.${key}`, nonEmpty);
  }
}

function optionalNumber(
  record: JsonObject,
  key: string,
  field: string,
  options: { integer?: boolean; max?: number; min?: number }
) {
  const value = optionalField(record, key);
  if (value !== undefined) {
    requireFiniteNumber(value, `${field}.${key}`, options);
  }
}

function optionalBooleans(record: JsonObject, field: string, keys: string[]) {
  for (const key of keys) {
    const value = optionalField(record, key);
    if (value !== undefined) {
      requireBoolean(value, `${field}.${key}`);
    }
  }
}

function validateClock(clock: JsonObject) {
  const mode = optionalField(clock, "mode");
  if (mode !== undefined && mode !== "virtual" && mode !== "real") {
    throw new Error("config.clock.mode must be 'virtual' or 'real'");
  }
  requireFiniteNumber(clock.startEpochMs, "config.clock.startEpochMs");
  requireFiniteNumber(
    clock.performanceOriginMs,
    "config.clock.performanceOriginMs",
    { min: 0 }
  );
  optionalNumber(clock, "timezoneOffsetMinutes", "config.clock", {
    integer: true,
    max: 840,
    min: -840,
  });
  for (const key of ["timezoneId", "timezoneShort", "timezoneName"]) {
    optionalString(clock, key, "config.clock", true);
  }
}

function validateNavigator(navigatorConfig: JsonObject) {
  requireString(navigatorConfig.userAgent, "config.navigator.userAgent", true);
  for (const key of [
    "appVersion",
    "appName",
    "appCodeName",
    "product",
    "productSub",
    "vendor",
    "vendorSub",
    "platform",
    "language",
    "oscpu",
    "buildID",
  ]) {
    optionalString(
      navigatorConfig,
      key,
      "config.navigator",
      key === "platform" || key === "language"
    );
  }
  optionalBooleans(navigatorConfig, "config.navigator", [
    "onLine",
    "cookieEnabled",
    "webdriver",
  ]);
  optionalNumber(navigatorConfig, "hardwareConcurrency", "config.navigator", {
    integer: true,
    max: 1024,
    min: 1,
  });
  optionalNumber(navigatorConfig, "deviceMemory", "config.navigator", {
    min: 0.25,
  });
  optionalNumber(navigatorConfig, "maxTouchPoints", "config.navigator", {
    integer: true,
    min: 0,
  });
  const doNotTrack = optionalField(navigatorConfig, "doNotTrack");
  if (doNotTrack !== undefined && doNotTrack !== null) {
    requireString(doNotTrack, "config.navigator.doNotTrack");
  }
  const languages = optionalField(navigatorConfig, "languages");
  if (
    languages !== undefined &&
    (!Array.isArray(languages) ||
      types.isProxy(languages) ||
      languages.length === 0)
  ) {
    throw new Error("config.navigator.languages must be a non-empty array");
  }
  const uaData = optionalField(navigatorConfig, "userAgentData");
  if (uaData !== undefined && uaData !== null) {
    validateUserAgentData(uaData);
  }
}

function validateUserAgentData(value: JsonSerializable | undefined) {
  const data = requireRecord(value, "config.navigator.userAgentData");
  const brands = optionalField(data, "brands");
  if (!Array.isArray(brands) || types.isProxy(brands) || brands.length === 0) {
    throw new Error(
      "config.navigator.userAgentData.brands must be a non-empty array"
    );
  }
  brands.forEach((entry, index) => {
    const field = `config.navigator.userAgentData.brands[${index}]`;
    const brand = requireRecord(entry, field);
    requireString(optionalField(brand, "brand"), `${field}.brand`);
    requireString(optionalField(brand, "version"), `${field}.version`);
  });
  optionalString(data, "platform", "config.navigator.userAgentData");
  optionalBooleans(data, "config.navigator.userAgentData", ["mobile"]);
}

function validateScreen(screenConfig: JsonObject) {
  for (const key of [
    "width",
    "height",
    "availWidth",
    "availHeight",
    "availLeft",
    "availTop",
    "innerWidth",
    "innerHeight",
  ]) {
    const value = optionalField(screenConfig, key);
    if (value !== undefined) {
      requireFiniteNumber(value, `config.screen.${key}`, {
        min: key === "availLeft" || key === "availTop" ? undefined : 0,
      });
    }
  }
  for (const key of ["colorDepth", "pixelDepth"]) {
    optionalNumber(screenConfig, key, "config.screen", {
      integer: true,
      max: 64,
      min: 1,
    });
  }
  optionalNumber(screenConfig, "devicePixelRatio", "config.screen", {
    min: 0.1,
  });
  const orientation = optionalField(screenConfig, "orientation");
  if (orientation === undefined) {
    return;
  }
  const record = requireRecord(orientation, "config.screen.orientation");
  const type = requireString(
    optionalField(record, "type"),
    "config.screen.orientation.type",
    true
  );
  if (
    ![
      "portrait-primary",
      "portrait-secondary",
      "landscape-primary",
      "landscape-secondary",
    ].includes(type)
  ) {
    throw new Error("config.screen.orientation.type is invalid");
  }
  optionalNumber(record, "angle", "config.screen.orientation", {
    max: 360,
    min: 0,
  });
}

function validateDocument(documentConfig: JsonObject) {
  for (const key of [
    "title",
    "referrer",
    "cookie",
    "readyState",
    "contentType",
    "characterSet",
    "compatMode",
  ]) {
    optionalString(
      documentConfig,
      key,
      "config.document",
      key === "contentType" || key === "characterSet"
    );
  }
  const readyState = optionalField(documentConfig, "readyState");
  if (
    readyState !== undefined &&
    (typeof readyState !== "string" ||
      !["loading", "interactive", "complete"].includes(readyState))
  ) {
    throw new Error("config.document.readyState is invalid");
  }
  const compatMode = optionalField(documentConfig, "compatMode");
  if (
    compatMode !== undefined &&
    compatMode !== "CSS1Compat" &&
    compatMode !== "BackCompat"
  ) {
    throw new Error("config.document.compatMode is invalid");
  }
}

function validateLocation(locationConfig: JsonObject) {
  const href = requireString(locationConfig.href, "config.location.href", true);
  const url = URL.parse(href);
  if (!url) {
    throw new Error("config.location.href must be a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("config.location.href must use http or https");
  }
  for (const [key, value] of Object.entries(locationFieldsFor(url))) {
    const current = optionalField(locationConfig, key);
    if (current === undefined) {
      continue;
    }
    requireString(current, `config.location.${key}`);
    if (current !== value) {
      throw new Error(`config.location.${key} must match config.location.href`);
    }
  }
}

function validateStorage(storage: JsonObject) {
  for (const key of ["local", "session"]) {
    const value = optionalField(storage, key);
    if (value === undefined) {
      continue;
    }
    const seed = requireRecord(value, `config.storage.${key}`);
    for (const name of Object.keys(seed)) {
      const entry = seed[name];
      if (
        typeof entry !== "string" &&
        typeof entry !== "boolean" &&
        !(typeof entry === "number" && Number.isFinite(entry))
      ) {
        throw new Error(
          `config.storage.${key}.${name} must be a string, finite number or boolean`
        );
      }
    }
  }
}

function validatePolicy(policy: JsonObject) {
  optionalBooleans(policy, "config.policy", [
    "cloakNative",
    "scrubStack",
    "captureStack",
    "freezeIntrinsics",
  ]);
  const codeGeneration = optionalField(policy, "codeGeneration");
  if (
    codeGeneration !== undefined &&
    codeGeneration !== "allow" &&
    codeGeneration !== "block" &&
    codeGeneration !== "blocked"
  ) {
    throw new Error("config.policy.codeGeneration is invalid");
  }
}

function validateOptionalSection(
  config: JsonObject,
  key: string,
  validate: (record: JsonObject) => void
) {
  const value = config[key];
  if (value === undefined) {
    return;
  }
  const record = requireRecord(value, `config.${key}`);
  validateRecordKeys(record, `config.${key}`, sectionFields(key));
  validate(record);
}
