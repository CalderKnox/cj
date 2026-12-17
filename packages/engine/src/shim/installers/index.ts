import { installConsole } from "./console.js";
import { coreInstaller } from "./core.js";
import { cryptoInstaller } from "./crypto.js";
import { documentInstaller } from "./document.js";
import { eventsInstaller } from "./events.js";
import { intlInstaller } from "./intl.js";
import { installLocation } from "./location.js";
import { navigatorInstaller } from "./navigator.js";
import { networkInstaller } from "./network.js";
import { installPerformance } from "./performance.js";
import { platformInstaller } from "./platform.js";
import { installScreen } from "./screen.js";
import { stealthInstaller } from "./stealth.js";
import { installStorage } from "./storage.js";
import { installTimers } from "./timers.js";
import { webapiInstaller } from "./webapi.js";

/**
 * 可按名称组合的 shim 安装器。
 *
 * 值可以是单个函数（只注入主函数），也可以是
 * `{ main, helpers }`：`main` 在注入后调用，`helpers` 先作为同作用域函数
 * 声明注入。这样大体积的接口定义可以拆成多个 <240 行的函数，同时保持
 * 「注入源码自包含」。
 */
export const INSTALLERS = Object.freeze({
  core: coreInstaller,
  events: eventsInstaller,
  navigator: navigatorInstaller,
  location: installLocation,
  screen: installScreen,
  document: documentInstaller,
  storage: installStorage,
  timers: installTimers,
  performance: installPerformance,
  crypto: cryptoInstaller,
  console: installConsole,
  network: networkInstaller,
  intl: intlInstaller,
  platform: platformInstaller,
  webapi: webapiInstaller,
  stealth: stealthInstaller,
});

/** 已注册的 shim 名称。 */
export const INSTALLER_NAMES = Object.freeze(Object.keys(INSTALLERS));
