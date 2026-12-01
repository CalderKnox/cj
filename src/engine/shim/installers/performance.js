/**
 * performance：虚拟时钟驱动的 Performance 接口。
 *
 * `now()` 从 0 开始单调递增；宿主调用 `sandbox.advance(ms)` 后同步增长。
 */
export function installPerformance(g, config, h) {
  var Performance = h.defineClass("Performance");
  var origin = config.clock.performanceOriginMs;

  h.accessors(Performance.prototype, {
    get timeOrigin() {
      return origin;
    },
    get timing() {
      return {
        navigationStart: origin,
        unloadEventStart: 0,
        unloadEventEnd: 0,
        redirectStart: 0,
        redirectEnd: 0,
        fetchStart: origin,
        domainLookupStart: origin,
        domainLookupEnd: origin,
        connectStart: origin,
        connectEnd: origin,
        secureConnectionStart: origin,
        requestStart: origin,
        responseStart: origin,
        responseEnd: origin,
        domLoading: origin,
        domInteractive: origin,
        domContentLoadedEventStart: origin,
        domContentLoadedEventEnd: origin,
        domComplete: origin,
        loadEventStart: origin,
        loadEventEnd: origin,
      };
    },
    get navigation() {
      return { type: 0, redirectCount: 0 };
    },
    get memory() {
      return {
        jsHeapSizeLimit: 2172649472,
        totalJSHeapSize: 10000000,
        usedJSHeapSize: 8000000,
      };
    },
  });

  h.methods(Performance.prototype, {
    now() {
      return h.now() - origin;
    },
    mark() {},
    measure() {},
    clearMarks() {},
    clearMeasures() {},
    getEntries() {
      return [];
    },
    getEntriesByType() {
      return [];
    },
    getEntriesByName() {
      return [];
    },
    toJSON() {
      return { timeOrigin: origin };
    },
  });

  var performance = Object.create(Performance.prototype);

  h.windowAccessors({
    get performance() {
      return performance;
    },
  });

  h.define(g, "Performance", Performance, { enumerable: true });
}
