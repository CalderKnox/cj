export const navigatorInstaller = Object.freeze({
  main: installNavigator,
  helpers: [
    navigatorDefinePlugins,
    navigatorDefineUserAgentData,
    navigatorDefineNetworkInformation,
    navigatorDefinePermissions,
    navigatorDefineMediaDevices,
    navigatorDefineStorageManager,
    navigatorDefineServiceWorkerContainer,
    navigatorDefineLocks,
    navigatorDefineGpu,
  ],
});

/**
 * navigator 安装器（注入 guest 执行）。
 *
 * 属性存在性按 profile 分支：Chrome 才暴露 deviceMemory / userAgentData /
 * connection，Firefox 才暴露 oscpu / buildID。这样
 * `'x' in navigator` 也与目标浏览器一致，而不是“所有 profile 都有一份
 * 返回 undefined 的访问器”。
 */
function installNavigator(g, config, h) {
  const spec = config.navigator;
  const profile = String(config.profile || "");
  const isChrome = profile.indexOf("chrome") === 0;
  const arrays = navigatorDefinePlugins(g, h, spec);
  const languages = Object.freeze((spec.languages || []).slice());
  const userAgentData = navigatorDefineUserAgentData(g, spec, h);
  const connection = isChrome ? navigatorDefineNetworkInformation(h) : null;
  const permissions = navigatorDefinePermissions(g, h);
  const mediaDevices = navigatorDefineMediaDevices(g, h);
  const storage = navigatorDefineStorageManager(g, h, config);
  const serviceWorker = navigatorDefineServiceWorkerContainer(g, h, config);
  const locks = navigatorDefineLocks(g, h);
  const gpu = isChrome ? navigatorDefineGpu(g, h) : null;
  const userActivation = {
    isActive: true,
    hasBeenActive: true,
  };

  for (const name of ["addEventListener", "removeEventListener"]) {
    userActivation[name] = h.mark(() => {}, name);
  }
  h.tag(userActivation, "UserActivation");

  const Navigator = h.defineClass("Navigator");
  const accessors = {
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
      return languages;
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
    get maxTouchPoints() {
      return spec.maxTouchPoints;
    },
    get plugins() {
      return arrays.pluginArray;
    },
    get mimeTypes() {
      return arrays.mimeTypeArray;
    },
    get permissions() {
      return permissions;
    },
    get mediaDevices() {
      return mediaDevices;
    },
    get storage() {
      return storage;
    },
    get serviceWorker() {
      return serviceWorker;
    },
  };

  function conditional(name, read) {
    Object.defineProperty(accessors, name, {
      get: read,
      enumerable: true,
      configurable: true,
    });
  }

  if (spec.webdriver !== undefined) {
    conditional("webdriver", () => spec.webdriver);
  }
  if (spec.doNotTrack !== undefined) {
    conditional("doNotTrack", () => spec.doNotTrack);
  }
  if (spec.deviceMemory !== undefined) {
    conditional("deviceMemory", () => spec.deviceMemory);
  }
  if (spec.oscpu !== undefined) {
    conditional("oscpu", () => spec.oscpu);
  }
  if (spec.buildID !== undefined) {
    conditional("buildID", () => spec.buildID);
  }
  if (userAgentData) {
    conditional("userAgentData", () => userAgentData);
  }
  if (connection) {
    conditional("connection", () => connection);
  }
  conditional("locks", () => locks);
  conditional("userActivation", () => userActivation);
  conditional("pdfViewerEnabled", () => true);
  if (gpu) {
    conditional("gpu", () => gpu);
  }

  h.accessors(Navigator.prototype, accessors);

  h.methods(Navigator.prototype, {
    javaEnabled() {
      return false;
    },
    sendBeacon() {
      return true;
    },
    vibrate() {
      return false;
    },
    getGamepads() {
      return [];
    },
  });

  const navigator = Object.create(Navigator.prototype);

  h.windowAccessors({
    get navigator() {
      return navigator;
    },
  });

  h.define(g, "Navigator", Navigator, { enumerable: true });
}

function navigatorDefinePlugins(g, h, spec) {
  const pluginData = new WeakMap();
  const Plugin = h.defineClass("Plugin");
  h.accessors(Plugin.prototype, {
    get name() {
      const data = pluginData.get(this);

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

  const MimeType = h.defineClass("MimeType");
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
      return pluginArray.length > 0 ? pluginArray.item(0) : null;
    },
  });

  const pluginNames = Array.isArray(spec.plugins)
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

  const plugins = [];

  const PluginArray = h.defineClass("PluginArray");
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
      const target = String(name);

      for (let i = 0; i < plugins.length; i++) {
        if (plugins[i].name === target) {
          return plugins[i];
        }
      }

      return null;
    },
    refresh() {},
  });
  const pluginArray = Object.create(PluginArray.prototype);

  for (let index = 0; index < pluginNames.length; index++) {
    const plugin = Object.create(Plugin.prototype);
    pluginData.set(plugin, { name: String(pluginNames[index]) });
    plugins.push(plugin);
    h.define(pluginArray, String(index), plugin, {
      writable: false,
      enumerable: true,
      configurable: true,
    });
  }

  const MimeTypeArray = h.defineClass("MimeTypeArray");
  h.accessors(MimeTypeArray.prototype, {
    get length() {
      return plugins.length > 0 ? 1 : 0;
    },
  });
  h.methods(MimeTypeArray.prototype, {
    item(index) {
      return Number(index) === 0 && plugins.length > 0
        ? Object.create(MimeType.prototype)
        : null;
    },
    namedItem(name) {
      return String(name) === "application/pdf" && plugins.length > 0
        ? Object.create(MimeType.prototype)
        : null;
    },
  });
  const mimeTypeArray = Object.create(MimeTypeArray.prototype);

  h.define(g, "Plugin", Plugin, { enumerable: true });
  h.define(g, "PluginArray", PluginArray, { enumerable: true });
  h.define(g, "MimeType", MimeType, { enumerable: true });
  h.define(g, "MimeTypeArray", MimeTypeArray, { enumerable: true });

  return { pluginArray, mimeTypeArray };
}

function navigatorDefineUserAgentData(g, spec, h) {
  if (!spec.userAgentData) {
    return null;
  }

  const brands = Object.freeze(
    spec.userAgentData.brands.map((entry) => {
      return Object.freeze({
        brand: String(entry.brand),
        version: String(entry.version),
      });
    })
  );
  const mobile = Boolean(spec.userAgentData.mobile);
  const platform = String(spec.userAgentData.platform);
  const fullVersionList = Object.freeze(
    brands.map((entry) => {
      return Object.freeze({
        brand: entry.brand,
        version: entry.version + ".0.0.0",
      });
    })
  );

  const NavigatorUAData = h.defineClass("NavigatorUAData");
  h.accessors(NavigatorUAData.prototype, {
    get brands() {
      return brands;
    },
    get mobile() {
      return mobile;
    },
    get platform() {
      return platform;
    },
  });
  h.methods(NavigatorUAData.prototype, {
    getHighEntropyValues(hints) {
      const values = {
        architecture: "x86",
        bitness: "64",
        brands: brands.slice(),
        fullVersionList: fullVersionList.slice(),
        mobile,
        model: "",
        platform,
        platformVersion: "14.0.0",
        uaFullVersion: fullVersionList.at(-1).version,
        wow64: false,
      };
      const result = {
        brands: brands.slice(),
        mobile,
        platform,
      };
      const requested = Array.isArray(hints) ? hints : [];
      for (const hint of requested) {
        if (Object.hasOwn(values, String(hint))) {
          result[String(hint)] = values[String(hint)];
        }
      }
      return Promise.resolve(result);
    },
    toJSON() {
      return { brands, mobile, platform };
    },
  });
  h.tag(NavigatorUAData.prototype, "NavigatorUAData");
  h.mark(NavigatorUAData, "NavigatorUAData");
  h.define(g, "NavigatorUAData", NavigatorUAData, { enumerable: true });

  return Object.create(NavigatorUAData.prototype);
}

function navigatorDefineNetworkInformation(h) {
  const NetworkInformation = h.defineClass("NetworkInformation");
  h.accessors(NetworkInformation.prototype, {
    get effectiveType() {
      return "4g";
    },
    get rtt() {
      return 50;
    },
    get downlink() {
      return 10;
    },
    get saveData() {
      return false;
    },
    get onchange() {
      return null;
    },
    set onchange(value) {
      void value;
    },
  });
  h.methods(NetworkInformation.prototype, {
    addEventListener() {},
    removeEventListener() {},
    toJSON() {
      return {
        effectiveType: "4g",
        rtt: 50,
        downlink: 10,
        saveData: false,
      };
    },
  });
  h.tag(NetworkInformation.prototype, "NetworkInformation");
  h.mark(NetworkInformation, "NetworkInformation");

  return Object.create(NetworkInformation.prototype);
}

function navigatorDefinePermissions(_g, h) {
  const Permissions = h.defineClass("Permissions");

  h.methods(Permissions.prototype, {
    query(descriptor) {
      const name = String((descriptor && descriptor.name) || "");
      const status = {
        name,
        state: "prompt",
        onchange: null,
        addEventListener() {},
        removeEventListener() {},
      };

      for (const key of ["addEventListener", "removeEventListener"]) {
        h.mark(status[key], key);
      }

      h.tag(status, "PermissionStatus");
      return Promise.resolve(status);
    },
  });
  h.tag(Permissions.prototype, "Permissions");
  h.mark(Permissions, "Permissions");

  return Object.create(Permissions.prototype);
}

function navigatorDefineMediaDevices(g, h) {
  const MediaDevices = h.defineClass("MediaDevices");

  h.methods(MediaDevices.prototype, {
    enumerateDevices() {
      return Promise.resolve([]);
    },
    getUserMedia() {
      return Promise.reject(
        g.DOMException
          ? new g.DOMException("Permission denied", "NotAllowedError")
          : new Error("NotAllowedError: Permission denied")
      );
    },
    getDisplayMedia() {
      return Promise.reject(
        g.DOMException
          ? new g.DOMException("Permission denied", "NotAllowedError")
          : new Error("NotAllowedError: Permission denied")
      );
    },
    getSupportedConstraints() {
      return {
        aspectRatio: true,
        deviceId: true,
        echoCancellation: true,
        facingMode: true,
        frameRate: true,
        groupId: true,
        height: true,
        sampleRate: true,
        width: true,
      };
    },
  });
  h.tag(MediaDevices.prototype, "MediaDevices");
  h.mark(MediaDevices, "MediaDevices");

  return Object.create(MediaDevices.prototype);
}

function navigatorDefineStorageManager(_g, h, config) {
  void config;
  const StorageManager = h.defineClass("StorageManager");

  h.methods(StorageManager.prototype, {
    estimate() {
      return Promise.resolve({ quota: 10 * 1024 * 1024 * 1024, usage: 0 });
    },
    persisted() {
      return Promise.resolve(false);
    },
    persist() {
      return Promise.resolve(false);
    },
  });
  h.tag(StorageManager.prototype, "StorageManager");
  h.mark(StorageManager, "StorageManager");

  return Object.create(StorageManager.prototype);
}

function navigatorDefineServiceWorkerContainer(g, h, config) {
  const scope = config.location.href.split("#")[0].split("?")[0];
  const registration = {
    scope,
    updateViaCache: "imports",
    installing: null,
    waiting: null,
    active: null,
    unregister() {
      return Promise.resolve(false);
    },
    update() {
      return Promise.reject(
        g.DOMException
          ? new g.DOMException("Service worker update failed", "NetworkError")
          : new Error("NetworkError: Service worker update failed")
      );
    },
    navigationPreload: {
      enabled: false,
      enable() {
        return Promise.resolve();
      },
      disable() {
        return Promise.resolve();
      },
    },
  };

  const ServiceWorkerContainer = h.defineClass("ServiceWorkerContainer");
  h.accessors(ServiceWorkerContainer.prototype, {
    get controller() {
      return null;
    },
    get ready() {
      return Promise.resolve(registration);
    },
  });
  h.methods(ServiceWorkerContainer.prototype, {
    register() {
      return Promise.resolve(registration);
    },
    getRegistration() {
      return Promise.resolve(undefined);
    },
    getRegistrations() {
      return Promise.resolve([]);
    },
    startMessages() {},
  });
  h.tag(ServiceWorkerContainer.prototype, "ServiceWorkerContainer");
  h.mark(ServiceWorkerContainer, "ServiceWorkerContainer");

  return Object.create(ServiceWorkerContainer.prototype);
}

function navigatorDefineLocks(g, h) {
  const LockManager = h.defineClass("LockManager");

  h.methods(LockManager.prototype, {
    request(name, options, callback) {
      let settings = options;
      let handler = callback;
      if (typeof options === "function") {
        handler = options;
        settings = {};
      }
      const lock = {
        name: String(name),
        mode: settings && settings.mode === "shared" ? "shared" : "exclusive",
      };
      return Promise.resolve().then(() => {
        return typeof handler === "function" ? handler(lock) : undefined;
      });
    },
    query() {
      return Promise.resolve({ held: [], pending: [] });
    },
  });
  h.tag(LockManager.prototype, "LockManager");
  h.mark(LockManager, "LockManager");

  if (g.LockManager === undefined) {
    h.define(g, "LockManager", LockManager, { enumerable: true });
  }

  return Object.create(LockManager.prototype);
}

function navigatorDefineGpu(g, h) {
  const GPU = h.defineClass("GPU");

  h.methods(GPU.prototype, {
    requestAdapter() {
      return Promise.resolve(null);
    },
    getPreferredCanvasFormat() {
      return "bgra8unorm";
    },
  });
  h.tag(GPU.prototype, "GPU");
  h.mark(GPU, "GPU");

  if (g.GPU === undefined) {
    h.define(g, "GPU", GPU, { enumerable: true });
  }

  return Object.create(GPU.prototype);
}
