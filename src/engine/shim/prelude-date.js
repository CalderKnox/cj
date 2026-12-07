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
    var SHORT_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    var SHORT_MONTHS = [
      "Jan", "Feb", "Mar", "Apr", "May", "Jun",
      "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"
    ];

    function pad2(value) {
      var number = Math.floor(Number(value));
      return number < 10 ? "0" + number : String(number);
    }

    function offsetLabel(minutes) {
      var sign = minutes <= 0 ? "+" : "-";
      var total = Math.abs(minutes);
      return "GMT" + sign + pad2(total / 60) + pad2(total % 60);
    }

    // 配置时区是 UTC 偏移的固定快照：本地时间 = UTC - offset 分钟。
    function localDate(time) {
      return new RealDate(time - offset * 60000);
    }

    function localTime(date) {
      return date.getTime() + offset * 60000;
    }

    function dateToString(time) {
      if (!numberIsFinite(time)) return "Invalid Date";
      var date = localDate(time);
      return (
        SHORT_DAYS[date.getUTCDay()] +
        " " +
        SHORT_MONTHS[date.getUTCMonth()] +
        " " +
        pad2(date.getUTCDate()) +
        " " +
        date.getUTCFullYear() +
        " " +
        pad2(date.getUTCHours()) +
        ":" +
        pad2(date.getUTCMinutes()) +
        ":" +
        pad2(date.getUTCSeconds()) +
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
        SHORT_DAYS[date.getUTCDay()] +
        " " +
        SHORT_MONTHS[date.getUTCMonth()] +
        " " +
        pad2(date.getUTCDate()) +
        " " +
        date.getUTCFullYear()
      );
    }

    function timeOnlyString(time) {
      if (!numberIsFinite(time)) return "Invalid Date";
      var date = localDate(time);
      return (
        pad2(date.getUTCHours()) +
        ":" +
        pad2(date.getUTCMinutes()) +
        ":" +
        pad2(date.getUTCSeconds()) +
        " " +
        offsetLabel(offset) +
        " (" +
        zoneName +
        ")"
      );
    }

    function yearValue(value) {
      var year = Number(value);
      if (year >= 0 && year <= 99) return year + 1900;
      return year;
    }

    // 无时区后缀的 ISO 日期时间按本地时间解释；宿主时区不能参与计算。
    var LOCAL_ISO =
      /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/;

    function parseDate(value) {
      var text = String(value);
      var match = LOCAL_ISO.exec(text);
      if (!match) return RealDate.parse(text);
      var base = new RealDate(0);
      base.setUTCFullYear(
        Number(match[1]),
        Number(match[2]) - 1,
        Number(match[3])
      );
      base.setUTCHours(
        Number(match[4]),
        Number(match[5]),
        Number(match[6] || 0),
        Number((match[7] || "0").padEnd(3, "0"))
      );
      return localTime(base);
    }

    function ShimDate(year, month, day, hours, minutes, seconds, millis) {
      if (!new.target) return dateToString(now());
      if (arguments.length === 0) {
        return Reflect.construct(RealDate, [now()], new.target);
      }
      if (arguments.length === 1) {
        return Reflect.construct(RealDate, [year], new.target);
      }
      var base = new RealDate(0);
      base.setUTCFullYear(
        yearValue(year),
        Number(month),
        arguments.length > 2 ? Number(day) : 1
      );
      base.setUTCHours(
        arguments.length > 3 ? Number(hours) : 0,
        arguments.length > 4 ? Number(minutes) : 0,
        arguments.length > 5 ? Number(seconds) : 0,
        arguments.length > 6 ? Number(millis) : 0
      );
      return Reflect.construct(RealDate, [localTime(base)], new.target);
    }

    Object.setPrototypeOf(ShimDate, RealDate);
    ShimDate.prototype = Object.create(RealDate.prototype);
    define(ShimDate.prototype, "constructor", ShimDate, {
      writable: true,
      enumerable: false,
      configurable: true
    });
    var names = getOwnPropertyNames(RealDate.prototype);
    for (var i = 0; i < names.length; i++) {
      if (names[i] === "constructor") continue;
      defineProperty(
        ShimDate.prototype,
        names[i],
        getOwnPropertyDescriptor(RealDate.prototype, names[i])
      );
    }

    var localGetters = {
      getFullYear: function () {
        return localDate(this.getTime()).getUTCFullYear();
      },
      getMonth: function () {
        return localDate(this.getTime()).getUTCMonth();
      },
      getDate: function () {
        return localDate(this.getTime()).getUTCDate();
      },
      getDay: function () {
        return localDate(this.getTime()).getUTCDay();
      },
      getHours: function () {
        return localDate(this.getTime()).getUTCHours();
      },
      getMinutes: function () {
        return localDate(this.getTime()).getUTCMinutes();
      },
      getSeconds: function () {
        return localDate(this.getTime()).getUTCSeconds();
      },
      getMilliseconds: function () {
        return localDate(this.getTime()).getUTCMilliseconds();
      },
      getYear: function () {
        var year = localDate(this.getTime()).getUTCFullYear();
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

    function shiftSet(date, mutate) {
      var time = date.getTime();
      var base = localDate(numberIsFinite(time) ? time : 0);
      mutate(base);
      var shifted = localTime(base);
      RealDate.prototype.setTime.call(date, shifted);
      return shifted;
    }

    var localSetters = {
      setFullYear: function (year, month, day) {
        var count = arguments.length;
        return shiftSet(this, function (base) {
          if (count > 2) {
            base.setUTCFullYear(yearValue(year), Number(month), Number(day));
          } else if (count > 1) {
            base.setUTCFullYear(yearValue(year), Number(month));
          } else {
            base.setUTCFullYear(yearValue(year));
          }
        });
      },
      setMonth: function (month, day) {
        var count = arguments.length;
        return shiftSet(this, function (base) {
          if (count > 1) {
            base.setUTCMonth(Number(month), Number(day));
          } else {
            base.setUTCMonth(Number(month));
          }
        });
      },
      setDate: function (day) {
        return shiftSet(this, function (base) {
          base.setUTCDate(Number(day));
        });
      },
      setHours: function (hours, minutes, seconds, millis) {
        var count = arguments.length;
        return shiftSet(this, function (base) {
          if (count > 3) {
            base.setUTCHours(
              Number(hours),
              Number(minutes),
              Number(seconds),
              Number(millis)
            );
          } else if (count > 2) {
            base.setUTCHours(Number(hours), Number(minutes), Number(seconds));
          } else if (count > 1) {
            base.setUTCHours(Number(hours), Number(minutes));
          } else {
            base.setUTCHours(Number(hours));
          }
        });
      },
      setMinutes: function (minutes, seconds, millis) {
        var count = arguments.length;
        return shiftSet(this, function (base) {
          if (count > 2) {
            base.setUTCMinutes(
              Number(minutes),
              Number(seconds),
              Number(millis)
            );
          } else if (count > 1) {
            base.setUTCMinutes(Number(minutes), Number(seconds));
          } else {
            base.setUTCMinutes(Number(minutes));
          }
        });
      },
      setSeconds: function (seconds, millis) {
        var count = arguments.length;
        return shiftSet(this, function (base) {
          if (count > 1) {
            base.setUTCSeconds(Number(seconds), Number(millis));
          } else {
            base.setUTCSeconds(Number(seconds));
          }
        });
      },
      setMilliseconds: function (millis) {
        return shiftSet(this, function (base) {
          base.setUTCMilliseconds(Number(millis));
        });
      },
      setYear: function (year) {
        var value = yearValue(year);
        return shiftSet(this, function (base) {
          base.setUTCFullYear(value);
        });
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
      return dateToString(this.getTime());
    }, "toString"), { writable: true, enumerable: false, configurable: true });
    define(ShimDate.prototype, "toDateString", markNative(function toDateString() {
      return dateOnlyString(this.getTime());
    }, "toDateString"), { writable: true, enumerable: false, configurable: true });
    define(ShimDate.prototype, "toTimeString", markNative(function toTimeString() {
      return timeOnlyString(this.getTime());
    }, "toTimeString"), { writable: true, enumerable: false, configurable: true });
    define(ShimDate.prototype, "getTimezoneOffset", markNative(function getTimezoneOffset() {
      return numberIsFinite(this.getTime()) ? offset : NaN;
    }, "getTimezoneOffset"), { writable: true, enumerable: false, configurable: true });

    function localeFormat(kind, date, locales, options) {
      var time = date.getTime();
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
    define(ShimDate, "UTC", RealDate.UTC, {
      writable: true,
      enumerable: false,
      configurable: true
    });
    markNative(ShimDate, "Date");
    define(g, "Date", ShimDate, { writable: true, enumerable: false, configurable: true });
  }
`;
