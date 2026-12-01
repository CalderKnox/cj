export const navigatorInstaller = Object.freeze({
  main: installNavigator,
  helpers: [navigatorDefinePlugins, navigatorDefineUserAgentData],
});

/**
 * navigator 安装器（注入 guest 执行）。
 */
function installNavigator(g, config, h) {
  var spec = config.navigator;
  var Navigator = h.defineClass("Navigator");
  var arrays = navigatorDefinePlugins(g, h, spec);
  var userAgentData = navigatorDefineUserAgentData(spec, h);

  h.accessors(Navigator.prototype, {
    get userAgent() {
      return spec.userAgent;
    },
    get appVersion() {
      return spec.appVersion;
    },
    get appName() {
      return spec.appName;
    },
    get appCodeName() {
      return spec.appCodeName;
    },
    get product() {
      return spec.product;
    },
    get productSub() {
      return spec.productSub;
    },
    get vendor() {
      return spec.vendor;
    },
    get vendorSub() {
      return spec.vendorSub;
    },
    get platform() {
      return spec.platform;
    },
    get language() {
      return spec.language;
    },
    get languages() {
      return spec.languages.slice();
    },
    get onLine() {
      return spec.onLine;
    },
    get cookieEnabled() {
      return spec.cookieEnabled;
    },
    get hardwareConcurrency() {
      return spec.hardwareConcurrency;
    },
    get deviceMemory() {
      return spec.deviceMemory;
    },
    get maxTouchPoints() {
      return spec.maxTouchPoints;
    },
    get webdriver() {
      return spec.webdriver;
    },
    get doNotTrack() {
      return spec.doNotTrack;
    },
    get oscpu() {
      return spec.oscpu;
    },
    get buildID() {
      return spec.buildID;
    },
    get plugins() {
      return arrays.pluginArray;
    },
    get mimeTypes() {
      return arrays.mimeTypeArray;
    },
    get connection() {
      return connection;
    },
    get userAgentData() {
      return userAgentData || undefined;
    },
  });

  h.methods(Navigator.prototype, {
    javaEnabled() {
      return false;
    },
    sendBeacon() {
      return false;
    },
    vibrate() {
      return true;
    },
    getGamepads() {
      return [];
    },
  });

  var connection = {
    effectiveType: "4g",
    rtt: 50,
    downlink: 10,
    saveData: false,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
  };
  for (var connectionKey in connection) {
    if (typeof connection[connectionKey] === "function") {
      h.mark(connection[connectionKey], connectionKey);
    }
  }

  var navigator = Object.create(Navigator.prototype);

  h.windowAccessors({
    get navigator() {
      return navigator;
    },
  });

  h.define(g, "Navigator", Navigator, { enumerable: true });
}

function navigatorDefinePlugins(g, h, spec) {
  var pluginData = new WeakMap();
  var Plugin = h.defineClass("Plugin");
  h.accessors(Plugin.prototype, {
    get name() {
      var data = pluginData.get(this);
      return data ? data.name : "";
    },
    get filename() {
      return "internal-pdf-viewer";
    },
    get description() {
      return "Portable Document Format";
    },
    get length() {
      return 1;
    },
  });
  h.methods(Plugin.prototype, {
    item() {
      return null;
    },
    namedItem() {
      return null;
    },
  });

  var MimeType = h.defineClass("MimeType");
  h.accessors(MimeType.prototype, {
    get type() {
      return "application/pdf";
    },
    get suffixes() {
      return "pdf";
    },
    get description() {
      return "Portable Document Format";
    },
    get enabledPlugin() {
      return pluginArray.item(0);
    },
  });

  var pluginNames = Array.isArray(spec.plugins)
    ? spec.plugins
    : String(spec.productSub) === "20030107"
      ? [
          "PDF Viewer",
          "Chrome PDF Viewer",
          "Chromium PDF Viewer",
          "Microsoft Edge PDF Viewer",
          "WebKit built-in PDF",
        ]
      : [];
  var plugins = [];

  var PluginArray = h.defineClass("PluginArray");
  h.accessors(PluginArray.prototype, {
    get length() {
      return plugins.length;
    },
  });
  h.methods(PluginArray.prototype, {
    item(index) {
      return plugins[Number(index)] || null;
    },
    namedItem(name) {
      var target = String(name);
      for (var i = 0; i < plugins.length; i++) {
        if (plugins[i].name === target) return plugins[i];
      }
      return null;
    },
    refresh() {},
  });
  var pluginArray = Object.create(PluginArray.prototype);

  for (var index = 0; index < pluginNames.length; index++) {
    var plugin = Object.create(Plugin.prototype);
    pluginData.set(plugin, { name: String(pluginNames[index]) });
    plugins.push(plugin);
  }

  var MimeTypeArray = h.defineClass("MimeTypeArray");
  h.accessors(MimeTypeArray.prototype, {
    get length() {
      return plugins.length > 0 ? 1 : 0;
    },
  });
  h.methods(MimeTypeArray.prototype, {
    item(index) {
      return Number(index) === 0 && plugins.length > 0 ? Object.create(MimeType.prototype) : null;
    },
    namedItem(name) {
      return String(name) === "application/pdf" && plugins.length > 0
        ? Object.create(MimeType.prototype)
        : null;
    },
  });
  var mimeTypeArray = Object.create(MimeTypeArray.prototype);

  h.define(g, "Plugin", Plugin, { enumerable: true });
  h.define(g, "PluginArray", PluginArray, { enumerable: true });
  h.define(g, "MimeType", MimeType, { enumerable: true });
  h.define(g, "MimeTypeArray", MimeTypeArray, { enumerable: true });

  return { pluginArray: pluginArray, mimeTypeArray: mimeTypeArray };
}

function navigatorDefineUserAgentData(spec, h) {
  if (!spec.userAgentData) return null;
  var brands = spec.userAgentData.brands.map(function (entry) {
    return { brand: String(entry.brand), version: String(entry.version) };
  });
  var data = {
    brands: brands,
    mobile: Boolean(spec.userAgentData.mobile),
    platform: String(spec.userAgentData.platform),
    getHighEntropyValues: function (hints) {
      void hints;
      return Promise.resolve({
        brands: brands.slice(),
        mobile: Boolean(spec.userAgentData.mobile),
        platform: String(spec.userAgentData.platform),
      });
    },
    toJSON: function () {
      return {
        brands: brands.slice(),
        mobile: Boolean(spec.userAgentData.mobile),
        platform: String(spec.userAgentData.platform),
      };
    },
  };
  h.mark(data.getHighEntropyValues, "getHighEntropyValues");
  h.mark(data.toJSON, "toJSON");
  return data;
}
