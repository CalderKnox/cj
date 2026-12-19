import type {
  GuestCallback,
  GuestGlobal,
  GuestValue,
  HelperBag,
} from "./types.js";

/**
 * 定时器：全部接入确定性虚拟时钟。
 *
 * 定时器不会真实阻塞；宿主通过 `sandbox.advance(ms)` 推进时钟并按
 * `(at, id)` 顺序执行到期回调。`queueMicrotask` 使用 guest 原生
 * Promise 微任务队列。
 */
export function installTimers(
  g: GuestGlobal,
  config: { readonly clock: { readonly performanceOriginMs: number } },
  h: HelperBag
) {
  void config;

  const NativePromise = Promise;
  const promiseResolve = Promise.resolve;
  // oxlint-disable-next-line promise/spec-only -- captured native Promise method for the queueMicrotask boundary
  const promiseThen = Promise.prototype.then;
  const reflectApply = Reflect.apply;
  const defineProperty = Object.defineProperty;

  function enqueueMicrotask(callback: GuestCallback) {
    const resolved = reflectApply(promiseResolve, NativePromise, []);
    reflectApply(promiseThen, resolved, [callback]);
  }

  function appendValue(list: GuestValue[], value: GuestValue) {
    defineProperty(list, list.length, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }

  function collectArguments(args: IArguments, start: number) {
    const rest: GuestValue[] = [];

    for (let i = start; i < args.length; i++) {
      const item: GuestValue = args[i];
      appendValue(rest, item);
    }

    return rest;
  }

  h.operations(
    g,
    {
      setTimeout(fn: GuestValue) {
        return h.schedule(
          fn,
          arguments[1],
          collectArguments(arguments, 2),
          false
        );
      },
      setInterval(fn: GuestValue) {
        return h.schedule(
          fn,
          arguments[1],
          collectArguments(arguments, 2),
          true
        );
      },
      clearTimeout(id: GuestValue) {
        h.cancelTimer(id);
      },
      clearInterval(id: GuestValue) {
        h.cancelTimer(id);
      },
      setImmediate(fn: GuestValue) {
        return h.schedule(fn, 0, collectArguments(arguments, 1), false);
      },
      clearImmediate(id: GuestValue) {
        h.cancelTimer(id);
      },
      queueMicrotask(fn: GuestValue) {
        if (typeof fn !== "function") {
          throw new TypeError(
            "Failed to execute 'queueMicrotask': parameter 1 is not of type 'Function'."
          );
        }

        // SAFETY: the callback type was checked immediately above.
        enqueueMicrotask(fn as GuestCallback);
      },
      requestAnimationFrame(fn: GuestValue) {
        if (typeof fn !== "function") {
          throw new TypeError(
            "Failed to execute 'requestAnimationFrame': parameter 1 is not of type 'Function'."
          );
        }

        // SAFETY: the callback type was checked above.
        const callback = fn as GuestCallback;

        return h.schedule(
          () => {
            callback(h.now() - config.clock.performanceOriginMs);
          },
          16,
          [],
          false
        );
      },
      cancelAnimationFrame(id: GuestValue) {
        h.cancelTimer(id);
      },
      requestIdleCallback(fn: GuestValue) {
        if (typeof fn !== "function") {
          throw new TypeError(
            "Failed to execute 'requestIdleCallback': parameter 1 is not of type 'Function'."
          );
        }

        // SAFETY: the callback type was checked above.
        const callback = fn as GuestCallback;

        return h.schedule(
          () => {
            callback({
              didTimeout: false,
              timeRemaining() {
                return 50;
              },
            });
          },
          1,
          [],
          false
        );
      },
      cancelIdleCallback(id: GuestValue) {
        h.cancelTimer(id);
      },
    },
    { enumerable: true }
  );
}
