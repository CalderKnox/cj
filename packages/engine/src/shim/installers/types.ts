/* oxlint-disable anti-slop/no-object-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- guest-realm contracts intentionally model arbitrary browser JS values and callable objects */
import type { JsonObject, JsonSerializable } from "../../hash.js";

/** Mutable guest global object assembled inside the isolated realm. */
export interface GuestGlobal {
  [key: string]: unknown;
  [key: symbol]: unknown;
}

/** Guest-realm callback with arbitrary host-observable arguments and result. */
export type GuestCallback = (...args: unknown[]) => unknown;

/** Arbitrary guest-realm object owner (instances, accessor receivers). */
export type GuestObject = object;

/** Arbitrary guest-realm value crossing an installer call boundary. */
export type GuestValue =
  | JsonSerializable
  | GuestCallback
  | GuestObject
  | undefined;

/** Constructable guest class with a mutable prototype. */
export interface GuestClass {
  (...args: unknown[]): unknown;
  new (...args: unknown[]): object;
  prototype: object;
}

/** Parsed guest URL fields. */
export interface GuestUrl {
  href: string;
  origin: string;
  protocol: string;
  host: string;
  hostname: string;
  port: string;
  pathname: string;
  search: string;
  hash: string;
  username: string;
  password: string;
}

/** Shared property descriptor flags. */
export interface PropertyOptions {
  readonly enumerable?: boolean;
  readonly configurable?: boolean;
  readonly writable?: boolean;
}

/** Same-scope helper functions injected before the selected installer. */
export interface HelperBag {
  windowProto: object | null;
  readonly mathRandom: () => number;
  readonly entropyRandom: () => number;
  readonly define: (
    target: object,
    name: PropertyKey,
    value: unknown,
    descriptor?: PropertyDescriptor
  ) => void;
  readonly accessor: (
    target: object,
    name: PropertyKey,
    descriptor: PropertyDescriptor,
    options?: PropertyOptions
  ) => void;
  readonly accessors: (
    target: object,
    source: object,
    options?: PropertyOptions
  ) => void;
  readonly windowAccessors: (source: object, options?: PropertyOptions) => void;
  readonly methods: (target: object, source: object) => void;
  readonly operations: (
    target: object,
    source: object,
    options?: PropertyOptions
  ) => void;
  readonly tag: (object: object, name: string) => void;
  readonly mark: <Fn extends GuestSourceFunction>(fn: Fn, name: string) => Fn;
  readonly defineClass: (name: string, parentPrototype?: object) => GuestClass;
  readonly now: () => number;
  readonly schedule: (
    fn: unknown,
    delay: unknown,
    args: readonly unknown[],
    interval: boolean
  ) => number;
  readonly cancelTimer: (id: unknown) => void;
  readonly log: (level: string, args: readonly unknown[]) => void;
  readonly parseUrl: (input: string, base?: string) => GuestUrl | null;
  readonly installBase64: () => void;
  readonly installDateShim: () => void;
  readonly installRandom: () => void;
  readonly installTextCodec: () => void;
  readonly installUrl: () => void;
  readonly isQuickJS: boolean;
}

/** Deterministic screen profile passed into the screen installer. */
export interface ScreenConfig extends JsonObject {
  readonly profile?: string;
  readonly screen: {
    readonly width: number;
    readonly height: number;
    readonly availWidth: number;
    readonly availHeight: number;
    readonly availLeft: number;
    readonly availTop: number;
    readonly colorDepth: number;
    readonly pixelDepth: number;
    readonly orientation: {
      readonly type: string;
      readonly angle: number;
    };
  };
}

/** Function source injected into the guest realm after stringification. */
export type GuestSourceFunction = (...args: never[]) => unknown;

/** Main installer plus optional same-scope helper functions. */
export interface GuestInstallerSpec {
  readonly main: GuestSourceFunction;
  readonly helpers: readonly GuestSourceFunction[];
}
