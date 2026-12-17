/* oxlint-disable anti-slop/no-object-parameters, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type -- Intl helpers operate on arbitrary guest option dictionaries */
import type { GuestClass, GuestGlobal, HelperBag } from "./types.js";

/** Clock fields consumed by the deterministic Intl baseline. */
export interface IntlClockConfig {
  readonly timezoneOffsetMinutes?: unknown;
  readonly timezoneId?: unknown;
  readonly timezoneShort?: unknown;
  readonly timezoneName?: unknown;
}

/** JSON-safe Intl installer configuration consumed from the runtime envelope. */
export interface IntlConfig {
  readonly locale?: unknown;
  readonly clock?: IntlClockConfig | null;
}

/** Arbitrary guest option dictionary with named domain ownership. */
export interface IntlOptions {
  [key: string]: unknown;
}

/** Calendar fields derived from a virtual-clock timestamp. */
export interface IntlLocalParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly weekday: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly millisecond: number;
}

/** ECMA-402-compatible date/number formatting part. */
export interface IntlFormatPart {
  readonly type: string;
  readonly value: string;
  readonly source?: string;
}

/** Normalized NumberFormat options used by all number formatters. */
export interface IntlNumberOptions {
  style: unknown;
  currency: string | undefined;
  currencyDisplay: unknown;
  unit: unknown;
  unitDisplay: unknown;
  useGrouping: boolean;
  notation: unknown;
  compactDisplay: unknown;
  signDisplay: unknown;
  minimumIntegerDigits: number;
  minimumFractionDigits: number | undefined;
  maximumFractionDigits: number | undefined;
  minimumSignificantDigits: number | undefined;
  maximumSignificantDigits: number | undefined;
  numberingSystem: string;
  decimalSeparator?: string;
  groupSeparator?: string;
}

/** Shared environment and date helpers injected with the Intl installer. */
export interface IntlContext {
  readonly g: GuestGlobal;
  readonly h: HelperBag;
  readonly locale: string;
  readonly timeZone: string;
  readonly zoneShort: string;
  readonly zoneName: string;
  readonly offset: number;
  readonly shortDays: readonly string[];
  readonly longDays: readonly string[];
  readonly shortMonths: readonly string[];
  readonly longMonths: readonly string[];
  readonly pad2: (value: number) => string;
  readonly localParts: (time: number) => IntlLocalParts;
  readonly zoneId: (options: IntlOptions | undefined) => string;
  readonly zoneOffset: (options: IntlOptions | undefined) => number;
}

/** Same-scope formatter constructors injected before the Intl main installer. */
export interface IntlInstallerHelpers {
  readonly intlBuildDateTimeFormat: (ctx: IntlContext) => GuestClass;
  readonly intlBuildNumberFormat: (ctx: IntlContext) => GuestClass;
  readonly intlBuildCollator: (ctx: IntlContext) => GuestClass;
  readonly intlBuildPluralRules: (ctx: IntlContext) => GuestClass;
  readonly intlBuildRelativeTimeFormat: (ctx: IntlContext) => GuestClass;
  readonly intlBuildListFormat: (ctx: IntlContext) => GuestClass;
  readonly intlBuildDisplayNames: (ctx: IntlContext) => GuestClass;
  readonly intlBuildSegmenter: (ctx: IntlContext) => GuestClass;
}

/** Constructors exposed on the guest Intl object. */
export type IntlConstructorName =
  | "DateTimeFormat"
  | "NumberFormat"
  | "Collator"
  | "PluralRules"
  | "RelativeTimeFormat"
  | "ListFormat"
  | "DisplayNames"
  | "Segmenter";
