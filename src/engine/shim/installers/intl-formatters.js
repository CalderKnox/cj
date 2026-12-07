/**
 * Intl 格式化器实现。
 *
 * 作为 installer helpers 注入 guest，与 intl.js 的上下文 / 选项工具共享同一
 * 注入作用域。
 */
export function intlBuildDateTimeFormat(ctx) {
  const { h } = ctx;
  const state = new WeakMap();

  function resolve(locales, options) {
    return {
      locale: intlLocaleList(locales, ctx.locale)[0],
      options: intlDateTimeOptions(options),
    };
  }

  function DateTimeFormat() {
    if (!new.target) {
      throw new TypeError("Constructor Intl.DateTimeFormat requires 'new'");
    }
    state.set(this, resolve(arguments[0], arguments[1]));
  }

  const formatCache = new WeakMap();
  h.accessor(
    DateTimeFormat.prototype,
    "format",
    {
      get() {
        let bound = formatCache.get(this);
        if (!bound) {
          const instance = this;
          bound = h.mark((date) => {
            const entry = state.get(instance);
            const time = date === undefined ? Date.now() : Number(date);
            return intlDateTimeParts(ctx, entry.options, time)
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

  h.methods(DateTimeFormat.prototype, {
    formatToParts(date) {
      const entry = state.get(this);
      const time = date === undefined ? Date.now() : Number(date);
      return intlDateTimeParts(ctx, entry.options, time);
    },
    formatRange(start, end) {
      const entry = state.get(this);
      const first = intlDateTimeParts(ctx, entry.options, Number(start))
        .map((part) => part.value)
        .join("");
      const second = intlDateTimeParts(ctx, entry.options, Number(end))
        .map((part) => part.value)
        .join("");
      return first === second ? first : first + " – " + second;
    },
    formatRangeToParts(start, end) {
      const entry = state.get(this);
      const first = intlDateTimeParts(ctx, entry.options, Number(start));
      const second = intlDateTimeParts(ctx, entry.options, Number(end));
      return [
        ...first.map((part) => ({ ...part, source: "startRange" })),
        { type: "literal", value: " – ", source: "shared" },
        ...second.map((part) => ({ ...part, source: "endRange" })),
      ];
    },
    resolvedOptions() {
      const entry = state.get(this);
      const options = entry.options;
      const result = {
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
        if (options[key] !== undefined) result[key] = options[key];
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
  });

  h.define(
    DateTimeFormat,
    "supportedLocalesOf",
    h.mark((locales) => {
      void locales;
      return [];
    }, "supportedLocalesOf"),
    { enumerable: true }
  );

  return DateTimeFormat;
}

/** 构建 Intl.NumberFormat 兼容构造器，格式化缓存按实例复用。 */
export function intlBuildNumberFormat(ctx) {
  const { h } = ctx;
  const state = new WeakMap();

  function resolve(locales, options) {
    return {
      locale: intlLocaleList(locales, ctx.locale)[0],
      options: intlNumberOptions(options),
    };
  }

  function NumberFormat() {
    if (!new.target) {
      throw new TypeError("Constructor Intl.NumberFormat requires 'new'");
    }
    state.set(this, resolve(arguments[0], arguments[1]));
  }

  const formatCache = new WeakMap();
  h.accessor(
    NumberFormat.prototype,
    "format",
    {
      get() {
        let bound = formatCache.get(this);
        if (!bound) {
          const instance = this;
          bound = h.mark((value) => {
            const entry = state.get(instance);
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

  h.methods(NumberFormat.prototype, {
    formatToParts(value) {
      const entry = state.get(this);
      return intlNumberParts(entry.options, value);
    },
    resolvedOptions() {
      const entry = state.get(this);
      const options = entry.options;
      const result = {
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
  });

  h.define(
    NumberFormat,
    "supportedLocalesOf",
    h.mark((locales) => {
      void locales;
      return [];
    }, "supportedLocalesOf"),
    { enumerable: true }
  );

  return NumberFormat;
}

/** 构建 Intl.Collator 兼容构造器，compare 按实例惰性绑定。 */
export function intlBuildCollator(ctx) {
  const { h } = ctx;
  const state = new WeakMap();

  function Collator() {
    if (!new.target) {
      throw new TypeError("Constructor Intl.Collator requires 'new'");
    }
    state.set(this, {
      locale: intlLocaleList(arguments[0], ctx.locale)[0],
      options: arguments[1] || {},
    });
  }

  const compareCache = new WeakMap();
  h.accessor(
    Collator.prototype,
    "compare",
    {
      get() {
        let bound = compareCache.get(this);
        if (!bound) {
          const instance = this;
          bound = h.mark((left, right) => {
            return intlCompare(left, right, state.get(instance).options);
          }, "");
          compareCache.set(this, bound);
        }
        return bound;
      },
    },
    { enumerable: false }
  );

  h.methods(Collator.prototype, {
    resolvedOptions() {
      const entry = state.get(this);
      return {
        locale: entry.locale,
        usage: entry.options.usage || "sort",
        sensitivity: entry.options.sensitivity || "variant",
        ignorePunctuation: entry.options.ignorePunctuation === true,
        numeric: entry.options.numeric === true,
        caseFirst: entry.options.caseFirst || "false",
      };
    },
  });

  h.define(
    Collator,
    "supportedLocalesOf",
    h.mark((locales) => {
      void locales;
      return [];
    }, "supportedLocalesOf"),
    { enumerable: true }
  );

  return Collator;
}

/** 构建 Intl.PluralRules 兼容构造器，提供 select / selectRange。 */
export function intlBuildPluralRules(ctx) {
  const { h } = ctx;
  const state = new WeakMap();

  function PluralRules() {
    if (!new.target) {
      throw new TypeError("Constructor Intl.PluralRules requires 'new'");
    }
    state.set(this, {
      locale: intlLocaleList(arguments[0], ctx.locale)[0],
      options: arguments[1] || {},
    });
  }

  h.methods(PluralRules.prototype, {
    select(value) {
      const options = state.get(this).options;
      if (options.type === "ordinal") return intlOrdinal(value);
      return intlPlural(value);
    },
    selectRange(start, end) {
      const options = state.get(this).options;
      const category =
        options.type === "ordinal" ? intlOrdinal(end) : intlPlural(end);
      return intlPlural(start) === category ? category : "other";
    },
    resolvedOptions() {
      const entry = state.get(this);
      return {
        locale: entry.locale,
        type: entry.options.type || "cardinal",
        minimumIntegerDigits: 1,
        minimumFractionDigits: 0,
        maximumFractionDigits: 3,
        pluralCategories: ["one", "other"],
      };
    },
  });

  return PluralRules;
}

/** 构建 Intl.RelativeTimeFormat 兼容构造器，支持数字与自动用语。 */
export function intlBuildRelativeTimeFormat(ctx) {
  const { h } = ctx;
  const state = new WeakMap();

  function RelativeTimeFormat() {
    if (!new.target) {
      throw new TypeError("Constructor Intl.RelativeTimeFormat requires 'new'");
    }
    state.set(this, {
      locale: intlLocaleList(arguments[0], ctx.locale)[0],
      options: arguments[1] || {},
    });
  }

  function relativeParts(value, unit, options) {
    const number = Number(value);
    const names = intlUnitNames(String(unit));
    const index = Math.abs(number) === 1 ? 0 : 1;
    const numeric = options.numeric || "always";

    if (numeric === "auto" && Math.abs(number) === 1) {
      if (String(unit) === "day") {
        if (number === 0) return [{ type: "literal", value: "today" }];
        return [
          { type: "literal", value: number > 0 ? "tomorrow" : "yesterday" },
        ];
      }
      if (String(unit) === "second" && number === 0) {
        return [{ type: "literal", value: "now" }];
      }
    }

    const parts = [];
    if (number < 0) {
      parts.push({ type: "integer", value: String(Math.abs(number)) });
      parts.push({ type: "literal", value: " " });
      parts.push({ type: "unit", value: names[index] });
      parts.push({ type: "literal", value: " ago" });
    } else {
      parts.push({ type: "literal", value: "in " });
      parts.push({ type: "integer", value: String(number) });
      parts.push({ type: "literal", value: " " });
      parts.push({ type: "unit", value: names[index] });
    }
    return parts;
  }

  h.methods(RelativeTimeFormat.prototype, {
    format(value, unit) {
      return relativeParts(value, unit, state.get(this).options)
        .map((part) => part.value)
        .join("");
    },
    formatToParts(value, unit) {
      return relativeParts(value, unit, state.get(this).options);
    },
    resolvedOptions() {
      const entry = state.get(this);
      return {
        locale: entry.locale,
        style: entry.options.style || "long",
        numeric: entry.options.numeric || "always",
        numberingSystem: "latn",
      };
    },
  });

  return RelativeTimeFormat;
}

/** 构建 Intl.ListFormat 兼容构造器，按语言连接列表项。 */
export function intlBuildListFormat(ctx) {
  const { h } = ctx;
  const state = new WeakMap();

  function ListFormat() {
    if (!new.target) {
      throw new TypeError("Constructor Intl.ListFormat requires 'new'");
    }
    state.set(this, {
      locale: intlLocaleList(arguments[0], ctx.locale)[0],
      options: arguments[1] || {},
    });
  }

  h.methods(ListFormat.prototype, {
    format(list) {
      return intlListFormat(list, state.get(this).options);
    },
    formatToParts(list) {
      const options = state.get(this).options;
      const items = Array.prototype.slice.call(list);
      if (items.length === 0) return [];
      if (items.length === 1)
        return [{ type: "element", value: String(items[0]) }];
      const formatted = intlListFormat(items, options);
      return [{ type: "element", value: formatted }];
    },
    resolvedOptions() {
      const entry = state.get(this);
      return {
        locale: entry.locale,
        type: entry.options.type || "conjunction",
        style: entry.options.style || "long",
      };
    },
  });

  return ListFormat;
}

/** 构建 Intl.DisplayNames 兼容构造器，返回语言 / 地区 / 货币显示名。 */
export function intlBuildDisplayNames(ctx) {
  const { h } = ctx;
  const state = new WeakMap();

  function DisplayNames() {
    if (!new.target) {
      throw new TypeError("Constructor Intl.DisplayNames requires 'new'");
    }
    state.set(this, {
      locale: intlLocaleList(arguments[0], ctx.locale)[0],
      options: arguments[1] || {},
    });
  }

  h.methods(DisplayNames.prototype, {
    of(code) {
      const options = state.get(this).options;
      const value = String(code);
      const type = options.type || "language";
      const language =
        {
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
        }[value] || value;
      if (type === "region") {
        return (
          {
            US: "United States",
            GB: "United Kingdom",
            CN: "China",
            JP: "Japan",
            DE: "Germany",
            FR: "France",
            ES: "Spain",
          }[value] || value
        );
      }
      if (type === "currency") {
        return (
          {
            USD: "US Dollar",
            EUR: "Euro",
            GBP: "British Pound",
            JPY: "Japanese Yen",
            CNY: "Chinese Yuan",
          }[value] || value
        );
      }
      return language;
    },
    resolvedOptions() {
      const entry = state.get(this);
      return {
        locale: entry.locale,
        style: entry.options.style || "long",
        type: entry.options.type || "language",
        fallback: entry.options.fallback || "code",
      };
    },
  });

  return DisplayNames;
}

/** 构建 Intl.Segmenter 兼容构造器，按字素或单词切分文本。 */
export function intlBuildSegmenter(ctx) {
  const { h } = ctx;
  const state = new WeakMap();

  function Segmenter() {
    if (!new.target) {
      throw new TypeError("Constructor Intl.Segmenter requires 'new'");
    }
    state.set(this, {
      locale: intlLocaleList(arguments[0], ctx.locale)[0],
      options: arguments[1] || {},
    });
  }

  h.methods(Segmenter.prototype, {
    segment(input) {
      const text = String(input);
      const granularity = state.get(this).options.granularity || "grapheme";
      const units =
        granularity === "word"
          ? text.match(/\S+|\s+/g) || []
          : Array.from(text);
      const segments = [];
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
        containing(position) {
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
      const entry = state.get(this);
      return {
        locale: entry.locale,
        granularity: entry.options.granularity || "grapheme",
      };
    },
  });

  return Segmenter;
}
