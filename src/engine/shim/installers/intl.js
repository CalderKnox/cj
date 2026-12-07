import {
  intlBuildDateTimeFormat,
  intlBuildNumberFormat,
  intlBuildCollator,
  intlBuildPluralRules,
  intlBuildRelativeTimeFormat,
  intlBuildListFormat,
  intlBuildDisplayNames,
  intlBuildSegmenter,
} from "./intl-formatters.js";

export const intlInstaller = Object.freeze({
  main: installIntl,
  helpers: [
    intlCreateContext,
    intlLocaleList,
    intlDateTimeOptions,
    intlNumberOptions,
    intlDateTimeParts,
    intlNumberParts,
    intlNumberString,
    intlNumberAffix,
    intlGroupParts,
    intlCompare,
    intlPlural,
    intlOrdinal,
    intlUnitNames,
    intlUnitTable,
    intlCurrencySymbols,
    intlListFormat,
    intlDefineConstructor,
    intlBuildDateTimeFormat,
    intlBuildNumberFormat,
    intlBuildCollator,
    intlBuildPluralRules,
    intlBuildRelativeTimeFormat,
    intlBuildListFormat,
    intlBuildDisplayNames,
    intlBuildSegmenter,
  ],
});

/**
 * Intl 补环境（注入 guest 执行）。
 *
 * QuickJS-NG 不带 Intl，而真实浏览器一定暴露 Intl；这既是 API 缺口，也是
 * 最容易被 typeof / resolvedOptions 识别的解释器特征。这里实现一组
 * en-US 基线、可确定性复现的格式化器：结构、原型、toStringTag 与常见
 * 选项语义对齐，但不承诺完整 CLDR 数据。
 */
function installIntl(g, config, h, helpers) {
  try {
    delete g.Intl;
  } catch (error) {
    void error;
  }

  const ctx = intlCreateContext(g, config, h);
  const IntlObject = {};

  intlDefineConstructor(ctx, IntlObject, "DateTimeFormat", helpers);
  intlDefineConstructor(ctx, IntlObject, "NumberFormat", helpers);
  intlDefineConstructor(ctx, IntlObject, "Collator", helpers);
  intlDefineConstructor(ctx, IntlObject, "PluralRules", helpers);
  intlDefineConstructor(ctx, IntlObject, "RelativeTimeFormat", helpers);
  intlDefineConstructor(ctx, IntlObject, "ListFormat", helpers);
  intlDefineConstructor(ctx, IntlObject, "DisplayNames", helpers);
  intlDefineConstructor(ctx, IntlObject, "Segmenter", helpers);

  h.define(
    IntlObject,
    "getCanonicalLocales",
    h.mark((locales) => {
      return intlLocaleList(locales, ctx.locale);
    }, "getCanonicalLocales"),
    { enumerable: true }
  );

  h.define(
    IntlObject,
    "supportedValuesOf",
    h.mark((key) => {
      const values = {
        calendar: ["gregory"],
        collation: ["default", "emoji", "eor"],
        currency: ["USD", "EUR", "GBP", "JPY", "CNY", "KRW"],
        numberingSystem: ["latn"],
        timeZone: [
          "UTC",
          "America/Los_Angeles",
          "America/New_York",
          "Europe/London",
          "Asia/Shanghai",
          "Asia/Tokyo",
        ],
        unit: [
          "acre",
          "bit",
          "byte",
          "celsius",
          "centimeter",
          "day",
          "degree",
          "fahrenheit",
          "gram",
          "hectare",
          "hour",
          "inch",
          "kilogram",
          "kilometer",
          "liter",
          "meter",
          "mile",
          "minute",
          "month",
          "percent",
          "second",
          "week",
          "year",
        ],
      };

      if (!Object.hasOwn(values, String(key))) {
        throw new RangeError("Invalid key: " + String(key));
      }

      return values[String(key)].slice();
    }, "supportedValuesOf"),
    { enumerable: true }
  );

  h.tag(IntlObject, "Intl");
  h.define(g, "Intl", IntlObject, { enumerable: true });

  // Number / BigInt / String 的 locale 方法统一走上面的确定性实现。
  h.methods(Number.prototype, {
    toLocaleString() {
      return new IntlObject.NumberFormat(arguments[0], arguments[1]).format(
        this.valueOf()
      );
    },
  });

  if (typeof BigInt === "function") {
    try {
      h.methods(BigInt.prototype, {
        toLocaleString() {
          return new IntlObject.NumberFormat(arguments[0], arguments[1]).format(
            this.valueOf()
          );
        },
      });
    } catch (error) {
      void error;
    }
  }

  h.methods(String.prototype, {
    localeCompare(other) {
      return new IntlObject.Collator(arguments[1], arguments[2]).compare(
        this.valueOf(),
        other
      );
    },
  });
}

function intlCreateContext(g, config, h) {
  const clock = config.clock || {};
  const locale =
    typeof config.locale === "string" && config.locale
      ? config.locale
      : "en-US";
  const offset = Number.isFinite(clock.timezoneOffsetMinutes)
    ? clock.timezoneOffsetMinutes
    : 0;

  const SHORT_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const LONG_DAYS = [
    "Sunday",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
  ];
  const SHORT_MONTHS = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  const LONG_MONTHS = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
  ];

  function pad2(value) {
    return value < 10 ? "0" + value : String(value);
  }

  function localDate(time) {
    return new g.Date(time - offset * 60000);
  }

  function localParts(time) {
    const date = localDate(time);
    return {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth(),
      day: date.getUTCDate(),
      weekday: date.getUTCDay(),
      hour: date.getUTCHours(),
      minute: date.getUTCMinutes(),
      second: date.getUTCSeconds(),
      millisecond: date.getUTCMilliseconds(),
    };
  }

  function zoneId(options) {
    if (options && options.timeZone === "UTC") return "UTC";
    return clock.timezoneId || "UTC";
  }

  function zoneOffset(options) {
    if (options && options.timeZone === "UTC") return 0;
    return offset;
  }

  return {
    g,
    h,
    locale,
    timeZone: clock.timezoneId || "UTC",
    zoneShort: clock.timezoneShort || "UTC",
    zoneName: clock.timezoneName || "Coordinated Universal Time",
    offset,
    pad2,
    localParts,
    zoneId,
    zoneOffset,
    shortDays: SHORT_DAYS,
    longDays: LONG_DAYS,
    shortMonths: SHORT_MONTHS,
    longMonths: LONG_MONTHS,
  };
}

function intlLocaleList(locales, fallback) {
  let list = [];

  if (typeof locales === "string") {
    list = [locales];
  } else if (Array.isArray(locales)) {
    list = locales.slice();
  } else if (locales && typeof locales === "object" && locales.length) {
    list = Array.prototype.slice.call(locales);
  } else {
    return [fallback];
  }

  const result = [];

  for (let index = 0; index < list.length; index++) {
    const tag = String(list[index]);
    if (!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(tag)) {
      throw new RangeError("Incorrect locale information provided");
    }
    result.push(tag);
  }

  return result.length > 0 ? result : [fallback];
}

function intlDateTimeOptions(options, defaults) {
  const source = options || {};
  const keys = [
    "weekday",
    "era",
    "year",
    "month",
    "day",
    "hour",
    "minute",
    "second",
    "timeZoneName",
    "hour12",
    "hourCycle",
    "dateStyle",
    "timeStyle",
    "timeZone",
    "calendar",
    "numberingSystem",
  ];
  const out = {};
  let count = 0;

  for (const key of keys) {
    if (source[key] !== undefined) {
      out[key] = source[key];
      count += 1;
    }
  }

  if (count === 0) {
    return defaults
      ? { ...defaults }
      : { year: "numeric", month: "numeric", day: "numeric" };
  }

  if (out.dateStyle || out.timeStyle) {
    const component = [
      "weekday",
      "era",
      "year",
      "month",
      "day",
      "hour",
      "minute",
      "second",
      "timeZoneName",
    ].find((key) => out[key] !== undefined);
    if (component) {
      throw new TypeError(
        "Invalid option : option " +
          component +
          " cannot be combined with dateStyle or timeStyle"
      );
    }
  }

  return out;
}

function intlNumberOptions(options) {
  const source = options || {};
  const style = source.style || "decimal";
  const out = {
    style,
    currency: source.currency
      ? String(source.currency).toUpperCase()
      : undefined,
    currencyDisplay: source.currencyDisplay || "symbol",
    unit: source.unit,
    unitDisplay: source.unitDisplay || "short",
    useGrouping: source.useGrouping !== false,
    notation: source.notation || "standard",
    compactDisplay: source.compactDisplay || "short",
    signDisplay: source.signDisplay || "auto",
    minimumIntegerDigits: Number.isFinite(source.minimumIntegerDigits)
      ? Math.max(1, Math.floor(source.minimumIntegerDigits))
      : 1,
    minimumFractionDigits: Number.isFinite(source.minimumFractionDigits)
      ? Math.max(0, Math.floor(source.minimumFractionDigits))
      : undefined,
    maximumFractionDigits: Number.isFinite(source.maximumFractionDigits)
      ? Math.max(0, Math.floor(source.maximumFractionDigits))
      : undefined,
    minimumSignificantDigits: Number.isFinite(source.minimumSignificantDigits)
      ? Math.max(1, Math.floor(source.minimumSignificantDigits))
      : undefined,
    maximumSignificantDigits: Number.isFinite(source.maximumSignificantDigits)
      ? Math.max(1, Math.floor(source.maximumSignificantDigits))
      : undefined,
    numberingSystem: "latn",
  };

  if (out.minimumFractionDigits === undefined) {
    if (style === "currency") {
      out.minimumFractionDigits = 2;
    } else {
      out.minimumFractionDigits = 0;
    }
  }

  if (out.maximumFractionDigits === undefined) {
    if (style === "currency") {
      out.maximumFractionDigits = Math.max(2, out.minimumFractionDigits);
    } else if (style === "percent") {
      out.maximumFractionDigits = Math.max(0, out.minimumFractionDigits);
    } else {
      out.maximumFractionDigits = Math.max(3, out.minimumFractionDigits);
    }
  }

  if (out.maximumFractionDigits < out.minimumFractionDigits) {
    out.maximumFractionDigits = out.minimumFractionDigits;
  }

  return out;
}

function intlCurrencySymbols() {
  return {
    USD: "$",
    EUR: "€",
    GBP: "£",
    JPY: "¥",
    CNY: "¥",
    KRW: "₩",
    INR: "₹",
    RUB: "₽",
    BRL: "R$",
    CAD: "CA$",
    AUD: "A$",
    CHF: "CHF",
  };
}

function intlUnitTable() {
  return {
    second: ["second", "seconds"],
    minute: ["minute", "minutes"],
    hour: ["hour", "hours"],
    day: ["day", "days"],
    week: ["week", "weeks"],
    month: ["month", "months"],
    quarter: ["quarter", "quarters"],
    year: ["year", "years"],
    byte: ["byte", "bytes"],
    kilobyte: ["kilobyte", "kilobytes"],
    megabyte: ["megabyte", "megabytes"],
    gigabyte: ["gigabyte", "gigabytes"],
    meter: ["meter", "meters"],
    kilometer: ["kilometer", "kilometers"],
    centimeter: ["centimeter", "centimeters"],
    gram: ["gram", "grams"],
    kilogram: ["kilogram", "kilograms"],
    liter: ["liter", "liters"],
    percent: ["percent", "percent"],
    celsius: ["degree Celsius", "degrees Celsius"],
    fahrenheit: ["degree Fahrenheit", "degrees Fahrenheit"],
  };
}

function intlDateTimeParts(ctx, options, time) {
  const parts = [];
  const push = (type, value) => {
    if (value !== "") parts.push({ type, value: String(value) });
  };
  const literal = (value) => push("literal", value);
  const invalid = !Number.isFinite(time);

  if (invalid) {
    push("literal", "Invalid Date");
    return parts;
  }

  const local = ctx.localParts(time);
  const opts = options;
  const dateStyle = opts.dateStyle;
  const timeStyle = opts.timeStyle;
  const use12 =
    opts.hour12 === undefined
      ? !(opts.hourCycle === "h23" || opts.hourCycle === "h24")
      : Boolean(opts.hour12);

  const hasDate =
    dateStyle ||
    opts.weekday ||
    opts.era ||
    opts.year ||
    opts.month ||
    opts.day;
  const hasTime =
    timeStyle || opts.hour || opts.minute || opts.second || opts.timeZoneName;

  function monthName(style) {
    if (style === "long") return ctx.longMonths[local.month];
    if (style === "short") return ctx.shortMonths[local.month];
    if (style === "narrow") return ctx.longMonths[local.month].charAt(0);
    return style === "2-digit"
      ? ctx.pad2(local.month + 1)
      : String(local.month + 1);
  }

  function weekdayName(style) {
    if (style === "long") return ctx.longDays[local.weekday];
    if (style === "narrow") return ctx.longDays[local.weekday].charAt(0);
    return ctx.shortDays[local.weekday];
  }

  function dayValue(style) {
    return style === "2-digit" ? ctx.pad2(local.day) : String(local.day);
  }

  function yearValue(style) {
    if (style === "2-digit") {
      return ctx.pad2(((local.year % 100) + 100) % 100);
    }
    return String(local.year);
  }

  function emitDate() {
    if (!hasDate) return;
    if (dateStyle) {
      if (dateStyle === "full") {
        push("weekday", weekdayName("long"));
        literal(", ");
        push("month", monthName("long"));
        literal(" ");
        push("day", String(local.day));
        literal(", ");
        push("year", String(local.year));
        return;
      }
      if (dateStyle === "long") {
        push("month", monthName("long"));
        literal(" ");
        push("day", String(local.day));
        literal(", ");
        push("year", String(local.year));
        return;
      }
      if (dateStyle === "medium") {
        push("month", monthName("short"));
        literal(" ");
        push("day", String(local.day));
        literal(", ");
        push("year", String(local.year));
        return;
      }
      literal(
        ctx.pad2(local.month + 1) +
          "/" +
          ctx.pad2(local.day) +
          "/" +
          ctx.pad2(((local.year % 100) + 100) % 100)
      );
      return;
    }

    const numericMonth = opts.month === "numeric" || opts.month === "2-digit";

    if (numericMonth) {
      push("month", monthName(opts.month));
      if (opts.day) {
        literal("/");
        push("day", dayValue(opts.day));
      }
      if (opts.year) {
        literal("/");
        push("year", yearValue(opts.year));
      }
      if (opts.weekday) {
        literal(", ");
        push("weekday", weekdayName(opts.weekday));
      }
      return;
    }

    if (opts.weekday) {
      push("weekday", weekdayName(opts.weekday));
      literal(", ");
    }
    if (opts.month) {
      push("month", monthName(opts.month));
      literal(" ");
    }
    if (opts.day) {
      push("day", dayValue(opts.day));
    }
    if (opts.year) {
      if (opts.day) literal(", ");
      push("year", yearValue(opts.year));
    }
    if (opts.era) {
      literal(" ");
      push("era", local.year <= 0 ? "BC" : "AD");
    }
  }

  function emitTime() {
    if (!hasTime) return;

    let hourStyle = opts.hour;
    let minuteStyle = opts.minute;
    let secondStyle = opts.second;
    let zoneStyle = opts.timeZoneName;

    if (timeStyle) {
      hourStyle = "numeric";
      minuteStyle = "2-digit";
      secondStyle =
        timeStyle === "full" || timeStyle === "long" || timeStyle === "medium"
          ? "2-digit"
          : undefined;
      zoneStyle =
        timeStyle === "full"
          ? "long"
          : timeStyle === "long"
            ? "short"
            : undefined;
    }

    let hour = local.hour;
    let dayPeriod = "";
    if (use12) {
      dayPeriod = hour < 12 ? "AM" : "PM";
      hour = hour % 12 || 12;
    }

    if (hourStyle) {
      push("hour", hourStyle === "2-digit" ? ctx.pad2(hour) : String(hour));
    }
    if (minuteStyle) {
      if (hourStyle) literal(":");
      push("minute", ctx.pad2(local.minute));
    }
    if (secondStyle) {
      if (hourStyle || minuteStyle) literal(":");
      push("second", ctx.pad2(local.second));
    }
    if (use12 && dayPeriod && hourStyle) {
      literal(" ");
      push("dayPeriod", dayPeriod);
    }
    if (zoneStyle) {
      literal(" ");
      push(
        "timeZoneName",
        zoneStyle === "long"
          ? ctx.zoneName
          : zoneStyle === "shortOffset"
            ? "GMT" +
              (ctx.offset <= 0 ? "+" : "-") +
              Math.floor(Math.abs(ctx.offset) / 60)
            : zoneStyle === "longOffset"
              ? "GMT" +
                (ctx.offset <= 0 ? "+" : "-") +
                ctx.pad2(Math.floor(Math.abs(ctx.offset) / 60)) +
                ":" +
                ctx.pad2(Math.abs(ctx.offset) % 60)
              : ctx.zoneShort
      );
    }
  }

  emitDate();
  if (hasDate && hasTime) literal(", ");
  emitTime();

  if (parts.length === 0) {
    return intlDateTimeParts(
      ctx,
      { year: "numeric", month: "numeric", day: "numeric" },
      time
    );
  }

  return parts;
}

function intlNumberString(options, magnitude) {
  let display = magnitude;
  let compactSuffix = "";

  if (options.notation === "compact") {
    const shortUnits = [
      [1e12, "T"],
      [1e9, "B"],
      [1e6, "M"],
      [1e3, "K"],
    ];
    for (const [threshold, shortName] of shortUnits) {
      if (display >= threshold) {
        display /= threshold;
        compactSuffix = shortName;
        break;
      }
    }
  }

  if (options.maximumSignificantDigits !== undefined) {
    const max = options.maximumSignificantDigits;
    const min = options.minimumSignificantDigits || 1;
    let text = display.toPrecision(Math.min(21, max));
    if (text.indexOf("e") >= 0) {
      text = String(Number(text));
    }
    if (text.indexOf(".") >= 0) {
      const [intPart, rawDigits] = text.split(".");
      let digits = rawDigits;
      while (digits.endsWith("0")) {
        digits = digits.slice(0, -1);
      }
      if (digits.length < min - intPart.length) {
        digits += "0".repeat(Math.max(0, min - intPart.length - digits.length));
      }
      text = digits.length > 0 ? intPart + "." + digits : intPart;
    }
    return { text, compactSuffix };
  }

  let fraction = options.maximumFractionDigits;
  if (options.notation === "compact") {
    fraction = Math.min(fraction, 1);
  }
  let text = display.toFixed(fraction);
  if (fraction > 0) {
    while (text.endsWith("0")) {
      text = text.slice(0, -1);
    }
    if (text.endsWith(".")) {
      text = text.slice(0, -1);
    }
    const fractionPart = text.indexOf(".") >= 0 ? text.split(".")[1] : "";
    if (fractionPart.length < options.minimumFractionDigits) {
      text += "0".repeat(options.minimumFractionDigits - fractionPart.length);
    }
  }
  return { text, compactSuffix };
}

function intlNumberAffix(options, magnitude) {
  const prefix = [];
  const suffix = [];

  if (options.style === "percent") {
    suffix.push("%");
  } else if (options.style === "currency" && options.currency) {
    const symbol =
      options.currencyDisplay === "code"
        ? options.currency
        : options.currencyDisplay === "name"
          ? options.currency + " currency"
          : intlCurrencySymbols()[options.currency] || options.currency;
    prefix.push(symbol);
  } else if (options.style === "unit" && options.unit) {
    const names = intlUnitTable()[options.unit] || [
      options.unit,
      options.unit + "s",
    ];
    suffix.push(" " + names[magnitude === 1 ? 0 : 1]);
  }

  return { prefix, suffix };
}

function intlGroupParts(push, intPart, useGrouping) {
  if (!useGrouping || intPart.length <= 3) {
    push("integer", intPart);
    return;
  }

  const groups = [];
  let cursor = intPart.length;
  while (cursor > 3) {
    groups.unshift(intPart.slice(cursor - 3, cursor));
    cursor -= 3;
  }
  groups.unshift(intPart.slice(0, cursor));
  for (let index = 0; index < groups.length; index++) {
    if (index > 0) {
      push("group", ",");
    }
    push("integer", groups[index]);
  }
}

function intlNumberParts(options, value) {
  const parts = [];
  const push = (type, text) => parts.push({ type, value: String(text) });
  const number = Number(value);

  if (Number.isNaN(number)) {
    return [{ type: "nan", value: "NaN" }];
  }

  const signed = options.style === "percent" ? number * 100 : number;
  const negative = signed < 0 || Object.is(signed, -0);
  const zero = signed === 0;

  if (negative) {
    push("minusSign", "-");
  } else if (
    options.signDisplay === "always" ||
    (options.signDisplay === "exceptZero" && !zero)
  ) {
    push("plusSign", "+");
  }

  const magnitude = Math.abs(signed);

  if (!Number.isFinite(magnitude)) {
    push("infinity", "∞");
    return parts;
  }

  const { text, compactSuffix } = intlNumberString(options, magnitude);
  let [intPart] = text.split(".");
  const fractionPart = text.indexOf(".") >= 0 ? text.split(".")[1] : "";

  while (intPart.length < options.minimumIntegerDigits) {
    intPart = "0" + intPart;
  }

  intlGroupParts(push, intPart, options.useGrouping);

  if (fractionPart.length > 0) {
    push("decimal", ".");
    push("fraction", fractionPart);
  }

  const { prefix, suffix } = intlNumberAffix(options, magnitude);
  if (compactSuffix) {
    prefix.push(compactSuffix);
  }

  return [
    ...prefix.map((entry) => ({ type: "literal", value: entry })),
    ...parts,
    ...suffix.map((entry) => ({ type: "literal", value: entry })),
  ];
}

function intlCompare(left, right, options) {
  const opts = options || {};
  const sensitivity = opts.sensitivity || "variant";
  const numeric = opts.numeric === true;
  const ignorePunctuation = opts.ignorePunctuation === true;

  function prepare(value) {
    let text = String(value);
    if (ignorePunctuation) {
      text = text.replaceAll(/[!"#$%&'()*+,./:;<=>?@[\\\]^_`{|}~-]/g, "");
    }
    if (sensitivity !== "variant") {
      text = text.toLowerCase();
    }
    if (sensitivity === "base" || sensitivity === "accent") {
      try {
        text = text.normalize("NFD").replaceAll(/[̀-ͯ]/g, "");
      } catch (error) {
        void error;
      }
    }
    return text;
  }

  const a = prepare(left);
  const b = prepare(right);

  function leadingNumber(text) {
    let index = 0;
    if (text.charAt(0) === "+" || text.charAt(0) === "-") {
      index = 1;
    }
    const start = index;
    while (
      index < text.length &&
      text.charCodeAt(index) >= 48 &&
      text.charCodeAt(index) <= 57
    ) {
      index += 1;
    }
    const integerDigits = index - start;
    if (text.charAt(index) === ".") {
      let cursor = index + 1;
      while (
        cursor < text.length &&
        text.charCodeAt(cursor) >= 48 &&
        text.charCodeAt(cursor) <= 57
      ) {
        cursor += 1;
      }
      if (cursor > index + 1) {
        index = cursor;
      }
    }
    if (integerDigits === 0 && index === start) {
      return null;
    }
    return Number(text.slice(0, index));
  }

  if (numeric) {
    const aNumber = leadingNumber(a);
    const bNumber = leadingNumber(b);
    if (aNumber !== null && bNumber !== null) {
      const difference = aNumber - bNumber;
      if (difference !== 0) return difference < 0 ? -1 : 1;
    }
  }

  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function intlPlural(value) {
  const number = Math.abs(Number(value));
  return number === 1 ? "one" : "other";
}

function intlOrdinal(value) {
  const number = Math.abs(Number(value));
  const mod100 = number % 100;
  const mod10 = number % 10;
  if (mod10 === 1 && mod100 !== 11) return "one";
  if (mod10 === 2 && mod100 !== 12) return "two";
  if (mod10 === 3 && mod100 !== 13) return "few";
  return "other";
}

function intlUnitNames(unit) {
  const table = intlUnitTable();
  return table[unit] || [String(unit), String(unit) + "s"];
}

function intlListFormat(items, options) {
  const opts = options || {};
  const type = opts.type || "conjunction";
  const style = opts.style || "long";
  const list = Array.prototype.slice.call(items).map(String);
  const conjunction = type === "disjunction" ? "or" : "and";

  if (list.length === 0) return "";
  if (list.length === 1) return list[0];
  if (list.length === 2) {
    return (
      list[0] + (style === "narrow" ? ", " : " ") + conjunction + " " + list[1]
    );
  }

  const head = list.slice(0, -1).join(", ");
  if (style === "narrow") return head + ", " + list.at(-1);
  if (style === "short") {
    return head + " " + (conjunction === "or" ? "or" : "&") + " " + list.at(-1);
  }
  return head + ", " + conjunction + " " + list.at(-1);
}

function intlDefineConstructor(ctx, target, name, helpers) {
  const { h } = ctx;
  const Constructor = helpers["intlBuild" + name](ctx);

  h.tag(Constructor.prototype, "Intl." + name);
  h.mark(Constructor, name);
  h.define(target, name, Constructor, { enumerable: true });
}

/* 各格式化器构造器在 intl.js 的其余部分实现。 */
