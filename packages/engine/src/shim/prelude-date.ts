/**
 * Date 补环境源码片段。
 *
 * 该字符串由 prelude.js 插值进 guest 引导 IIFE；Date 的本地时间、时区标签与
 * toLocale* 方法共享同一配置时区。
 */
export const DATE_SHIM_SOURCE = String.raw`  function installDateShim() {
    var RealDate = Date;
    var readNow = now;
    var offset = clock.timezoneOffset;
    var zoneName = cfg.clock.timezoneName || "Coordinated Universal Time";
    var reflectApply = Reflect.apply;
    var reflectConstruct = Reflect.construct;
    var NativeDate = RealDate;
    var nativeGetTime = RealDate.prototype.getTime;
    var nativeSetTime = RealDate.prototype.setTime;
    var nativeGetUTCFullYear = RealDate.prototype.getUTCFullYear;
    var nativeGetUTCMonth = RealDate.prototype.getUTCMonth;
    var nativeGetUTCDate = RealDate.prototype.getUTCDate;
    var nativeGetUTCDay = RealDate.prototype.getUTCDay;
    var nativeGetUTCHours = RealDate.prototype.getUTCHours;
    var nativeGetUTCMinutes = RealDate.prototype.getUTCMinutes;
    var nativeGetUTCSeconds = RealDate.prototype.getUTCSeconds;
    var nativeGetUTCMilliseconds = RealDate.prototype.getUTCMilliseconds;
    var nativeSetUTCFullYear = RealDate.prototype.setUTCFullYear;
    var nativeSetUTCMonth = RealDate.prototype.setUTCMonth;
    var nativeSetUTCDate = RealDate.prototype.setUTCDate;
    var nativeSetUTCHours = RealDate.prototype.setUTCHours;
    var nativeSetUTCMinutes = RealDate.prototype.setUTCMinutes;
    var nativeSetUTCSeconds = RealDate.prototype.setUTCSeconds;
    var nativeSetUTCMilliseconds = RealDate.prototype.setUTCMilliseconds;
    var nativeParse = RealDate.parse;
    var nativeUTC = RealDate.UTC;
    var regexpExec = RegExp.prototype.exec;
    var regexpTest = RegExp.prototype.test;
    var SHORT_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    var SHORT_MONTHS = [
      "Jan", "Feb", "Mar", "Apr", "May", "Jun",
      "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"
    ];

    function readTime(date) {
      return reflectApply(nativeGetTime, date, []);
    }

    function dateField(getter, date) {
      return reflectApply(getter, date, []);
    }

    function localField(getter, date) {
      return dateField(getter, localDate(readTime(date)));
    }

    function pad2(value) {
      var number = mathFloor(numberFunction(value));
      return number < 10 ? "0" + number : stringFunction(number);
    }

    function offsetLabel(minutes) {
      var sign = minutes <= 0 ? "+" : "-";
      var total = minutes < 0 ? -minutes : minutes;
      return "GMT" + sign + pad2(total / 60) + pad2(total % 60);
    }

    // 配置时区是 UTC 偏移的固定快照：本地时间 = UTC - offset 分钟。
    function localDate(time) {
      return new NativeDate(time - offset * 60000);
    }

    function localTime(date) {
      return readTime(date) + offset * 60000;
    }

    function dateToString(time) {
      if (!numberIsFinite(time)) return "Invalid Date";
      var date = localDate(time);
      return (
        SHORT_DAYS[dateField(nativeGetUTCDay, date)] +
        " " +
        SHORT_MONTHS[dateField(nativeGetUTCMonth, date)] +
        " " +
        pad2(dateField(nativeGetUTCDate, date)) +
        " " +
        dateField(nativeGetUTCFullYear, date) +
        " " +
        pad2(dateField(nativeGetUTCHours, date)) +
        ":" +
        pad2(dateField(nativeGetUTCMinutes, date)) +
        ":" +
        pad2(dateField(nativeGetUTCSeconds, date)) +
        " " +
        offsetLabel(offset) +
        " (" +
        zoneName +
        ")"
      );
    }

    function dateOnlyString(time) {
      if (!numberIsFinite(time)) return "Invalid Date";
      var date = localDate(time);
      return (
        SHORT_DAYS[dateField(nativeGetUTCDay, date)] +
        " " +
        SHORT_MONTHS[dateField(nativeGetUTCMonth, date)] +
        " " +
        pad2(dateField(nativeGetUTCDate, date)) +
        " " +
        dateField(nativeGetUTCFullYear, date)
      );
    }

    function timeOnlyString(time) {
      if (!numberIsFinite(time)) return "Invalid Date";
      var date = localDate(time);
      return (
        pad2(dateField(nativeGetUTCHours, date)) +
        ":" +
        pad2(dateField(nativeGetUTCMinutes, date)) +
        ":" +
        pad2(dateField(nativeGetUTCSeconds, date)) +
        " " +
        offsetLabel(offset) +
        " (" +
        zoneName +
        ")"
      );
    }

    function yearValue(value) {
      var year = numberFunction(value);
      if (year >= 0 && year <= 99) return year + 1900;
      return year;
    }

    // 无时区后缀的 ISO 日期时间按本地时间解释；宿主时区不能参与计算。
    var LOCAL_ISO =
      /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/;

    // 显式 Z / 偏移或纯日期的 ISO 形式：绝对时间，与宿主时区无关。
    var ABSOLUTE_ISO =
      /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2}))?$/;

    // Chrome 接受的常见本地格式："Nov 14, 2023 12:00:00"。
    var LOCAL_MONTH_DAY =
      /^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2}),?\s+(\d{4})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?$/;

    var MONTHS = SHORT_MONTHS;

    function monthIndex(name) {
      for (var index = 0; index < MONTHS.length; index++) {
        if (MONTHS[index] === name) return index;
      }
      return -1;
    }

    function localFromParts(year, month, day, hours, minutes, seconds, millis) {
      var base = new NativeDate(0);
      reflectApply(nativeSetUTCFullYear, base, [
        numberFunction(year),
        numberFunction(month),
        numberFunction(day)
      ]);
      reflectApply(nativeSetUTCHours, base, [
        numberFunction(hours),
        numberFunction(minutes),
        numberFunction(seconds),
        numberFunction(millis)
      ]);
      return localTime(base);
    }

    function parseDate(value) {
      var text = stringFunction(value);
      var match = reflectApply(regexpExec, LOCAL_ISO, [text]);

      if (match) {
        var millis = match[7] || "0";
        while (millis.length < 3) millis = millis + "0";
        return localFromParts(
          match[1],
          numberFunction(match[2]) - 1,
          match[3],
          match[4],
          match[5],
          match[6] || 0,
          millis
        );
      }

      var monthDay = reflectApply(regexpExec, LOCAL_MONTH_DAY, [text]);

      if (monthDay) {
        return localFromParts(
          monthDay[3],
          monthIndex(monthDay[1]),
          monthDay[2],
          monthDay[4] || 0,
          monthDay[5] || 0,
          monthDay[6] || 0,
          0
        );
      }

      // 绝对时间（显式时区 / 纯日期）由原生解析器处理，结果不依赖宿主 TZ；
      // 其余实现相关格式一律返回 NaN，绝不把宿主时区带进闭环境行为。
      if (reflectApply(regexpTest, ABSOLUTE_ISO, [text])) {
        return reflectApply(nativeParse, NativeDate, [text]);
      }

      return NaN;
    }

    function ShimDate(year, month, day, hours, minutes, seconds, millis) {
      if (!new.target) return dateToString(now());
      if (arguments.length === 0) {
        return reflectConstruct(NativeDate, [now()], new.target);
      }
      if (arguments.length === 1) {
        var single = year;

        if (typeof single === "string") {
          single = parseDate(single);
        } else if (single instanceof RealDate) {
          single = readTime(single);
        }

        return reflectConstruct(NativeDate, [single], new.target);
      }
      var base = new NativeDate(0);
      reflectApply(nativeSetUTCFullYear, base, [
        yearValue(year),
        numberFunction(month),
        arguments.length > 2 ? numberFunction(day) : 1
      ]);
      reflectApply(nativeSetUTCHours, base, [
        arguments.length > 3 ? numberFunction(hours) : 0,
        arguments.length > 4 ? numberFunction(minutes) : 0,
        arguments.length > 5 ? numberFunction(seconds) : 0,
        arguments.length > 6 ? numberFunction(millis) : 0
      ]);
      return reflectConstruct(NativeDate, [localTime(base)], new.target);
    }

    // 复用原生 Date.prototype，保持浏览器里 Date.prototype 的原型链
    // （Object.prototype）与自有方法集合，不引入额外的中间原型。
    ShimDate.prototype = RealDate.prototype;
    define(ShimDate.prototype, "constructor", ShimDate, {
      writable: true,
      enumerable: false,
      configurable: true
    });

    var localGetters = {
      getFullYear: function () {
        return localField(nativeGetUTCFullYear, this);
      },
      getMonth: function () {
        return localField(nativeGetUTCMonth, this);
      },
      getDate: function () {
        return localField(nativeGetUTCDate, this);
      },
      getDay: function () {
        return localField(nativeGetUTCDay, this);
      },
      getHours: function () {
        return localField(nativeGetUTCHours, this);
      },
      getMinutes: function () {
        return localField(nativeGetUTCMinutes, this);
      },
      getSeconds: function () {
        return localField(nativeGetUTCSeconds, this);
      },
      getMilliseconds: function () {
        return localField(nativeGetUTCMilliseconds, this);
      },
      getYear: function () {
        var year = localField(nativeGetUTCFullYear, this);
        return numberIsFinite(year) ? year - 1900 : NaN;
      }
    };

    for (var getterName in localGetters) {
      define(
        ShimDate.prototype,
        getterName,
        markNative(localGetters[getterName], getterName),
        { writable: true, enumerable: false, configurable: true }
      );
    }

    function shiftSet(date, mutate, reviveInvalid) {
      var time = readTime(date);
      var base;
      var shifted;
      if (!numberIsFinite(time)) {
        if (!reviveInvalid) return NaN;
        base = new NativeDate(0);
        mutate(base);
        shifted = localTime(base);
      } else {
        base = localDate(time);
        mutate(base);
        shifted = localTime(base);
      }
      reflectApply(nativeSetTime, date, [shifted]);
      return shifted;
    }

    var localSetters = {
      setFullYear: function (year, month, day) {
        var count = arguments.length;
        return shiftSet(this, function (base) {
          if (count > 2) {
            reflectApply(nativeSetUTCFullYear, base, [
              numberFunction(year),
              numberFunction(month),
              numberFunction(day)
            ]);
          } else if (count > 1) {
            reflectApply(nativeSetUTCFullYear, base, [
              numberFunction(year),
              numberFunction(month)
            ]);
          } else {
            reflectApply(nativeSetUTCFullYear, base, [numberFunction(year)]);
          }
        }, true);
      },
      setMonth: function (month, day) {
        var count = arguments.length;
        return shiftSet(this, function (base) {
          if (count > 1) {
            reflectApply(nativeSetUTCMonth, base, [
              numberFunction(month),
              numberFunction(day)
            ]);
          } else {
            reflectApply(nativeSetUTCMonth, base, [numberFunction(month)]);
          }
        });
      },
      setDate: function (day) {
        return shiftSet(this, function (base) {
          reflectApply(nativeSetUTCDate, base, [numberFunction(day)]);
        });
      },
      setHours: function (hours, minutes, seconds, millis) {
        var count = arguments.length;
        return shiftSet(this, function (base) {
          if (count > 3) {
            reflectApply(nativeSetUTCHours, base, [
              numberFunction(hours),
              numberFunction(minutes),
              numberFunction(seconds),
              numberFunction(millis)
            ]);
          } else if (count > 2) {
            reflectApply(nativeSetUTCHours, base, [
              numberFunction(hours),
              numberFunction(minutes),
              numberFunction(seconds)
            ]);
          } else if (count > 1) {
            reflectApply(nativeSetUTCHours, base, [
              numberFunction(hours),
              numberFunction(minutes)
            ]);
          } else {
            reflectApply(nativeSetUTCHours, base, [numberFunction(hours)]);
          }
        });
      },
      setMinutes: function (minutes, seconds, millis) {
        var count = arguments.length;
        return shiftSet(this, function (base) {
          if (count > 2) {
            reflectApply(nativeSetUTCMinutes, base, [
              numberFunction(minutes),
              numberFunction(seconds),
              numberFunction(millis)
            ]);
          } else if (count > 1) {
            reflectApply(nativeSetUTCMinutes, base, [
              numberFunction(minutes),
              numberFunction(seconds)
            ]);
          } else {
            reflectApply(nativeSetUTCMinutes, base, [numberFunction(minutes)]);
          }
        });
      },
      setSeconds: function (seconds, millis) {
        var count = arguments.length;
        return shiftSet(this, function (base) {
          if (count > 1) {
            reflectApply(nativeSetUTCSeconds, base, [
              numberFunction(seconds),
              numberFunction(millis)
            ]);
          } else {
            reflectApply(nativeSetUTCSeconds, base, [
              numberFunction(seconds)
            ]);
          }
        });
      },
      setMilliseconds: function (millis) {
        return shiftSet(this, function (base) {
          reflectApply(nativeSetUTCMilliseconds, base, [
            numberFunction(millis)
          ]);
        });
      },
      setYear: function (year) {
        var value = yearValue(year);
        return shiftSet(this, function (base) {
          reflectApply(nativeSetUTCFullYear, base, [value]);
        }, true);
      }
    };

    for (var setterName in localSetters) {
      define(
        ShimDate.prototype,
        setterName,
        markNative(localSetters[setterName], setterName),
        { writable: true, enumerable: false, configurable: true }
      );
    }

    define(ShimDate.prototype, "toString", markNative(function toString() {
      return dateToString(readTime(this));
    }, "toString"), { writable: true, enumerable: false, configurable: true });
    define(ShimDate.prototype, "toDateString", markNative(function toDateString() {
      return dateOnlyString(readTime(this));
    }, "toDateString"), { writable: true, enumerable: false, configurable: true });
    define(ShimDate.prototype, "toTimeString", markNative(function toTimeString() {
      return timeOnlyString(readTime(this));
    }, "toTimeString"), { writable: true, enumerable: false, configurable: true });
    define(ShimDate.prototype, "getTimezoneOffset", markNative(function getTimezoneOffset() {
      return numberIsFinite(readTime(this)) ? offset : NaN;
    }, "getTimezoneOffset"), { writable: true, enumerable: false, configurable: true });

    function localeFormat(kind, date, locales, options) {
      var time = readTime(date);
      if (!numberIsFinite(time)) return "Invalid Date";
      var IntlObject = g.Intl;
      if (IntlObject && typeof IntlObject.DateTimeFormat === "function") {
        var resolved = options;
        if (resolved === undefined) {
          if (kind === "date") {
            resolved = { year: "numeric", month: "numeric", day: "numeric" };
          } else if (kind === "time") {
            resolved = { hour: "numeric", minute: "numeric", second: "numeric" };
          } else {
            resolved = {
              year: "numeric",
              month: "numeric",
              day: "numeric",
              hour: "numeric",
              minute: "numeric",
              second: "numeric"
            };
          }
        }
        return new IntlObject.DateTimeFormat(locales, resolved).format(date);
      }
      return dateToString(time);
    }

    define(ShimDate.prototype, "toLocaleString", markNative(function toLocaleString() {
      return localeFormat("both", this, arguments[0], arguments[1]);
    }, "toLocaleString"), { writable: true, enumerable: false, configurable: true });
    define(ShimDate.prototype, "toLocaleDateString", markNative(function toLocaleDateString() {
      return localeFormat("date", this, arguments[0], arguments[1]);
    }, "toLocaleDateString"), { writable: true, enumerable: false, configurable: true });
    define(ShimDate.prototype, "toLocaleTimeString", markNative(function toLocaleTimeString() {
      return localeFormat("time", this, arguments[0], arguments[1]);
    }, "toLocaleTimeString"), { writable: true, enumerable: false, configurable: true });

    define(ShimDate, "now", markNative(function now() {
      return readNow();
    }, "now"), { writable: true, enumerable: false, configurable: true });
    define(ShimDate, "parse", markNative(function parse(value) {
      return parseDate(value);
    }, "parse"), {
      writable: true,
      enumerable: false,
      configurable: true
    });
    define(ShimDate, "UTC", nativeUTC, {
      writable: true,
      enumerable: false,
      configurable: true
    });
    markNative(ShimDate, "Date");
    define(g, "Date", ShimDate, { writable: true, enumerable: false, configurable: true });
  }
`;
