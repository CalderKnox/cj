/**
 * 定时器：全部接入确定性虚拟时钟。
 *
 * 定时器不会真实阻塞；宿主通过 `sandbox.advance(ms)` 推进时钟并按
 * `(at, id)` 顺序执行到期回调。`queueMicrotask` 使用 guest 原生
 * Promise 微任务队列。
 */
export function installTimers(g, config, h) {
  void config;

  function collectArguments(args, start) {
    const rest = [];

    for (let i = start; i < args.length; i++) {
      rest.push(args[i]);
    }

    return rest;
  }

  h.operations(
    g,
    {
      setTimeout(fn) {
        return h.schedule(
          fn,
          arguments[1],
          collectArguments(arguments, 2),
          false
        );
      },
      setInterval(fn) {
        return h.schedule(
          fn,
          arguments[1],
          collectArguments(arguments, 2),
          true
        );
      },
      clearTimeout(id) {
        h.cancelTimer(id);
      },
      clearInterval(id) {
        h.cancelTimer(id);
      },
      setImmediate(fn) {
        return h.schedule(fn, 0, collectArguments(arguments, 1), false);
      },
      clearImmediate(id) {
        h.cancelTimer(id);
      },
      queueMicrotask(fn) {
        if (typeof fn !== "function") {
          throw new TypeError(
            "Failed to execute 'queueMicrotask': parameter 1 is not of type 'Function'."
          );
        }

        Promise.resolve().then(fn);
      },
      requestAnimationFrame(fn) {
        if (typeof fn !== "function") {
          throw new TypeError(
            "Failed to execute 'requestAnimationFrame': parameter 1 is not of type 'Function'."
          );
        }

        return h.schedule(
          () => {
            fn(h.now() - config.clock.performanceOriginMs);
          },
          16,
          [],
          false
        );
      },
      cancelAnimationFrame(id) {
        h.cancelTimer(id);
      },
      requestIdleCallback(fn) {
        if (typeof fn !== "function") {
          throw new TypeError(
            "Failed to execute 'requestIdleCallback': parameter 1 is not of type 'Function'."
          );
        }

        return h.schedule(
          () => {
            fn({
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
      cancelIdleCallback(id) {
        h.cancelTimer(id);
      },
    },
    { enumerable: true }
  );
}
