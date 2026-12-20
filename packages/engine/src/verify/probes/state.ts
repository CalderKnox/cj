/* oxlint-disable anti-slop/no-object-parameters, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-unsafe-type-assertion, anti-slop/no-known-value-widening, anti-slop/require-safety-comment-for-type-assertion, typescript/method-signature-style, jsdoc-js/require-jsdoc, landmines/no-explicit-return-types -- guest probe state controller runs inside isolated realm */
import { types } from "node:util";

import type {
  EngineEvaluation,
  EngineSandbox,
} from "../../runtime/contracts.js";
import {
  probeStateIntrinsicBaseline,
  probeStateIntrinsicGraph,
} from "./intrinsics.js";

interface AccessorHandle {
  readonly target: object;
  readonly get: (this: object) => unknown;
  readonly set: ((this: object, value: unknown) => void) | null;
}

interface StorageHandle {
  readonly object: object;
  readonly getItem: (this: object, key: unknown) => unknown;
  readonly setItem: (this: object, key: unknown, value: unknown) => void;
  readonly clear: (this: object) => void;
}

interface StorageSnapshotEntry {
  readonly key: string;
  readonly value: unknown;
}

type StorageSnapshot = readonly { key: string; value: unknown }[];

function probeStateCore(
  g: Record<string, unknown>,
  probeStateIntrinsicBaseline: typeof import("./intrinsics.js").probeStateIntrinsicBaseline,
  probeStateIntrinsicGraph: typeof import("./intrinsics.js").probeStateIntrinsicGraph
) {
  const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  const getPrototypeOf = Object.getPrototypeOf;
  const defineProperty = Object.defineProperty;
  const deleteProperty = Reflect.deleteProperty;
  const reflectOwnKeys = Reflect.ownKeys;
  const reflectApply = Reflect.apply;
  const objectKeys = Object.keys;
  const objectIs = Object.is;
  const createObject = Object.create;
  const ProxyCtor = Proxy;
  const stringSplit = String.prototype.split;
  const stringSlice = String.prototype.slice;
  const stringIndexOf = String.prototype.indexOf;
  const stringTrim = String.prototype.trim;
  const createNull = () => createObject(null);

  function splitString(value: string, separator: string) {
    return reflectApply(stringSplit, value, [separator]) as string[];
  }

  function sliceString(value: string, start: number, end?: number) {
    return reflectApply(
      stringSlice,
      value,
      end === undefined ? [start] : [start, end]
    ) as string;
  }

  function indexOfString(value: string, search: string) {
    return reflectApply(stringIndexOf, value, [search]) as number;
  }

  function trimString(value: string) {
    return reflectApply(stringTrim, value, []) as string;
  }

  interface DescriptorEntry {
    name: PropertyKey;
    descriptor: PropertyDescriptor;
  }

  const baselineNames = reflectOwnKeys(g);
  const baselineSet = createNull() as Record<string, true>;
  const baselineSymbols: symbol[] = [];
  const baselineDescriptors: DescriptorEntry[] = [];

  for (let index = 0; index < baselineNames.length; index++) {
    const name = baselineNames[index] as string | symbol;
    const descriptor = getOwnPropertyDescriptor(g, name);
    if (typeof name === "string") {
      baselineSet[name] = true;
    } else {
      baselineSymbols[baselineSymbols.length] = name;
    }
    if (descriptor) {
      baselineDescriptors[baselineDescriptors.length] = {
        name,
        descriptor,
      };
    }
  }

  function isBaselineGlobalKey(key: string | symbol) {
    if (typeof key === "string") {
      return baselineSet[key] === true;
    }
    for (let index = 0; index < baselineSymbols.length; index++) {
      if (baselineSymbols[index] === key) {
        return true;
      }
    }
    return false;
  }

  function findDescriptor(target: unknown, key: string) {
    let current: unknown = target;
    while (current && typeof current === "object") {
      const descriptor = getOwnPropertyDescriptor(current, key);
      if (descriptor) {
        return descriptor;
      }
      current = getPrototypeOf(current);
    }
    return null;
  }

  function captureAccessor(target: unknown, key: string) {
    if (!target || typeof target !== "object") {
      return null;
    }
    const descriptor = findDescriptor(target, key);
    if (
      !descriptor ||
      typeof descriptor.get !== "function" ||
      (descriptor.set !== undefined && typeof descriptor.set !== "function")
    ) {
      return null;
    }
    return {
      target,
      get: descriptor.get,
      set: (descriptor.set ?? null) as
        | ((this: object, value: unknown) => void)
        | null,
    } satisfies AccessorHandle;
  }

  function accessorValue(handle: AccessorHandle | null) {
    if (!handle) {
      return null;
    }
    try {
      return reflectApply(handle.get, handle.target, []);
    } catch {
      return null;
    }
  }

  function writeAccessor(handle: AccessorHandle | null, value: unknown) {
    if (!handle) {
      return true;
    }
    if (!handle.set) {
      return false;
    }
    try {
      reflectApply(handle.set, handle.target, [value]);
      return true;
    } catch (error) {
      void error;
      return false;
    }
  }

  const documentObject = g.document;
  const cookieHandle = captureAccessor(documentObject, "cookie");
  const titleHandle = captureAccessor(documentObject, "title");
  const locationObject = g.location;
  const locationHrefHandle = captureAccessor(locationObject, "href");
  const windowNameHandle = captureAccessor(g, "name");
  const baselineCookie = accessorValue(cookieHandle);
  const baselineTitle = accessorValue(titleHandle);
  const baselineHref = accessorValue(locationHrefHandle);
  const baselineName = accessorValue(windowNameHandle);

  function descriptorMatches(
    current: PropertyDescriptor | undefined,
    baseline: PropertyDescriptor
  ) {
    if (!current) {
      return false;
    }
    if (
      current.enumerable !== baseline.enumerable ||
      current.configurable !== baseline.configurable
    ) {
      return false;
    }
    const currentData = "value" in current;
    const baselineData = "value" in baseline;
    if (currentData !== baselineData) {
      return false;
    }
    if (currentData) {
      return (
        current.writable === baseline.writable &&
        objectIs(current.value, baseline.value)
      );
    }
    return current.get === baseline.get && current.set === baseline.set;
  }

  const { restoreIntrinsics } = probeStateIntrinsicBaseline(
    g,
    descriptorMatches,
    probeStateIntrinsicGraph
  );

  function restoreGlobals() {
    let restored = true;
    const currentNames = reflectOwnKeys(g);
    for (let index = 0; index < currentNames.length; index++) {
      const name = currentNames[index] as string | symbol;
      if (isBaselineGlobalKey(name)) {
        continue;
      }
      const descriptor = getOwnPropertyDescriptor(g, name);
      if (descriptor && descriptor.configurable) {
        try {
          deleteProperty(g, name);
        } catch (error) {
          void error;
          restored = false;
        }
      }
      if (getOwnPropertyDescriptor(g, name)) {
        restored = false;
      }
    }
    for (let index = 0; index < baselineDescriptors.length; index++) {
      const entry = baselineDescriptors[index] as DescriptorEntry;
      const current = getOwnPropertyDescriptor(g, entry.name);
      if (descriptorMatches(current, entry.descriptor)) {
        continue;
      }
      try {
        defineProperty(g, entry.name, entry.descriptor);
      } catch (error) {
        void error;
        restored = false;
      }
      if (
        !descriptorMatches(
          getOwnPropertyDescriptor(g, entry.name),
          entry.descriptor
        )
      ) {
        restored = false;
      }
    }
    return restored;
  }

  return {
    getOwnPropertyDescriptor,
    getPrototypeOf,
    defineProperty,
    reflectApply,
    objectKeys,
    objectIs,
    ProxyCtor,
    splitString,
    sliceString,
    indexOfString,
    trimString,
    accessorValue,
    writeAccessor,
    descriptorMatches,
    restoreIntrinsics,
    restoreGlobals,
    cookieHandle,
    baselineCookie,
    titleHandle,
    baselineTitle,
    locationHrefHandle,
    baselineHref,
    windowNameHandle,
    baselineName,
  };
}

function probeStateResources(
  g: Record<string, unknown>,
  core: ReturnType<typeof probeStateCore>
) {
  const {
    getOwnPropertyDescriptor,
    getPrototypeOf,
    defineProperty,
    reflectApply,
    objectKeys,
    objectIs,
    splitString,
    sliceString,
    indexOfString,
    trimString,
    accessorValue,
    writeAccessor,
    descriptorMatches,
    cookieHandle,
    baselineCookie,
    titleHandle,
    baselineTitle,
    locationHrefHandle,
    baselineHref,
    windowNameHandle,
    baselineName,
  } = core;
  function captureStorage(name: string) {
    const value = g[name];
    if (!value || typeof value !== "object") {
      return null;
    }
    const prototype = getPrototypeOf(value);
    if (!prototype || typeof prototype !== "object") {
      return null;
    }
    const getItem = getOwnPropertyDescriptor(prototype, "getItem")?.value;
    const setItem = getOwnPropertyDescriptor(prototype, "setItem")?.value;
    const clear = getOwnPropertyDescriptor(prototype, "clear")?.value;
    if (
      typeof getItem !== "function" ||
      typeof setItem !== "function" ||
      typeof clear !== "function"
    ) {
      return null;
    }
    return {
      object: value,
      getItem,
      setItem,
      clear,
    } as StorageHandle;
  }

  function snapshotStorage(handle: StorageHandle | null) {
    if (!handle) {
      return [];
    }
    const entries: StorageSnapshotEntry[] = [];
    try {
      const keys = objectKeys(handle.object);
      for (let index = 0; index < keys.length; index++) {
        const key = keys[index] as string;
        entries[entries.length] = {
          key,
          value: reflectApply(handle.getItem, handle.object, [key]),
        };
      }
    } catch (error) {
      void error;
    }
    return entries;
  }

  function restoreStorage(
    handle: StorageHandle | null,
    entries: StorageSnapshot
  ) {
    if (!handle) {
      return true;
    }
    try {
      reflectApply(handle.clear, handle.object, []);
      for (let index = 0; index < entries.length; index++) {
        const entry = entries[index] as StorageSnapshotEntry;
        reflectApply(handle.setItem, handle.object, [entry.key, entry.value]);
      }
    } catch (error) {
      void error;
      return false;
    }
    if (objectKeys(handle.object).length !== entries.length) {
      return false;
    }
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index] as StorageSnapshotEntry;
      if (
        !objectIs(
          reflectApply(handle.getItem, handle.object, [entry.key]),
          entry.value
        )
      ) {
        return false;
      }
    }
    return true;
  }

  const localStorageHandle = captureStorage("localStorage");
  const sessionStorageHandle = captureStorage("sessionStorage");
  const localStorageSnapshot = snapshotStorage(localStorageHandle);
  const sessionStorageSnapshot = snapshotStorage(sessionStorageHandle);

  const historyObject = g.history;
  const historyStateDescriptor =
    historyObject && typeof historyObject === "object"
      ? getOwnPropertyDescriptor(historyObject, "state")
      : undefined;

  function splitCookie(value: unknown) {
    if (typeof value !== "string" || value.length === 0) {
      return [];
    }
    const segments: string[] = [];
    const raw = splitString(value, ";");
    for (let index = 0; index < raw.length; index++) {
      const segment = trimString(raw[index] as string);
      if (segment.length > 0) {
        segments[segments.length] = segment;
      }
    }
    return segments;
  }

  function cookieName(segment: string) {
    const equals = indexOfString(segment, "=");
    return trimString(equals < 0 ? segment : sliceString(segment, 0, equals));
  }

  function restoreCookie() {
    if (!cookieHandle) {
      return true;
    }
    let restored = true;
    const current = accessorValue(cookieHandle);
    if (current === baselineCookie) {
      return true;
    }
    const currentSegments = splitCookie(current);
    for (let index = 0; index < currentSegments.length; index++) {
      const name = cookieName(currentSegments[index] as string);
      if (name.length > 0) {
        restored =
          writeAccessor(
            cookieHandle,
            `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT`
          ) && restored;
      }
    }
    const baselineSegments = splitCookie(baselineCookie);
    for (let index = 0; index < baselineSegments.length; index++) {
      restored =
        writeAccessor(cookieHandle, baselineSegments[index]) && restored;
    }
    return restored && accessorValue(cookieHandle) === baselineCookie;
  }

  function restoreResources() {
    let restored =
      restoreStorage(localStorageHandle, localStorageSnapshot) &&
      restoreStorage(sessionStorageHandle, sessionStorageSnapshot) &&
      restoreCookie();
    if (
      accessorValue(titleHandle) !== baselineTitle &&
      (!writeAccessor(titleHandle, baselineTitle) ||
        accessorValue(titleHandle) !== baselineTitle)
    ) {
      restored = false;
    }
    if (
      accessorValue(locationHrefHandle) !== baselineHref &&
      (!writeAccessor(locationHrefHandle, baselineHref) ||
        accessorValue(locationHrefHandle) !== baselineHref)
    ) {
      restored = false;
    }
    if (
      accessorValue(windowNameHandle) !== baselineName &&
      (!writeAccessor(windowNameHandle, baselineName) ||
        accessorValue(windowNameHandle) !== baselineName)
    ) {
      restored = false;
    }
    if (
      historyStateDescriptor &&
      historyObject &&
      typeof historyObject === "object"
    ) {
      const current = getOwnPropertyDescriptor(historyObject, "state");
      if (!descriptorMatches(current, historyStateDescriptor)) {
        try {
          defineProperty(historyObject, "state", historyStateDescriptor);
        } catch (error) {
          void error;
          restored = false;
        }
        if (
          !descriptorMatches(
            getOwnPropertyDescriptor(historyObject, "state"),
            historyStateDescriptor
          )
        ) {
          restored = false;
        }
      }
    }
    return restored;
  }

  return { restoreResources };
}

function probeStateTimers(
  g: Record<string, unknown>,
  core: ReturnType<typeof probeStateCore>
) {
  const {
    getOwnPropertyDescriptor,
    defineProperty,
    reflectApply,
    descriptorMatches,
    ProxyCtor,
  } = core;
  const clearTimeoutFn = g.clearTimeout;
  const clearIntervalFn = g.clearInterval;
  const cancelAnimationFrameFn = g.cancelAnimationFrame;
  const cancelIdleCallbackFn = g.cancelIdleCallback;
  const timerNames = [
    "setTimeout",
    "setInterval",
    "setImmediate",
    "requestAnimationFrame",
    "requestIdleCallback",
  ];
  let timerDescriptors: (PropertyDescriptor | undefined)[] = [];
  let trackedTimers: unknown[] = [];

  function installTimerProxy(
    name: string,
    descriptor: PropertyDescriptor | undefined
  ) {
    const original = g[name];
    if (
      typeof original !== "function" ||
      !descriptor ||
      !("value" in descriptor) ||
      descriptor.configurable === false
    ) {
      return;
    }
    const trackedProxy = new ProxyCtor(original, {
      apply(target, thisArg, args) {
        const id = reflectApply(target, thisArg, args);
        trackedTimers[trackedTimers.length] = id;
        return id;
      },
    });
    try {
      defineProperty(g, name, {
        value: trackedProxy,
        writable: descriptor.writable !== false,
        enumerable: descriptor.enumerable === true,
        configurable: true,
      });
    } catch (error) {
      void error;
    }
  }

  function restoreTimer(index: number) {
    const descriptor = timerDescriptors[index];
    const name = timerNames[index];
    if (!descriptor || !name) {
      return true;
    }
    try {
      defineProperty(g, name, descriptor);
    } catch (error) {
      void error;
      return false;
    }
    return descriptorMatches(getOwnPropertyDescriptor(g, name), descriptor);
  }

  function cancelTimerFn(fn: unknown, id: unknown) {
    if (typeof fn !== "function") {
      return;
    }
    try {
      reflectApply(fn, g, [id]);
    } catch (error) {
      void error;
    }
  }

  return {
    begin() {
      trackedTimers = [];
      timerDescriptors = [];
      for (let index = 0; index < timerNames.length; index++) {
        const name = timerNames[index] as string;
        const descriptor = getOwnPropertyDescriptor(g, name);
        timerDescriptors[index] = descriptor;
        installTimerProxy(name, descriptor);
      }
    },
    end() {
      for (let index = 0; index < trackedTimers.length; index++) {
        const id = trackedTimers[index];
        cancelTimerFn(clearTimeoutFn, id);
        cancelTimerFn(clearIntervalFn, id);
        cancelTimerFn(cancelAnimationFrameFn, id);
        cancelTimerFn(cancelIdleCallbackFn, id);
      }
      trackedTimers = [];
      let restored = true;
      for (let index = 0; index < timerNames.length; index++) {
        restored = restoreTimer(index) && restored;
      }
      return restored;
    },
  };
}

/**
 * Guest-side probe state controller. The function is stringified and evaluated
 * inside the sandbox, so it must not reference host bindings.
 *
 * It captures intrinsics, global descriptors, storage snapshots, cookie/title/
 * location accessors and timer originals at installation time. `begin()` arms
 * transparent timer proxies; `end()` cancels tracked timers and restores all
 * window state through the captured intrinsics.
 */
export function probeStateController(
  g: Record<string, unknown>,
  probeStateIntrinsicBaseline: typeof import("./intrinsics.js").probeStateIntrinsicBaseline,
  probeStateIntrinsicGraph: typeof import("./intrinsics.js").probeStateIntrinsicGraph
) {
  const core = probeStateCore(
    g,
    probeStateIntrinsicBaseline,
    probeStateIntrinsicGraph
  );
  const resources = probeStateResources(g, core);
  const timers = probeStateTimers(g, core);

  return {
    begin() {
      timers.begin();
      return 0;
    },
    end() {
      const timersRestored = timers.end();
      const intrinsicsRestored = core.restoreIntrinsics();
      const globalsRestored = core.restoreGlobals();
      const resourcesRestored = resources.restoreResources();
      return timersRestored &&
        intrinsicsRestored &&
        globalsRestored &&
        resourcesRestored
        ? 1
        : 0;
    },
  };
}
export interface ProbeStateController {
  readonly begin: () => void;
  readonly end: () => boolean;
}

interface InstalledController {
  readonly handle: import("../../runtime/contracts.js").EngineHandle;
}

function readOutcomeOwnField(outcome: unknown, key: string) {
  if (
    typeof outcome !== "object" ||
    outcome === null ||
    types.isProxy(outcome)
  ) {
    return null;
  }

  try {
    const descriptor = Object.getOwnPropertyDescriptor(outcome, key);

    if (!descriptor) {
      return { present: false, value: undefined };
    }

    if (!("value" in descriptor)) {
      return null;
    }

    return { present: true, value: descriptor.value };
  } catch {
    return null;
  }
}

function isCleanInstallOutcome(outcome: unknown) {
  const ok = readOutcomeOwnField(outcome, "ok");
  const truncated = readOutcomeOwnField(outcome, "truncated");
  const timedOut = readOutcomeOwnField(outcome, "timedOut");

  return (
    ok !== null &&
    ok.present &&
    ok.value === true &&
    truncated !== null &&
    truncated.value !== true &&
    timedOut !== null &&
    timedOut.value !== true
  );
}

function isControllerRestoredOutcome(outcome: unknown) {
  const ok = readOutcomeOwnField(outcome, "ok");
  const value = readOutcomeOwnField(outcome, "value");

  return (
    ok !== null &&
    ok.present &&
    ok.value === true &&
    value !== null &&
    value.present &&
    value.value === 1
  );
}

function invokeController(
  sandbox: EngineSandbox,
  handle: InstalledController["handle"]
) {
  try {
    return sandbox.invokeCaptured(handle);
  } catch (error) {
    return {
      ok: false,
      error: {
        name: "SandboxError",
        message: error instanceof Error ? error.message : String(error),
      },
    } as EngineEvaluation;
  }
}

function captureHandle(sandbox: EngineSandbox, name: string) {
  try {
    return sandbox.captureGlobal(name);
  } catch {
    return null;
  }
}

function installGuestController(sandbox: EngineSandbox) {
  const source = `(function () {
    var probeStateIntrinsicBaseline = (${probeStateIntrinsicBaseline.toString()});
    var probeStateIntrinsicGraph = (${probeStateIntrinsicGraph.toString()});
    var probeStateCore = (${probeStateCore.toString()});
    var probeStateResources = (${probeStateResources.toString()});
    var probeStateTimers = (${probeStateTimers.toString()});
    var controller = (${probeStateController.toString()})(globalThis, probeStateIntrinsicBaseline, probeStateIntrinsicGraph);
    globalThis.__cj_probe_begin = controller.begin;
    globalThis.__cj_probe_end = controller.end;
    return typeof controller.begin === "function" && typeof controller.end === "function";
  })()`;

  let installed;

  try {
    installed = sandbox.evaluate(source);
  } catch {
    return null;
  }

  if (!isCleanInstallOutcome(installed)) {
    return null;
  }

  const begin = captureHandle(sandbox, "__cj_probe_begin");
  const end = captureHandle(sandbox, "__cj_probe_end");

  if (!begin || !end) {
    return null;
  }

  return { begin: { handle: begin }, end: { handle: end } };
}

/**
 * Install the guest-side state controller and return host callbacks that invoke
 * its `begin`/`end` closures without exposing temporary globals to probes.
 */
export function createProbeStateController(sandbox: EngineSandbox) {
  if (
    typeof sandbox.captureGlobal !== "function" ||
    typeof sandbox.invokeCaptured !== "function"
  ) {
    return null;
  }

  const installed = installGuestController(sandbox);

  if (!installed) {
    return null;
  }

  return {
    begin: () => {
      invokeController(sandbox, installed.begin.handle);
    },
    end: () => {
      const outcome = invokeController(sandbox, installed.end.handle);
      return isControllerRestoredOutcome(outcome);
    },
  } satisfies ProbeStateController;
}
