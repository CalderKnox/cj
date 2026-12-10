import type {
  GuestClass,
  GuestGlobal,
  GuestUrl,
  GuestValue,
  HelperBag,
} from "./types.js";

interface LocationConfig {
  readonly location: GuestUrl;
}

/**
 * location：基于配置 URL 的可变位置对象。
 *
 * `href` 的 setter 会重新解析 URL；`assign` / `replace` 与之等价。
 * 不触发任何网络行为。
 */
export function installLocation(
  g: GuestGlobal,
  config: LocationConfig,
  h: HelperBag
) {
  const Location: GuestClass = h.defineClass("Location");

  let state: GuestUrl = h.parseUrl(config.location.href) || {
    href: config.location.href,
    origin: config.location.origin,
    protocol: config.location.protocol,
    host: config.location.host,
    hostname: config.location.hostname,
    port: config.location.port,
    pathname: config.location.pathname,
    search: config.location.search,
    hash: config.location.hash,
    username: config.location.username,
    password: config.location.password,
  };

  function navigate(value: GuestValue) {
    const parsed = h.parseUrl(String(value), state.href);

    if (!parsed) {
      throw new TypeError(
        `Failed to set the 'href' property on 'Location': '${
          value
        }' is not a valid URL.`
      );
    }

    state = parsed;
  }

  h.accessors(Location.prototype, {
    get href() {
      return state.href;
    },
    set href(value) {
      navigate(value);
    },
    get origin() {
      return state.origin;
    },
    get protocol() {
      return state.protocol;
    },
    set protocol(value) {
      state.protocol = String(value);
    },
    get host() {
      return state.host;
    },
    set host(value) {
      state.host = String(value);
    },
    get hostname() {
      return state.hostname;
    },
    set hostname(value) {
      state.hostname = String(value);
    },
    get port() {
      return state.port;
    },
    set port(value) {
      state.port = String(value);
    },
    get pathname() {
      return state.pathname;
    },
    set pathname(value) {
      state.pathname = String(value);
    },
    get search() {
      return state.search;
    },
    set search(value) {
      const text = String(value);
      state.search = text && text.charAt(0) !== "?" ? `?${text}` : text;
    },
    get hash() {
      return state.hash;
    },
    set hash(value) {
      const text = String(value);
      state.hash = text && text.charAt(0) !== "#" ? `#${text}` : text;
    },
    get username() {
      return state.username;
    },
    get password() {
      return state.password;
    },
    get ancestorOrigins() {
      return [];
    },
  });

  h.methods(Location.prototype, {
    assign(url: GuestValue) {
      navigate(url);
    },
    replace(url: GuestValue) {
      navigate(url);
    },
    reload() {},
    toString() {
      return state.href;
    },
  });

  const location = Object.create(Location.prototype);

  h.windowAccessors({
    get location() {
      return location;
    },
    set location(value) {
      navigate(value);
    },
  });

  h.define(g, "Location", Location, { enumerable: true });
}
