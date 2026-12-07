/**
 * performance：虚拟时钟驱动的 Performance 接口。
 *
 * `now()` 从 0 开始单调递增；宿主调用 `sandbox.advance(ms)` 后同步增长。
 * timing / navigation 使用独立类，避免 `Object.prototype.toString` 暴露
 * 普通对象形状。
 */
export function installPerformance(g, config, h) {
  // quickjs-wasi 基于 QuickJS-NG，原生就带一个 `performance` 全局。它的
  // 插入位置早于所有 shim，会让 Object.keys(window) 的顺序与 V8 不一致；
  // 先删除原生属性，再由本 installer 按统一的 shim 顺序重新定义。
  try {
    delete g.performance;
  } catch (error) {
    void error;
  }

  const origin = config.clock.performanceOriginMs;
  const Performance = h.defineClass("Performance");
  const PerformanceTiming = h.defineClass("PerformanceTiming");
  const PerformanceNavigation = h.defineClass("PerformanceNavigation");
  const PerformanceEntry = h.defineClass("PerformanceEntry");
  const marks = new Map();
  const measures = [];

  function timingFields() {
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
  }

  const timing = timingFields();

  for (const name of Object.keys(timing)) {
    h.accessor(PerformanceTiming.prototype, name, {
      get() {
        return timing[name];
      },
    });
  }
  h.tag(PerformanceTiming.prototype, "PerformanceTiming");
  h.methods(PerformanceTiming.prototype, {
    toJSON() {
      return { ...timing };
    },
  });

  h.accessors(PerformanceNavigation.prototype, {
    get type() {
      return 0;
    },
    get redirectCount() {
      return 0;
    },
  });
  h.tag(PerformanceNavigation.prototype, "PerformanceNavigation");
  h.methods(PerformanceNavigation.prototype, {
    toJSON() {
      return { type: 0, redirectCount: 0 };
    },
  });

  h.accessors(PerformanceEntry.prototype, {
    get name() {
      return "";
    },
    get entryType() {
      return "";
    },
    get startTime() {
      return 0;
    },
    get duration() {
      return 0;
    },
  });
  h.methods(PerformanceEntry.prototype, {
    toJSON() {
      return {
        name: this.name,
        entryType: this.entryType,
        startTime: this.startTime,
        duration: this.duration,
      };
    },
  });
  h.tag(PerformanceEntry.prototype, "PerformanceEntry");

  h.accessors(Performance.prototype, {
    get timeOrigin() {
      return origin;
    },
    get timing() {
      return timingInstance;
    },
    get navigation() {
      return navigationInstance;
    },
    get memory() {
      return {
        jsHeapSizeLimit: 2_172_649_472,
        totalJSHeapSize: 10_000_000,
        usedJSHeapSize: 8_000_000,
      };
    },
  });

  function createEntry(name, entryType, startTime, duration) {
    const entry = Object.create(PerformanceEntry.prototype);
    h.define(entry, "name", String(name), {
      writable: false,
      enumerable: true,
      configurable: true,
    });
    h.define(entry, "entryType", entryType, {
      writable: false,
      enumerable: true,
      configurable: true,
    });
    h.define(entry, "startTime", startTime, {
      writable: false,
      enumerable: true,
      configurable: true,
    });
    h.define(entry, "duration", duration, {
      writable: false,
      enumerable: true,
      configurable: true,
    });
    h.tag(
      entry,
      entryType === "mark" ? "PerformanceMark" : "PerformanceMeasure"
    );
    return entry;
  }

  h.methods(Performance.prototype, {
    now() {
      return h.now() - origin;
    },
    mark(name) {
      if (name === undefined) {
        throw new TypeError(
          "Failed to execute 'mark' on 'Performance': 1 argument required."
        );
      }
      const entry = createEntry(name, "mark", h.now() - origin, 0);
      marks.set(String(name), entry);
      return entry;
    },
    measure(name, startMark, endMark) {
      const label = String(name);
      let start = 0;
      let end = h.now() - origin;

      if (typeof startMark === "string" && marks.has(startMark)) {
        start = marks.get(startMark).startTime;
      }
      if (typeof endMark === "string" && marks.has(endMark)) {
        end = marks.get(endMark).startTime;
      }

      const entry = createEntry(
        label,
        "measure",
        start,
        Math.max(0, end - start)
      );
      measures.push(entry);
      return entry;
    },
    clearMarks(name) {
      if (name === undefined) {
        marks.clear();
        return;
      }
      marks.delete(String(name));
    },
    clearMeasures(name) {
      if (name === undefined) {
        measures.length = 0;
        return;
      }
      const label = String(name);
      for (let index = measures.length - 1; index >= 0; index--) {
        if (measures[index].name === label) {
          measures.splice(index, 1);
        }
      }
    },
    getEntries() {
      return [...marks.values(), ...measures];
    },
    getEntriesByType(entryType) {
      const type = String(entryType);
      return this.getEntries().filter((entry) => entry.entryType === type);
    },
    getEntriesByName(name, entryType) {
      const label = String(name);
      return this.getEntries().filter((entry) => {
        return (
          entry.name === label &&
          (entryType === undefined || entry.entryType === String(entryType))
        );
      });
    },
    toJSON() {
      return { timeOrigin: origin };
    },
  });

  const timingInstance = Object.create(PerformanceTiming.prototype);
  const navigationInstance = Object.create(PerformanceNavigation.prototype);
  const performance = Object.create(Performance.prototype);

  h.windowAccessors({
    get performance() {
      return performance;
    },
  });

  h.define(g, "Performance", Performance, { enumerable: true });
  h.define(g, "PerformanceTiming", PerformanceTiming, { enumerable: true });
  h.define(g, "PerformanceNavigation", PerformanceNavigation, {
    enumerable: true,
  });
  h.define(g, "PerformanceEntry", PerformanceEntry, { enumerable: true });
}
