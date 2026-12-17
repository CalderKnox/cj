/* oxlint-disable anti-slop/no-object-parameters, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-unsafe-type-assertion -- Intl formatter shims intentionally model arbitrary guest option dictionaries */
import type {
  IntlContext,
  IntlFormatPart,
  IntlNumberOptions,
  IntlOptions,
} from "./intl-types.js";
import type { GuestClass } from "./types.js";

interface IntlEntry {
  readonly locale: string;
  readonly options: IntlOptions;
}

interface NumberFormatEntry {
  readonly locale: string;
  readonly options: IntlNumberOptions;
}

interface SegmentRecord {
  readonly segment: string;
  readonly index: number;
  readonly input: string;
  readonly isWordLike: boolean;
}

type ResolvedIntlOptions = IntlOptions;

// These declarations describe helpers injected into the same guest scope before formatter builders run.
declare function intlLocaleList(locales: unknown, fallback: string): string[];
declare function intlLocaleLanguage(locale: unknown): string;
declare function intlDateTimeOptions(options: unknown): IntlOptions;
declare function intlNumberOptions(
  options: unknown,
  locale?: unknown
): IntlNumberOptions;
declare function intlDateTimeParts(
  ctx: IntlContext,
  options: IntlOptions,
  time: number,
  locale?: string
): IntlFormatPart[];
declare function intlNumberParts(
  options: IntlNumberOptions,
  value: unknown
): IntlFormatPart[];
declare function intlCompare(
  left: unknown,
  right: unknown,
  options: IntlOptions | undefined
): number;
declare function intlPlural(value: unknown, locale?: unknown): string;
declare function intlOrdinal(value: unknown): string;
declare function intlUnitNames(unit: unknown): string[];
declare function intlListFormat(
  items: unknown,
  options: IntlOptions | undefined
): string;

/**
 * Intl 格式化器实现。
 *
 * 作为 installer helpers 注入 guest，与 intl.js 的上下文 / 选项工具共享同一
 * 注入作用域。
 */
export function intlBuildDateTimeFormat(ctx: IntlContext) {
  const { h } = ctx;
  const state = new WeakMap<object, IntlEntry>();

  function entryFor(instance: object) {
    // SAFETY: every DateTimeFormat instance is initialized with a state entry.
    return state.get(instance) as IntlEntry;
  }

  function resolve(locales: unknown, options: unknown) {
    return {
      locale: intlLocaleList(locales, ctx.locale)[0] || ctx.locale,
      options: intlDateTimeOptions(options),
    };
  }

  function DateTimeFormat(this: object) {
    if (!new.target) {
      throw new TypeError("Constructor Intl.DateTimeFormat requires 'new'");
    }
    state.set(this, resolve(arguments[0], arguments[1]));
  }

  const formatCache = new WeakMap<object, (date?: unknown) => string>();
  h.accessor(
    DateTimeFormat.prototype,
    "format",
    {
      get(this: object) {
        let bound = formatCache.get(this);
        if (!bound) {
          bound = h.mark((date: unknown) => {
            const entry = entryFor(this);
            const time = date === undefined ? Date.now() : Number(date);
            return intlDateTimeParts(ctx, entry.options, time, entry.locale)
              .map((part) => part.value)
              .join("");
          }, "");
          formatCache.set(this, bound);
        }
        return bound;
      },
    },
    { enumerable: false }
  );

  const methodSource: Record<string, unknown> & ThisType<object> = {
    formatToParts(date: unknown) {
      const entry = entryFor(this);
      const time = date === undefined ? Date.now() : Number(date);
      return intlDateTimeParts(ctx, entry.options, time, entry.locale);
    },
    formatRange(start: unknown, end: unknown) {
      const entry = entryFor(this);
      const first = intlDateTimeParts(
        ctx,
        entry.options,
        Number(start),
        entry.locale
      )
        .map((part) => part.value)
        .join("");
      const second = intlDateTimeParts(
        ctx,
        entry.options,
        Number(end),
        entry.locale
      )
        .map((part) => part.value)
        .join("");
      return first === second ? first : first + " – " + second;
    },
    formatRangeToParts(start: unknown, end: unknown) {
      const entry = entryFor(this);
      const first = intlDateTimeParts(
        ctx,
        entry.options,
        Number(start),
        entry.locale
      );
      const second = intlDateTimeParts(
        ctx,
        entry.options,
        Number(end),
        entry.locale
      );
      return [
        ...first.map((part) => ({ ...part, source: "startRange" })),
        { type: "literal", value: " – ", source: "shared" },
        ...second.map((part) => ({ ...part, source: "endRange" })),
      ];
    },
    resolvedOptions() {
      const entry = entryFor(this);
      const options = entry.options;
      const result: ResolvedIntlOptions = {
        locale: entry.locale,
        calendar: "gregory",
        numberingSystem: "latn",
        timeZone: ctx.zoneId(options),
      };
      for (const key of [
        "weekday",
        "era",
        "year",
        "month",
        "day",
        "hour",
        "minute",
        "second",
        "timeZoneName",
        "dateStyle",
        "timeStyle",
      ]) {
        const value = options[key];
        if (value !== undefined) result[key] = value;
      }
      if (
        options.hour !== undefined ||
        options.minute !== undefined ||
        options.second !== undefined
      ) {
        result.hourCycle =
          options.hour12 === false || options.hourCycle === "h23"
            ? "h23"
            : "h12";
        result.hour12 = result.hourCycle === "h12";
      }
      return result;
    },
  };
  h.methods(DateTimeFormat.prototype, methodSource);

  h.define(
    DateTimeFormat,
    "supportedLocalesOf",
    h.mark((locales: unknown) => {
      void locales;
      return [];
    }, "supportedLocalesOf"),
    { enumerable: true }
  );

  // SAFETY: DateTimeFormat is the Web IDL constructor function exposed to guest code.
  return DateTimeFormat as GuestClass;
}

/** 构建 Intl.NumberFormat 兼容构造器，格式化缓存按实例复用。 */
export function intlBuildNumberFormat(ctx: IntlContext) {
  const { h } = ctx;
  const state = new WeakMap<object, NumberFormatEntry>();

  function entryFor(instance: object) {
    // SAFETY: every NumberFormat instance is initialized with a state entry.
    return state.get(instance) as NumberFormatEntry;
  }

  function resolve(locales: unknown, options: unknown) {
    const locale = intlLocaleList(locales, ctx.locale)[0] || ctx.locale;
    return {
      locale,
      options: intlNumberOptions(options, locale),
    };
  }

  function NumberFormat(this: object) {
    if (!new.target) {
      throw new TypeError("Constructor Intl.NumberFormat requires 'new'");
    }
    state.set(this, resolve(arguments[0], arguments[1]));
  }

  const formatCache = new WeakMap<object, (value: unknown) => string>();
  h.accessor(
    NumberFormat.prototype,
    "format",
    {
      get(this: object) {
        let bound = formatCache.get(this);
        if (!bound) {
          bound = h.mark((value: unknown) => {
            const entry = entryFor(this);
            return intlNumberParts(entry.options, value)
              .map((part) => part.value)
              .join("");
          }, "");
          formatCache.set(this, bound);
        }
        return bound;
      },
    },
    { enumerable: false }
  );

  const methodSource: Record<string, unknown> & ThisType<object> = {
    formatToParts(value: unknown) {
      const entry = entryFor(this);
      return intlNumberParts(entry.options, value);
    },
    resolvedOptions() {
      const entry = entryFor(this);
      const options = entry.options;
      const result: ResolvedIntlOptions = {
        locale: entry.locale,
        numberingSystem: "latn",
        style: options.style,
        minimumIntegerDigits: options.minimumIntegerDigits,
        minimumFractionDigits: options.minimumFractionDigits,
        maximumFractionDigits: options.maximumFractionDigits,
        useGrouping: options.useGrouping,
        notation: options.notation,
        signDisplay: options.signDisplay,
      };
      if (options.currency) {
        result.currency = options.currency;
        result.currencyDisplay = options.currencyDisplay;
      }
      if (options.unit) {
        result.unit = options.unit;
        result.unitDisplay = options.unitDisplay;
      }
      return result;
    },
  };
  h.methods(NumberFormat.prototype, methodSource);

  h.define(
    NumberFormat,
    "supportedLocalesOf",
    h.mark((locales: unknown) => {
      void locales;
      return [];
    }, "supportedLocalesOf"),
    { enumerable: true }
  );

  // SAFETY: NumberFormat is the Web IDL constructor function exposed to guest code.
  return NumberFormat as GuestClass;
}

/** 构建 Intl.Collator 兼容构造器，compare 按实例惰性绑定。 */
export function intlBuildCollator(ctx: IntlContext) {
  const { h } = ctx;
  const state = new WeakMap<object, IntlEntry>();

  function entryFor(instance: object) {
    // SAFETY: every Collator instance is initialized with a state entry.
    return state.get(instance) as IntlEntry;
  }

  function Collator(this: object) {
    if (!new.target) {
      throw new TypeError("Constructor Intl.Collator requires 'new'");
    }
    state.set(this, {
      locale: intlLocaleList(arguments[0], ctx.locale)[0] || ctx.locale,
      options: arguments[1] || {},
    });
  }

  const compareCache = new WeakMap<
    object,
    (left: unknown, right: unknown) => number
  >();
  h.accessor(
    Collator.prototype,
    "compare",
    {
      get(this: object) {
        let bound = compareCache.get(this);
        if (!bound) {
          bound = h.mark((left: unknown, right: unknown) => {
            return intlCompare(left, right, entryFor(this).options);
          }, "");
          compareCache.set(this, bound);
        }
        return bound;
      },
    },
    { enumerable: false }
  );

  const methodSource: Record<string, unknown> & ThisType<object> = {
    resolvedOptions() {
      const entry = entryFor(this);
      return {
        locale: entry.locale,
        usage: entry.options.usage || "sort",
        sensitivity: entry.options.sensitivity || "variant",
        ignorePunctuation: entry.options.ignorePunctuation === true,
        numeric: entry.options.numeric === true,
        caseFirst: entry.options.caseFirst || "false",
      };
    },
  };
  h.methods(Collator.prototype, methodSource);

  h.define(
    Collator,
    "supportedLocalesOf",
    h.mark((locales: unknown) => {
      void locales;
      return [];
    }, "supportedLocalesOf"),
    { enumerable: true }
  );

  // SAFETY: Collator is the Web IDL constructor function exposed to guest code.
  return Collator as GuestClass;
}

/** 构建 Intl.PluralRules 兼容构造器，提供 select / selectRange。 */
export function intlBuildPluralRules(ctx: IntlContext) {
  const { h } = ctx;
  const state = new WeakMap<object, IntlEntry>();

  function entryFor(instance: object) {
    // SAFETY: every PluralRules instance is initialized with a state entry.
    return state.get(instance) as IntlEntry;
  }

  function PluralRules(this: object) {
    if (!new.target) {
      throw new TypeError("Constructor Intl.PluralRules requires 'new'");
    }
    state.set(this, {
      locale: intlLocaleList(arguments[0], ctx.locale)[0] || ctx.locale,
      options: arguments[1] || {},
    });
  }

  const methodSource: Record<string, unknown> & ThisType<object> = {
    select(value: unknown) {
      const entry = entryFor(this);
      const options = entry.options;
      if (options.type === "ordinal") return intlOrdinal(value);
      return intlPlural(value, entry.locale);
    },
    selectRange(start: unknown, end: unknown) {
      const entry = entryFor(this);
      const options = entry.options;
      const category =
        options.type === "ordinal"
          ? intlOrdinal(end)
          : intlPlural(end, entry.locale);
      const startCategory =
        options.type === "ordinal"
          ? intlOrdinal(start)
          : intlPlural(start, entry.locale);
      return startCategory === category ? category : "other";
    },
    resolvedOptions() {
      const entry = entryFor(this);
      return {
        locale: entry.locale,
        type: entry.options.type || "cardinal",
        minimumIntegerDigits: 1,
        minimumFractionDigits: 0,
        maximumFractionDigits: 3,
        pluralCategories: ["one", "other"],
      };
    },
  };
  h.methods(PluralRules.prototype, methodSource);

  // SAFETY: PluralRules is the Web IDL constructor function exposed to guest code.
  return PluralRules as GuestClass;
}

/** 构建 Intl.RelativeTimeFormat 兼容构造器，支持数字与自动用语。 */
export function intlBuildRelativeTimeFormat(ctx: IntlContext) {
  const { h } = ctx;
  const state = new WeakMap<object, IntlEntry>();

  function entryFor(instance: object) {
    // SAFETY: every RelativeTimeFormat instance is initialized with a state entry.
    return state.get(instance) as IntlEntry;
  }

  function RelativeTimeFormat(this: object) {
    if (!new.target) {
      throw new TypeError("Constructor Intl.RelativeTimeFormat requires 'new'");
    }
    state.set(this, {
      locale: intlLocaleList(arguments[0], ctx.locale)[0] || ctx.locale,
      options: arguments[1] || {},
    });
  }

  function localizedDayNames(language: string) {
    if (language === "de") return ["Tag", "Tage"];
    if (language === "fr") return ["jour", "jours"];
    if (language === "es") return ["día", "días"];
    if (language === "it") return ["giorno", "giorni"];
    if (language === "pt") return ["dia", "dias"];
    if (language === "ja") return ["日", "日"];
    if (language === "zh") return ["天", "天"];
    if (language === "ko") return ["일", "일"];
    return null;
  }

  function localizedFrame(language: string, negative: boolean) {
    if (language === "de") return negative ? "vor {n} {unit}" : "in {n} {unit}";
    if (language === "fr") {
      return negative ? "il y a {n} {unit}" : "dans {n} {unit}";
    }
    if (language === "es") {
      return negative ? "hace {n} {unit}" : "dentro de {n} {unit}";
    }
    if (language === "it") {
      return negative ? "{n} {unit} fa" : "tra {n} {unit}";
    }
    if (language === "pt") {
      return negative ? "há {n} {unit}" : "em {n} {unit}";
    }
    if (language === "ja") return negative ? "{n} {unit}前" : "{n} {unit}後";
    if (language === "zh") return negative ? "{n}{unit}前" : "{n}{unit}後";
    if (language === "ko") return negative ? "{n}{unit} 전" : "{n}{unit} 후";
    return null;
  }

  function relativeParts(
    value: unknown,
    unit: unknown,
    options: IntlOptions,
    locale: string
  ) {
    const number = Number(value);
    const names = intlUnitNames(String(unit));
    const index = Math.abs(number) === 1 ? 0 : 1;
    const numeric = options.numeric || "always";
    const language = intlLocaleLanguage(locale);

    if (numeric === "auto" && String(unit) === "day" && language === "en") {
      if (number === 0) return [{ type: "literal", value: "today" }];
      if (number === 1) return [{ type: "literal", value: "tomorrow" }];
      if (number === -1) return [{ type: "literal", value: "yesterday" }];
    }
    if (numeric === "auto" && String(unit) === "second" && number === 0) {
      return [{ type: "literal", value: language === "en" ? "now" : "0" }];
    }

    if (language !== "en") {
      const frame = localizedFrame(language, number < 0);
      const localizedDays =
        String(unit) === "day" ? localizedDayNames(language) : null;
      const unitNames = localizedDays || names;
      if (frame) {
        const text = frame
          .replace("{n}", String(Math.abs(number)))
          .replace("{unit}", unitNames[index] || String(unit));
        return [{ type: "literal", value: text }];
      }
    }

    const parts: IntlFormatPart[] = [];
    if (number < 0) {
      parts.push({ type: "integer", value: String(Math.abs(number)) });
      parts.push({ type: "literal", value: " " });
      parts.push({ type: "unit", value: names[index] || String(unit) });
      parts.push({ type: "literal", value: " ago" });
    } else {
      parts.push({ type: "literal", value: "in " });
      parts.push({ type: "integer", value: String(number) });
      parts.push({ type: "literal", value: " " });
      parts.push({ type: "unit", value: names[index] || String(unit) });
    }
    return parts;
  }

  const methodSource: Record<string, unknown> & ThisType<object> = {
    format(value: unknown, unit: unknown) {
      const entry = entryFor(this);
      return relativeParts(value, unit, entry.options, entry.locale)
        .map((part) => part.value)
        .join("");
    },
    formatToParts(value: unknown, unit: unknown) {
      const entry = entryFor(this);
      return relativeParts(value, unit, entry.options, entry.locale);
    },
    resolvedOptions() {
      const entry = entryFor(this);
      return {
        locale: entry.locale,
        style: entry.options.style || "long",
        numeric: entry.options.numeric || "always",
        numberingSystem: "latn",
      };
    },
  };
  h.methods(RelativeTimeFormat.prototype, methodSource);

  // SAFETY: RelativeTimeFormat is the Web IDL constructor function exposed to guest code.
  return RelativeTimeFormat as GuestClass;
}

/** 构建 Intl.ListFormat 兼容构造器，按语言连接列表项。 */
export function intlBuildListFormat(ctx: IntlContext) {
  const { h } = ctx;
  const state = new WeakMap<object, IntlEntry>();

  function entryFor(instance: object) {
    // SAFETY: every ListFormat instance is initialized with a state entry.
    return state.get(instance) as IntlEntry;
  }

  function ListFormat(this: object) {
    if (!new.target) {
      throw new TypeError("Constructor Intl.ListFormat requires 'new'");
    }
    state.set(this, {
      locale: intlLocaleList(arguments[0], ctx.locale)[0] || ctx.locale,
      options: arguments[1] || {},
    });
  }

  const methodSource: Record<string, unknown> & ThisType<object> = {
    format(list: unknown) {
      return intlListFormat(list, entryFor(this).options);
    },
    formatToParts(list: unknown) {
      const options = entryFor(this).options;
      // SAFETY: Intl.ListFormat accepts array-like iterable inputs.
      const items = Array.prototype.slice.call(list) as unknown[];
      if (items.length === 0) return [];
      if (items.length === 1)
        return [{ type: "element", value: String(items[0]) }];
      const formatted = intlListFormat(items, options);
      return [{ type: "element", value: formatted }];
    },
    resolvedOptions() {
      const entry = entryFor(this);
      return {
        locale: entry.locale,
        type: entry.options.type || "conjunction",
        style: entry.options.style || "long",
      };
    },
  };
  h.methods(ListFormat.prototype, methodSource);

  // SAFETY: ListFormat is the Web IDL constructor function exposed to guest code.
  return ListFormat as GuestClass;
}

/** 构建 Intl.DisplayNames 兼容构造器，返回语言 / 地区 / 货币显示名。 */
export function intlBuildDisplayNames(ctx: IntlContext) {
  const { h } = ctx;
  const state = new WeakMap<object, IntlEntry>();

  function entryFor(instance: object) {
    // SAFETY: every DisplayNames instance is initialized with a state entry.
    return state.get(instance) as IntlEntry;
  }

  function DisplayNames(this: object) {
    if (!new.target) {
      throw new TypeError("Constructor Intl.DisplayNames requires 'new'");
    }
    state.set(this, {
      locale: intlLocaleList(arguments[0], ctx.locale)[0] || ctx.locale,
      options: arguments[1] || {},
    });
  }

  const methodSource: Record<string, unknown> & ThisType<object> = {
    of(code: unknown) {
      const options = entryFor(this).options;
      const value = String(code);
      const type = options.type || "language";
      const language =
        Object.entries({
          en: "English",
          fr: "French",
          de: "German",
          es: "Spanish",
          zh: "Chinese",
          ja: "Japanese",
          ko: "Korean",
          ru: "Russian",
          ar: "Arabic",
          pt: "Portuguese",
          it: "Italian",
          nl: "Dutch",
        }).find(([languageCode]) => languageCode === value)?.[1] || value;
      if (type === "region") {
        return (
          Object.entries({
            US: "United States",
            GB: "United Kingdom",
            CN: "China",
            JP: "Japan",
            DE: "Germany",
            FR: "France",
            ES: "Spain",
          }).find(([regionCode]) => regionCode === value)?.[1] || value
        );
      }
      if (type === "currency") {
        return (
          Object.entries({
            USD: "US Dollar",
            EUR: "Euro",
            GBP: "British Pound",
            JPY: "Japanese Yen",
            CNY: "Chinese Yuan",
          }).find(([currencyCode]) => currencyCode === value)?.[1] || value
        );
      }
      return language;
    },
    resolvedOptions() {
      const entry = entryFor(this);
      return {
        locale: entry.locale,
        style: entry.options.style || "long",
        type: entry.options.type || "language",
        fallback: entry.options.fallback || "code",
      };
    },
  };
  h.methods(DisplayNames.prototype, methodSource);

  // SAFETY: DisplayNames is the Web IDL constructor function exposed to guest code.
  return DisplayNames as GuestClass;
}

/** 构建 Intl.Segmenter 兼容构造器，按字素或单词切分文本。 */
export function intlBuildSegmenter(ctx: IntlContext) {
  const { h } = ctx;
  const state = new WeakMap<object, IntlEntry>();

  function entryFor(instance: object) {
    // SAFETY: every Segmenter instance is initialized with a state entry.
    return state.get(instance) as IntlEntry;
  }

  function Segmenter(this: object) {
    if (!new.target) {
      throw new TypeError("Constructor Intl.Segmenter requires 'new'");
    }
    state.set(this, {
      locale: intlLocaleList(arguments[0], ctx.locale)[0] || ctx.locale,
      options: arguments[1] || {},
    });
  }

  const methodSource: Record<string, unknown> & ThisType<object> = {
    segment(input: unknown) {
      const text = String(input);
      const granularity = entryFor(this).options.granularity || "grapheme";
      const units =
        granularity === "word"
          ? text.match(/\S+|\s+/g) || []
          : Array.from(text);
      const segments: SegmentRecord[] = [];
      let index = 0;

      for (const unit of units) {
        segments.push({
          segment: unit,
          index,
          input: text,
          isWordLike: /[\wÀ-ɏ]/.test(unit),
        });
        index += unit.length;
      }

      return {
        [Symbol.iterator]() {
          return segments[Symbol.iterator]();
        },
        containing(position: unknown) {
          const indexValue = Number(position);
          for (const entry of segments) {
            if (
              entry.index <= indexValue &&
              indexValue < entry.index + entry.segment.length
            ) {
              return entry;
            }
          }
          return null;
        },
      };
    },
    resolvedOptions() {
      const entry = entryFor(this);
      return {
        locale: entry.locale,
        granularity: entry.options.granularity || "grapheme",
      };
    },
  };
  h.methods(Segmenter.prototype, methodSource);

  // SAFETY: Segmenter is the Web IDL constructor function exposed to guest code.
  return Segmenter as GuestClass;
}
