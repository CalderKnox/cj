import type { JsonObject } from "../../hash.js";
/* oxlint-disable anti-slop/no-object-parameters, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-unsafe-type-assertion -- Intl shims intentionally accept arbitrary Web IDL values and expose browser-shaped guest objects */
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
import type {
  IntlConfig,
  IntlConstructorName,
  IntlContext,
  IntlFormatPart,
  IntlInstallerHelpers,
  IntlLocalParts,
  IntlNumberOptions,
  IntlOptions,
} from "./intl-types.js";
import type {
  GuestClass,
  GuestGlobal,
  GuestInstallerSpec,
  HelperBag,
} from "./types.js";

interface IntlNumberFormatValue {
  readonly format: (value: unknown) => string;
}

interface IntlCollatorValue {
  readonly compare: (left: unknown, right: unknown) => number;
}

type IntlNumberFormatConstructor = new (
  locales: unknown,
  options: unknown
) => IntlNumberFormatValue;

type IntlCollatorConstructor = new (
  locales: unknown,
  options: unknown
) => IntlCollatorValue;

export const intlInstaller: GuestInstallerSpec = Object.freeze({
  main: installIntl,
  helpers: [
    intlCreateContext,
    intlLocaleList,
    intlLocaleLanguage,
    intlDateTimeOptions,
    intlNumberOptions,
    intlDateTimeEmitDate,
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
function installIntl(
  g: GuestGlobal,
  config: JsonObject,
  h: HelperBag,
  helpers: IntlInstallerHelpers
) {
  try {
    delete g.Intl;
  } catch (error) {
    void error;
  }

  // SAFETY: IntlConfig describes the JSON-safe configuration fields consumed by this installer.
  const ctx = intlCreateContext(g, config as IntlConfig, h);
  const IntlObject: Record<string, unknown> = {};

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
    h.mark((locales: unknown) => {
      return intlLocaleList(locales, ctx.locale);
    }, "getCanonicalLocales"),
    { enumerable: true }
  );

  h.define(
    IntlObject,
    "supportedValuesOf",
    h.mark((key: unknown) => {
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

      const selected = Object.entries(values).find(
        ([name]) => name === String(key)
      )?.[1];

      if (!selected) {
        throw new RangeError("Invalid key: " + String(key));
      }

      return selected.slice();
    }, "supportedValuesOf"),
    { enumerable: true }
  );

  h.tag(IntlObject, "Intl");
  h.define(g, "Intl", IntlObject, { enumerable: true });

  // Number / BigInt / String 的 locale 方法统一走上面的确定性实现。
  // SAFETY: intlDefineConstructor installs the NumberFormat constructor before this method is observed.
  const NumberFormat = IntlObject.NumberFormat as IntlNumberFormatConstructor;
  h.methods(Number.prototype, {
    toLocaleString(this: number) {
      return new NumberFormat(arguments[0], arguments[1]).format(
        this.valueOf()
      );
    },
  });

  if (typeof BigInt === "function") {
    try {
      h.methods(BigInt.prototype, {
        toLocaleString(this: bigint) {
          return new NumberFormat(arguments[0], arguments[1]).format(
            this.valueOf()
          );
        },
      });
    } catch (error) {
      void error;
    }
  }

  // SAFETY: intlDefineConstructor installs the Collator constructor before this method is observed.
  const Collator = IntlObject.Collator as IntlCollatorConstructor;
  h.methods(String.prototype, {
    localeCompare(this: string, other: unknown) {
      return new Collator(arguments[1], arguments[2]).compare(
        this.valueOf(),
        other
      );
    },
  });
}

function intlCreateContext(g: GuestGlobal, config: IntlConfig, h: HelperBag) {
  const clock = config.clock || {};
  const locale =
    typeof config.locale === "string" && config.locale
      ? config.locale
      : "en-US";
  const offset =
    typeof clock.timezoneOffsetMinutes === "number" &&
    Number.isFinite(clock.timezoneOffsetMinutes)
      ? clock.timezoneOffsetMinutes
      : 0;
  const timeZone =
    typeof clock.timezoneId === "string" && clock.timezoneId
      ? clock.timezoneId
      : "UTC";
  const zoneShort =
    typeof clock.timezoneShort === "string" && clock.timezoneShort
      ? clock.timezoneShort
      : "UTC";
  const zoneName =
    typeof clock.timezoneName === "string" && clock.timezoneName
      ? clock.timezoneName
      : "Coordinated Universal Time";
  // SAFETY: quickjs-sandbox installs the Date constructor before Intl helpers run.
  const DateConstructor = g.Date as DateConstructor;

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

  function pad2(value: number) {
    return value < 10 ? "0" + value : String(value);
  }

  function localDate(time: number) {
    return new DateConstructor(time - offset * 60000);
  }

  function localParts(time: number) {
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

  function zoneId(options: IntlOptions | undefined) {
    if (options && options.timeZone === "UTC") return "UTC";
    return timeZone;
  }

  function zoneOffset(options: IntlOptions | undefined) {
    if (options && options.timeZone === "UTC") return 0;
    return offset;
  }

  const context: IntlContext = {
    g,
    h,
    locale,
    timeZone,
    zoneShort,
    zoneName,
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

  return context;
}

function intlLocaleList(locales: unknown, fallback: string) {
  let list: unknown[] = [];

  if (typeof locales === "string") {
    list = [locales];
  } else if (Array.isArray(locales)) {
    list = locales.slice();
  } else if (
    locales &&
    typeof locales === "object" &&
    Reflect.get(locales, "length")
  ) {
    // SAFETY: the length probe establishes the ArrayLike protocol surface used by slice.call.
    list = Array.prototype.slice.call(locales) as unknown[];
  } else {
    return [fallback];
  }

  const result: string[] = [];

  for (let index = 0; index < list.length; index++) {
    const tag = String(list[index]);
    if (!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(tag)) {
      throw new RangeError("Incorrect locale information provided");
    }
    result.push(tag);
  }

  return result.length > 0 ? result : [fallback];
}

function intlLocaleLanguage(locale: unknown) {
  return (
    String(locale || "en-US")
      .toLowerCase()
      .split("-")[0] || "en"
  );
}

function intlDateTimeOptions(options: unknown, defaults?: IntlOptions) {
  // SAFETY: Intl date-time options are arbitrary Web IDL dictionary values.
  const source: IntlOptions =
    options && typeof options === "object" ? (options as IntlOptions) : {};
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
  const out: IntlOptions = {};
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

function intlNumberOptions(options: unknown, locale?: unknown) {
  // SAFETY: Intl number options are arbitrary Web IDL dictionary values.
  const source: IntlOptions =
    options && typeof options === "object" ? (options as IntlOptions) : {};
  const style = source.style || "decimal";
  const minimumIntegerDigits =
    typeof source.minimumIntegerDigits === "number" &&
    Number.isFinite(source.minimumIntegerDigits)
      ? Math.max(1, Math.floor(source.minimumIntegerDigits))
      : 1;
  const minimumFractionDigits =
    typeof source.minimumFractionDigits === "number" &&
    Number.isFinite(source.minimumFractionDigits)
      ? Math.max(0, Math.floor(source.minimumFractionDigits))
      : style === "currency"
        ? 2
        : 0;
  let maximumFractionDigits =
    typeof source.maximumFractionDigits === "number" &&
    Number.isFinite(source.maximumFractionDigits)
      ? Math.max(0, Math.floor(source.maximumFractionDigits))
      : style === "currency"
        ? Math.max(2, minimumFractionDigits)
        : style === "percent"
          ? Math.max(0, minimumFractionDigits)
          : Math.max(3, minimumFractionDigits);

  if (maximumFractionDigits < minimumFractionDigits) {
    maximumFractionDigits = minimumFractionDigits;
  }

  const language = intlLocaleLanguage(locale);
  const symbols =
    language === "de" ||
    language === "es" ||
    language === "it" ||
    language === "pt" ||
    language === "nl" ||
    language === "da" ||
    language === "sv" ||
    language === "nb" ||
    language === "fi" ||
    language === "pl" ||
    language === "cs" ||
    language === "tr"
      ? { decimal: ",", group: "." }
      : language === "fr"
        ? { decimal: ",", group: " " }
        : language === "ru" || language === "uk"
          ? { decimal: ",", group: " " }
          : { decimal: ".", group: "," };

  const out: IntlNumberOptions = {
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
    minimumIntegerDigits,
    minimumFractionDigits,
    maximumFractionDigits,
    minimumSignificantDigits:
      typeof source.minimumSignificantDigits === "number" &&
      Number.isFinite(source.minimumSignificantDigits)
        ? Math.max(1, Math.floor(source.minimumSignificantDigits))
        : undefined,
    maximumSignificantDigits:
      typeof source.maximumSignificantDigits === "number" &&
      Number.isFinite(source.maximumSignificantDigits)
        ? Math.max(1, Math.floor(source.maximumSignificantDigits))
        : undefined,
    numberingSystem: "latn",
    decimalSeparator: symbols.decimal,
    groupSeparator: symbols.group,
  };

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

function intlDateTimeEmitDate(
  ctx: IntlContext,
  opts: IntlOptions,
  local: IntlLocalParts,
  dateStyle: unknown,
  hasDate: unknown,
  push: (type: string, value: unknown) => void,
  literal: (value: unknown) => void,
  locale: string
) {
  function monthName(style: unknown) {
    const longMonth = ctx.longMonths[local.month] || String(local.month + 1);
    const shortMonth = ctx.shortMonths[local.month] || longMonth;

    if (style === "long") return longMonth;
    if (style === "short") return shortMonth;
    if (style === "narrow") return longMonth.charAt(0);
    return style === "2-digit"
      ? ctx.pad2(local.month + 1)
      : String(local.month + 1);
  }

  function weekdayName(style: unknown) {
    const longDay = ctx.longDays[local.weekday] || "";
    const shortDay = ctx.shortDays[local.weekday] || longDay;

    if (style === "long") return longDay;
    if (style === "narrow") return longDay.charAt(0);
    return shortDay;
  }

  function dayValue(style: unknown) {
    return style === "2-digit" ? ctx.pad2(local.day) : String(local.day);
  }

  function yearValue(style: unknown) {
    if (style === "2-digit") {
      return ctx.pad2(((local.year % 100) + 100) % 100);
    }
    return String(local.year);
  }

  function emitDate() {
    if (!hasDate) return;

    function emitDateStyle() {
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
    }

    function emitNumericMonthDate() {
      const language = intlLocaleLanguage(locale);
      const regionLocale = String(locale).toLowerCase();
      const dayFirstEnglish =
        language === "en" &&
        (regionLocale.indexOf("en-gb") === 0 ||
          regionLocale.indexOf("en-au") === 0 ||
          regionLocale.indexOf("en-nz") === 0 ||
          regionLocale.indexOf("en-ie") === 0);
      const order =
        language === "ja" || language === "zh" || language === "ko"
          ? "ymd"
          : language === "en" && !dayFirstEnglish
            ? "mdy"
            : "dmy";
      const sequence: readonly ("year" | "month" | "day")[] =
        order === "ymd"
          ? ["year", "month", "day"]
          : order === "mdy"
            ? ["month", "day", "year"]
            : ["day", "month", "year"];
      const separator =
        language === "de" ||
        language === "ru" ||
        language === "pl" ||
        language === "tr" ||
        language === "fi" ||
        language === "cs"
          ? "."
          : "/";
      let emitted = 0;
      for (const kind of sequence) {
        const present =
          kind === "month" ||
          (kind === "year" ? Boolean(opts.year) : Boolean(opts.day));
        if (!present) {
          continue;
        }
        if (emitted > 0) {
          literal(separator);
        }
        if (kind === "year") {
          push("year", yearValue(opts.year));
        } else if (kind === "month") {
          push("month", monthName(opts.month));
        } else {
          push("day", dayValue(opts.day));
        }
        emitted++;
      }
      if (opts.weekday) {
        literal(", ");
        push("weekday", weekdayName(opts.weekday));
      }
    }

    function emitDateParts() {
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

    if (dateStyle) {
      emitDateStyle();
      return;
    }
    if (opts.month === "numeric" || opts.month === "2-digit") {
      emitNumericMonthDate();
      return;
    }
    emitDateParts();
  }

  emitDate();
}

function intlDateTimeParts(
  ctx: IntlContext,
  options: IntlOptions,
  time: number,
  locale?: string
) {
  const resolvedLocale =
    typeof locale === "string" && locale.length > 0 ? locale : ctx.locale;
  const parts: IntlFormatPart[] = [];
  const push = (type: string, value: unknown) => {
    if (value !== "") parts.push({ type, value: String(value) });
  };
  const literal = (value: unknown) => push("literal", value);
  const invalid = !Number.isFinite(time);

  if (invalid) {
    push("literal", "Invalid Date");
    return parts;
  }

  const opts = options;
  const dateStyle = opts.dateStyle;
  const timeStyle = opts.timeStyle;
  const zoneOffset =
    typeof ctx.zoneOffset === "function" ? ctx.zoneOffset(opts) : ctx.offset;
  const local =
    zoneOffset === ctx.offset
      ? ctx.localParts(time)
      : ctx.localParts(time + ctx.offset * 60_000);
  const zoneName =
    zoneOffset === 0 ? "Coordinated Universal Time" : ctx.zoneName;
  const zoneShort = zoneOffset === 0 ? "UTC" : ctx.zoneShort;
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
          ? zoneName
          : zoneStyle === "shortOffset"
            ? "GMT" +
              (zoneOffset <= 0 ? "+" : "-") +
              Math.floor(Math.abs(zoneOffset) / 60)
            : zoneStyle === "longOffset"
              ? "GMT" +
                (zoneOffset <= 0 ? "+" : "-") +
                ctx.pad2(Math.floor(Math.abs(zoneOffset) / 60)) +
                ":" +
                ctx.pad2(Math.abs(zoneOffset) % 60)
              : zoneShort
      );
    }
  }

  intlDateTimeEmitDate(
    ctx,
    opts,
    local,
    dateStyle,
    hasDate,
    push,
    literal,
    resolvedLocale
  );
  if (hasDate && hasTime) literal(", ");
  emitTime();

  if (parts.length === 0) {
    const fallback: IntlOptions = {
      year: "numeric",
      month: "numeric",
      day: "numeric",
    };
    if (opts.timeZone !== undefined) {
      fallback.timeZone = opts.timeZone;
    }
    return intlDateTimeParts(ctx, fallback, time, resolvedLocale);
  }

  return parts;
}

function intlNumberString(options: IntlNumberOptions, magnitude: number) {
  let display = magnitude;
  let compactSuffix = "";

  if (options.notation === "compact") {
    const shortUnits = [
      [1e12, "T"],
      [1e9, "B"],
      [1e6, "M"],
      [1e3, "K"],
    ] satisfies readonly (readonly [number, string])[];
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
      const [rawIntPart = "", rawDigits = ""] = text.split(".");
      const intPart = rawIntPart;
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

  let fraction = options.maximumFractionDigits ?? 0;
  if (options.notation === "compact") {
    fraction = Math.min(fraction, 1);
  }
  let text = display.toFixed(fraction);
  if (fraction > 0) {
    const [intPart = "", rawFraction = ""] = text.split(".");
    let fractionPart = rawFraction;
    while (fractionPart.endsWith("0")) {
      fractionPart = fractionPart.slice(0, -1);
    }
    const minimumFractionDigits = options.minimumFractionDigits ?? 0;
    if (fractionPart.length < minimumFractionDigits) {
      fractionPart += "0".repeat(minimumFractionDigits - fractionPart.length);
    }
    text = fractionPart.length > 0 ? intPart + "." + fractionPart : intPart;
  }
  return { text, compactSuffix };
}

function intlNumberAffix(options: IntlNumberOptions, magnitude: number) {
  const prefix: string[] = [];
  const suffix: string[] = [];

  if (options.style === "percent") {
    suffix.push("%");
  } else if (options.style === "currency" && options.currency) {
    const symbol =
      options.currencyDisplay === "code"
        ? options.currency
        : options.currencyDisplay === "name"
          ? options.currency + " currency"
          : Object.entries(intlCurrencySymbols()).find(
              ([currency]) => currency === options.currency
            )?.[1] || options.currency;
    prefix.push(symbol);
  } else if (options.style === "unit" && options.unit) {
    const unit = String(options.unit);
    const names = Object.entries(intlUnitTable()).find(
      ([name]) => name === unit
    )?.[1] || [unit, unit + "s"];
    suffix.push(" " + names[magnitude === 1 ? 0 : 1]);
  }

  return { prefix, suffix };
}

function intlGroupParts(
  push: (type: string, text: string) => unknown,
  intPart: string,
  useGrouping: boolean,
  groupSeparator = ","
) {
  if (!useGrouping || intPart.length <= 3) {
    push("integer", intPart);
    return;
  }

  const groups: string[] = [];
  let cursor = intPart.length;
  while (cursor > 3) {
    groups.unshift(intPart.slice(cursor - 3, cursor));
    cursor -= 3;
  }
  groups.unshift(intPart.slice(0, cursor));
  for (let index = 0; index < groups.length; index++) {
    if (index > 0) {
      push("group", groupSeparator);
    }
    push("integer", groups[index] || "");
  }
}

function intlNumberParts(options: IntlNumberOptions, value: unknown) {
  const parts: IntlFormatPart[] = [];
  const push = (type: string, text: unknown) => {
    parts.push({ type, value: String(text) });
  };
  const number = Number(value);

  if (Number.isNaN(number)) {
    return [{ type: "nan", value: "NaN" }];
  }

  const signed = options.style === "percent" ? number * 100 : number;
  const negative = signed < 0 || Object.is(signed, -0);
  const zero = signed === 0;
  const signParts: IntlFormatPart[] = [];

  if (negative) {
    if (
      options.signDisplay !== "never" &&
      !(options.signDisplay === "exceptZero" && zero)
    ) {
      signParts.push({ type: "minusSign", value: "-" });
    }
  } else if (
    options.signDisplay === "always" ||
    (options.signDisplay === "exceptZero" && !zero)
  ) {
    signParts.push({ type: "plusSign", value: "+" });
  }

  const magnitude = Math.abs(signed);
  const { prefix, suffix } = intlNumberAffix(options, magnitude);

  if (!Number.isFinite(magnitude)) {
    return [
      ...signParts,
      ...prefix.map((entry) => ({ type: "literal", value: entry })),
      { type: "infinity", value: "∞" },
      ...suffix.map((entry) => ({ type: "literal", value: entry })),
    ];
  }

  const { text, compactSuffix } = intlNumberString(options, magnitude);
  let [intPart = ""] = text.split(".");
  const fractionPart = text.split(".")[1] || "";

  while (intPart.length < options.minimumIntegerDigits) {
    intPart = "0" + intPart;
  }

  intlGroupParts(
    push,
    intPart,
    options.useGrouping,
    options.groupSeparator || ","
  );

  if (fractionPart.length > 0) {
    push("decimal", options.decimalSeparator || ".");
    push("fraction", fractionPart);
  }

  const trailing = compactSuffix ? [compactSuffix, ...suffix] : suffix;

  return [
    ...signParts,
    ...prefix.map((entry) => ({ type: "literal", value: entry })),
    ...parts,
    ...trailing.map((entry) => ({ type: "literal", value: entry })),
  ];
}

function intlCompare(
  left: unknown,
  right: unknown,
  options: IntlOptions | undefined
) {
  const opts = options || {};
  const sensitivity = opts.sensitivity || "variant";
  const numeric = opts.numeric === true;
  const ignorePunctuation = opts.ignorePunctuation === true;

  function prepare(value: unknown) {
    let text = String(value);
    if (ignorePunctuation) {
      text = text.replaceAll(/[!"#$%&'()*+,./:;<=>?@[\\\]^_`{|}~-]/g, "");
    }
    if (sensitivity === "base" || sensitivity === "accent") {
      text = text.toLowerCase();
    }
    if (sensitivity === "base" || sensitivity === "case") {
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

  function leadingNumber(text: string) {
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

function intlPlural(value: unknown, locale?: unknown) {
  const number = Math.abs(Number(value));
  const language = intlLocaleLanguage(locale);

  if (
    language === "ja" ||
    language === "zh" ||
    language === "ko" ||
    language === "th" ||
    language === "vi" ||
    language === "id" ||
    language === "ms"
  ) {
    return "other";
  }

  return number === 1 ? "one" : "other";
}

function intlOrdinal(value: unknown) {
  const number = Math.abs(Number(value));
  const mod100 = number % 100;
  const mod10 = number % 10;
  if (mod10 === 1 && mod100 !== 11) return "one";
  if (mod10 === 2 && mod100 !== 12) return "two";
  if (mod10 === 3 && mod100 !== 13) return "few";
  return "other";
}

function intlUnitNames(unit: unknown) {
  const table = intlUnitTable();
  const name = String(unit);
  return (
    Object.entries(table).find(([key]) => key === name)?.[1] || [
      name,
      name + "s",
    ]
  );
}

function intlListFormat(items: unknown, options: IntlOptions | undefined) {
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

function intlDefineConstructor(
  ctx: IntlContext,
  target: Record<string, unknown>,
  name: IntlConstructorName,
  helpers: IntlInstallerHelpers
) {
  const { h } = ctx;
  const builders: Record<
    IntlConstructorName,
    (context: IntlContext) => GuestClass
  > = {
    DateTimeFormat: helpers.intlBuildDateTimeFormat,
    NumberFormat: helpers.intlBuildNumberFormat,
    Collator: helpers.intlBuildCollator,
    PluralRules: helpers.intlBuildPluralRules,
    RelativeTimeFormat: helpers.intlBuildRelativeTimeFormat,
    ListFormat: helpers.intlBuildListFormat,
    DisplayNames: helpers.intlBuildDisplayNames,
    Segmenter: helpers.intlBuildSegmenter,
  };
  const Constructor = builders[name](ctx);

  h.tag(Constructor.prototype, "Intl." + name);
  h.mark(Constructor, name);
  h.define(target, name, Constructor, { enumerable: true });
}

/* 各格式化器构造器在 intl.js 的其余部分实现。 */
