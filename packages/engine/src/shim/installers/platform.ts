/* oxlint-disable anti-slop/no-known-value-widening, anti-slop/no-object-parameters, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-unsafe-type-assertion -- guest platform shims intentionally model arbitrary browser realm values */
import type { JsonObject } from "../../hash.js";
import type {
  GuestClass,
  GuestGlobal,
  GuestInstallerSpec,
  HelperBag,
} from "./types.js";

interface DomExceptionValue {
  message: string;
  name: string;
  code: number;
}

interface GuestEventValue {
  target: unknown;
  error?: unknown;
}

interface GuestEventTargetValue {
  addEventListener: (type: string, listener: unknown) => void;
  dispatchEvent: (event: unknown) => boolean;
}

type GuestEventConstructor = new (type: string) => GuestEventValue;

type DomExceptionConstructor = new (message: string, name: string) => Error;

interface GuestEventTargetConstructor {
  prototype: GuestEventTargetValue;
}

interface AbortState {
  aborted: boolean;
  reason: unknown;
  handler: ((this: AbortSignalValue, event: GuestEventValue) => unknown) | null;
}

interface AbortSignalValue {
  aborted: boolean;
  reason: unknown;
  onabort: unknown;
}

interface AbortControllerValue {
  signal: AbortSignalValue;
}

interface BlobState {
  bytes: Uint8Array;
  type: string;
}

interface FileState {
  name: string;
  lastModified: number;
}

interface BlobValue {
  size: number;
  type: string;
}

interface FileValue extends BlobValue {
  name: string;
  lastModified: number;
}

type FormDataEntry = [string, unknown];

interface FormDataValue {
  get: (name: unknown) => unknown;
}

interface FileReaderState {
  result: unknown;
  error: unknown;
  readyState: number;
}

interface FileReaderValue {
  result: unknown;
  error: unknown;
  readyState: number;
}

interface BlobReadable {
  readonly text?: () => string | Promise<string>;
  readonly arrayBuffer?: () => ArrayBuffer | Promise<ArrayBuffer>;
  readonly type?: unknown;
}

interface WasmErrorValue {
  message: string;
  name: string;
}

interface WasmInstanceValue {
  exports: Record<string, unknown>;
}

interface WasmMemoryValue {
  buffer: ArrayBuffer;
}

interface WasmTableValue {
  length: number;
  _values: unknown[];
}

interface WasmGlobalValue {
  value: unknown;
}

interface WasmDescriptor {
  readonly initial?: unknown;
  readonly value?: unknown;
}

export const platformInstaller: GuestInstallerSpec = Object.freeze({
  main: installPlatform,
  helpers: [
    platformDefineDomException,
    platformDefineStructuredClone,
    platformDefineAbort,
    platformDefineBlob,
    platformDefineFormData,
    platformDefineFileReader,
    platformDefineWebAssembly,
    platformDefineReportError,
    cloneError,
  ],
});

/**
 * 现代浏览器平台 API 补环境（注入 guest 执行）。
 *
 * 覆盖最常被环境检测读取、且 QuickJS 缺失的构造器：DOMException、
 * structuredClone、AbortController、Blob/File/FormData/FileReader 与
 * WebAssembly。行为以“结构正确、无副作用、确定性”为约束。
 */
function installPlatform(g: GuestGlobal, config: JsonObject, h: HelperBag) {
  void config;
  platformDefineDomException(g, h);
  // Blob must exist before structuredClone captures its constructor.
  platformDefineBlob(g, h);
  platformDefineStructuredClone(g, h);
  platformDefineAbort(g, h);
  platformDefineFormData(g, h);
  platformDefineFileReader(g, h);
  platformDefineWebAssembly(g, h);
  platformDefineReportError(g, h);
}

function platformDefineDomException(g: GuestGlobal, h: HelperBag) {
  if (typeof g.DOMException === "function") {
    return;
  }

  const CODES = {
    IndexSizeError: 1,
    HierarchyRequestError: 3,
    WrongDocumentError: 4,
    InvalidCharacterError: 5,
    NoModificationAllowedError: 7,
    NotFoundError: 8,
    NotSupportedError: 9,
    InUseAttributeError: 10,
    InvalidStateError: 11,
    SyntaxError: 12,
    InvalidModificationError: 13,
    NamespaceError: 14,
    InvalidAccessError: 15,
    SecurityError: 18,
    NetworkError: 19,
    AbortError: 20,
    QuotaExceededError: 22,
    TimeoutError: 23,
    DataCloneError: 25,
    EncodingError: 0,
    NotReadableError: 0,
    UnknownError: 0,
    ConstraintError: 0,
    DataError: 0,
    TransactionInactiveError: 0,
    ReadOnlyError: 0,
    VersionError: 0,
    OperationError: 0,
    NotAllowedError: 0,
  } satisfies Record<string, number>;

  const domExceptionState = new WeakMap<object, DomExceptionValue>();

  function domExceptionOf(value: DomExceptionValue) {
    const state = domExceptionState.get(value);

    if (!state) {
      throw new TypeError("Illegal invocation");
    }

    return state;
  }

  function DOMException(
    this: DomExceptionValue,
    message: unknown,
    name: unknown
  ) {
    if (!new.target) {
      throw new TypeError("Illegal constructor");
    }
    const resolvedName = name === undefined ? "Error" : String(name);
    const code = Object.entries(CODES).find(
      ([key]) => key === resolvedName
    )?.[1];
    domExceptionState.set(this, {
      message: message === undefined ? "" : String(message),
      name: resolvedName,
      code: code || 0,
    });
  }

  DOMException.prototype = Object.create(Error.prototype);
  h.define(DOMException.prototype, "constructor", DOMException, {
    writable: true,
    enumerable: false,
    configurable: true,
  });
  const domExceptionAccessors: Record<string, unknown> &
    ThisType<DomExceptionValue> = {
    get message() {
      return domExceptionOf(this).message;
    },
    get name() {
      return domExceptionOf(this).name;
    },
    get code() {
      return domExceptionOf(this).code;
    },
  };
  h.accessors(DOMException.prototype, domExceptionAccessors);
  h.tag(DOMException.prototype, "DOMException");

  for (const [name, code] of Object.entries(CODES)) {
    h.define(DOMException, name.toUpperCase().replace(/ERROR$/, "_ERR"), code, {
      writable: false,
      enumerable: true,
      configurable: false,
    });
  }

  h.mark(DOMException, "DOMException");
  h.define(g, "DOMException", DOMException, { enumerable: true });
}

function platformDefineStructuredClone(g: GuestGlobal, h: HelperBag) {
  // SAFETY: these constructors are provided by the core/browser shims before structuredClone runs.
  const GuestDate = g.Date as DateConstructor;
  // SAFETY: QuickJS provides Map, Set, Date, Blob, and typed-array constructors as guest globals.
  const GuestMap = g.Map as MapConstructor;
  // SAFETY: QuickJS provides Map, Set, Date, Blob, and typed-array constructors as guest globals.
  const GuestSet = g.Set as SetConstructor;
  // SAFETY: Blob is installed immediately before structuredClone is observed.
  const GuestBlob = g.Blob as typeof Blob | undefined;

  function clone(value: unknown, seen: Map<object, unknown>): unknown {
    if (value === null || typeof value !== "object") {
      if (typeof value === "function" || typeof value === "symbol") {
        throw cloneError(
          g,
          "DataCloneError",
          "function or symbol cannot be cloned"
        );
      }
      return value;
    }

    if (seen.has(value)) {
      return seen.get(value);
    }

    if (value instanceof GuestDate) {
      return new GuestDate(value.getTime());
    }
    if (value instanceof RegExp) {
      return new RegExp(value.source, value.flags);
    }
    if (value instanceof ArrayBuffer) {
      return value.slice(0);
    }
    if (ArrayBuffer.isView(value)) {
      if (value instanceof DataView) {
        return new DataView(
          value.buffer.slice(0),
          value.byteOffset,
          value.byteLength
        );
      }
      // SAFETY: ArrayBuffer.isView narrows to a typed-array or DataView instance with a constructor.
      const View = value.constructor as GuestClass;
      return new View(value);
    }
    if (value instanceof GuestMap) {
      const map = new GuestMap();
      seen.set(value, map);
      value.forEach((entryValue: unknown, entryKey: unknown) => {
        map.set(clone(entryKey, seen), clone(entryValue, seen));
      });
      return map;
    }
    if (value instanceof GuestSet) {
      const set = new GuestSet();
      seen.set(value, set);
      value.forEach((entry: unknown) => set.add(clone(entry, seen)));
      return set;
    }
    if (typeof GuestBlob === "function" && value instanceof GuestBlob) {
      const blob = new GuestBlob([value], { type: value.type });
      seen.set(value, blob);
      return blob;
    }

    // SAFETY: structured cloning creates an ordinary object or array container and recursively copies keys.
    const result = (Array.isArray(value) ? [] : {}) as Record<string, unknown>;
    seen.set(value, result);
    // SAFETY: structured cloning inspects enumerable own string properties of arbitrary objects.
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(value)) {
      result[key] = clone(record[key], seen);
    }
    return result;
  }

  const structuredClone = function structuredClone(value: unknown) {
    return clone(value, new Map());
  };

  h.define(g, "structuredClone", h.mark(structuredClone, "structuredClone"), {
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function cloneError(g: GuestGlobal, name: string, message: string) {
  if (typeof g.DOMException === "function") {
    // SAFETY: the DOMException installer exposes the Web IDL constructor surface.
    const DomException = g.DOMException as DomExceptionConstructor;
    return new DomException(message, name);
  }
  const error = new Error(message);
  error.name = name;
  return error;
}

function platformDefineAbort(g: GuestGlobal, h: HelperBag) {
  if (typeof g.AbortController === "function") {
    return;
  }

  // SAFETY: Event and EventTarget are installed by the events shim before AbortController is exposed.
  const Event = g.Event as GuestEventConstructor;
  // SAFETY: Event and EventTarget are installed by the events shim before AbortController is exposed.
  const EventTarget = g.EventTarget as GuestEventTargetConstructor;
  const signalState = new WeakMap<object, AbortState>();
  const controllerSignal = new WeakMap<object, AbortSignalValue>();

  function signalStateFor(signal: AbortSignalValue) {
    // SAFETY: every AbortSignal instance is initialized with a signalState entry.
    return signalState.get(signal) as AbortState;
  }

  function controllerSignalFor(controller: AbortControllerValue) {
    // SAFETY: every AbortController instance is initialized with a controllerSignal entry.
    return controllerSignal.get(controller) as AbortSignalValue;
  }

  function createSignal() {
    // SAFETY: AbortSignal.prototype provides the AbortSignal accessor surface.
    const signal = Object.create(AbortSignal.prototype) as AbortSignalValue;
    signalState.set(signal, {
      aborted: false,
      reason: undefined,
      handler: null,
    });
    return signal;
  }

  function abortSignal(signal: AbortSignalValue, reason: unknown) {
    const state = signalState.get(signal);
    if (!state || state.aborted) {
      return;
    }
    state.aborted = true;
    state.reason =
      reason === undefined
        ? cloneError(g, "AbortError", "signal is aborted without reason")
        : reason;
    const event = new Event("abort");
    event.target = signal;
    if (typeof state.handler === "function") {
      try {
        state.handler.call(signal, event);
      } catch (error) {
        h.log("error", ["abort handler threw", error]);
      }
    }
    EventTarget.prototype.dispatchEvent.call(signal, event);
  }

  function AbortSignal() {
    throw new TypeError("Illegal constructor");
  }

  AbortSignal.prototype = Object.create(EventTarget.prototype);
  h.define(AbortSignal.prototype, "constructor", AbortSignal, {
    writable: true,
    enumerable: false,
    configurable: true,
  });
  h.tag(AbortSignal.prototype, "AbortSignal");
  const signalAccessors: Record<string, unknown> & ThisType<AbortSignalValue> =
    {
      get aborted() {
        return signalStateFor(this).aborted;
      },
      get reason() {
        return signalStateFor(this).reason;
      },
      get onabort() {
        return signalStateFor(this).handler;
      },
      set onabort(value: unknown) {
        if (typeof value === "function") {
          // SAFETY: the onabort setter accepts a callable Web IDL event handler.
          signalStateFor(this).handler = value as (
            this: AbortSignalValue,
            event: GuestEventValue
          ) => unknown;
        } else {
          signalStateFor(this).handler = null;
        }
      },
    };
  h.accessors(AbortSignal.prototype, signalAccessors);
  const signalMethods: Record<string, unknown> & ThisType<AbortSignalValue> = {
    throwIfAborted() {
      const state = signalStateFor(this);
      if (state.aborted) {
        throw state.reason;
      }
    },
  };
  h.methods(AbortSignal.prototype, signalMethods);

  h.define(
    AbortSignal,
    "abort",
    h.mark((reason: unknown) => {
      const signal = createSignal();
      abortSignal(signal, reason);
      return signal;
    }, "abort"),
    { writable: true, enumerable: true, configurable: true }
  );

  h.define(
    AbortSignal,
    "timeout",
    h.mark((ms: unknown) => {
      const signal = createSignal();
      h.schedule(
        () => {
          abortSignal(
            signal,
            cloneError(g, "TimeoutError", "signal timed out")
          );
        },
        Number(ms) || 0,
        [],
        false
      );
      return signal;
    }, "timeout"),
    { writable: true, enumerable: true, configurable: true }
  );

  h.define(
    AbortSignal,
    "any",
    h.mark((signals: unknown) => {
      const combined = createSignal();
      const list = Array.isArray(signals) ? signals : [];
      for (const signal of list) {
        // SAFETY: AbortSignal.any accepts only AbortSignal objects and uses them as WeakMap keys.
        const signalObject = signal as object;
        const state = signalState.get(signalObject);
        if (state?.aborted) {
          abortSignal(combined, state.reason);
          return combined;
        }
        EventTarget.prototype.addEventListener.call(signal, "abort", () => {
          abortSignal(combined, signalState.get(signalObject)?.reason);
        });
      }
      return combined;
    }, "any"),
    { writable: true, enumerable: true, configurable: true }
  );

  h.mark(AbortSignal, "AbortSignal");
  h.define(g, "AbortSignal", AbortSignal, { enumerable: true });

  function AbortController(this: AbortControllerValue) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'AbortController': Please use the 'new' operator."
      );
    }
    controllerSignal.set(this, createSignal());
  }

  h.accessor(
    AbortController.prototype,
    "signal",
    {
      get(this: AbortControllerValue) {
        return controllerSignalFor(this);
      },
    },
    { enumerable: true }
  );

  const controllerMethods: Record<string, unknown> &
    ThisType<AbortControllerValue> = {
    abort(reason: unknown) {
      abortSignal(controllerSignalFor(this), reason);
    },
  };
  h.methods(AbortController.prototype, controllerMethods);
  h.tag(AbortController.prototype, "AbortController");
  h.mark(AbortController, "AbortController");
  h.define(g, "AbortController", AbortController, { enumerable: true });
}

function platformDefineBlob(g: GuestGlobal, h: HelperBag) {
  if (typeof g.Blob === "function") {
    return;
  }

  const blobState = new WeakMap<object, BlobState>();
  const fileState = new WeakMap<object, FileState>();
  // SAFETY: TextEncoder and TextDecoder are installed by the text codec shim on supported runtimes.
  const TextEncoderClass = g.TextEncoder as typeof TextEncoder | undefined;
  // SAFETY: TextEncoder and TextDecoder are installed by the text codec shim on supported runtimes.
  const TextDecoderClass = g.TextDecoder as typeof TextDecoder | undefined;
  const encoder =
    typeof TextEncoderClass === "function" ? new TextEncoderClass() : null;
  const decoder =
    typeof TextDecoderClass === "function" ? new TextDecoderClass() : null;

  function blobStateFor(value: BlobValue) {
    // SAFETY: every Blob value is initialized with a blobState entry.
    return blobState.get(value) as BlobState;
  }

  function fileStateFor(value: FileValue) {
    // SAFETY: every File value is initialized with a fileState entry.
    return fileState.get(value) as FileState;
  }

  function optionValue(options: unknown, key: string) {
    return options && typeof options === "object"
      ? Reflect.get(options, key)
      : undefined;
  }

  function encode(text: string) {
    return encoder
      ? encoder.encode(text)
      : new Uint8Array([...text].map((char) => char.charCodeAt(0)));
  }

  function decode(bytes: Uint8Array) {
    return decoder ? decoder.decode(bytes) : String.fromCharCode(...bytes);
  }

  function bytesOfPart(part: unknown) {
    if (part instanceof ArrayBuffer) {
      return new Uint8Array(part.slice(0));
    }
    if (ArrayBuffer.isView(part)) {
      return new Uint8Array(
        part.buffer.slice(part.byteOffset, part.byteOffset + part.byteLength)
      );
    }
    // SAFETY: Blob is installed immediately before its helper methods become observable.
    const GuestBlob = g.Blob as typeof Blob | undefined;
    if (typeof GuestBlob === "function" && part instanceof GuestBlob) {
      // SAFETY: every Blob constructed above has a BlobState entry.
      return blobStateFor(part as BlobValue).bytes.slice();
    }
    return encode(String(part));
  }

  function createBlob(parts: unknown, options: unknown) {
    const list: Uint8Array[] = [];
    const input = parts === undefined || parts === null ? [] : parts;
    if (typeof input === "string") {
      list.push(encode(input));
    } else {
      const iterator =
        typeof input === "object" && input !== null
          ? Reflect.get(input, Symbol.iterator)
          : undefined;
      if (typeof Array.from === "function" && typeof iterator === "function") {
        // SAFETY: the iterator guard above establishes the iterable protocol surface.
        const iterable = input as Iterable<unknown>;
        for (const part of Array.from(iterable)) {
          list.push(bytesOfPart(part));
        }
      } else {
        list.push(bytesOfPart(input));
      }
    }
    let size = 0;
    for (const bytes of list) size += bytes.length;
    const merged = new Uint8Array(size);
    let offset = 0;
    for (const bytes of list) {
      merged.set(bytes, offset);
      offset += bytes.length;
    }
    const typeValue = optionValue(options, "type");
    const type = typeValue ? String(typeValue).toLowerCase() : "";
    return { bytes: merged, type };
  }

  function Blob(this: BlobValue, parts: unknown, options: unknown) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'Blob': Please use the 'new' operator."
      );
    }
    blobState.set(this, createBlob(parts, options));
  }

  const blobAccessors: Record<string, unknown> & ThisType<BlobValue> = {
    get size() {
      return blobStateFor(this).bytes.length;
    },
    get type() {
      return blobStateFor(this).type;
    },
  };
  h.accessors(Blob.prototype, blobAccessors);
  const blobMethods: Record<string, unknown> & ThisType<BlobValue> = {
    text() {
      return Promise.resolve(decode(blobStateFor(this).bytes));
    },
    arrayBuffer() {
      return Promise.resolve(blobStateFor(this).bytes.slice().buffer);
    },
    slice(start: unknown, end: unknown, contentType: unknown) {
      const state = blobStateFor(this);
      const startIndex = start ? Number(start) : 0;
      const endIndex = end === undefined ? state.bytes.length : Number(end);
      // SAFETY: the local Blob declaration is the Web IDL constructor exposed on the guest global.
      const BlobConstructor = Blob as GuestClass;
      return new BlobConstructor([state.bytes.slice(startIndex, endIndex)], {
        type: contentType === undefined ? "" : contentType,
      });
    },
  };
  h.methods(Blob.prototype, blobMethods);
  h.tag(Blob.prototype, "Blob");
  h.mark(Blob, "Blob");

  function File(
    this: FileValue,
    parts: unknown,
    name: unknown,
    options: unknown
  ) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'File': Please use the 'new' operator."
      );
    }
    blobState.set(this, createBlob(parts, options));
    const lastModified = optionValue(options, "lastModified");
    fileState.set(this, {
      name: String(name),
      lastModified:
        lastModified === undefined ? Date.now() : Number(lastModified),
    });
  }

  File.prototype = Object.create(Blob.prototype);
  h.define(File.prototype, "constructor", File, {
    writable: true,
    enumerable: false,
    configurable: true,
  });
  const fileAccessors: Record<string, unknown> & ThisType<FileValue> = {
    get name() {
      return fileStateFor(this).name;
    },
    get lastModified() {
      return fileStateFor(this).lastModified;
    },
  };
  h.accessors(File.prototype, fileAccessors);
  h.tag(File.prototype, "File");
  h.mark(File, "File");

  h.define(g, "Blob", Blob, { enumerable: true });
  h.define(g, "File", File, { enumerable: true });
}

function platformDefineFormData(g: GuestGlobal, h: HelperBag) {
  if (typeof g.FormData === "function") {
    return;
  }

  const formState = new WeakMap<object, FormDataEntry[]>();
  // SAFETY: Blob is installed by the platform shim before FormData is exposed.
  const GuestBlob = g.Blob as GuestClass | undefined;

  function formValue(value: unknown) {
    if (
      GuestBlob &&
      typeof GuestBlob === "function" &&
      value instanceof GuestBlob
    ) {
      return value;
    }

    return String(value);
  }

  function FormData(this: FormDataValue) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'FormData': Please use the 'new' operator."
      );
    }
    formState.set(this, []);
  }

  function entriesOf(form: FormDataValue) {
    return formState.get(form) || [];
  }

  const methodSource: Record<string, unknown> & ThisType<FormDataValue> = {
    append(name: unknown, value: unknown) {
      entriesOf(this).push([String(name), formValue(value)]);
    },
    delete(name: unknown) {
      const target = String(name);
      const next = entriesOf(this).filter((entry) => entry[0] !== target);
      formState.set(this, next);
    },
    get(name: unknown) {
      const target = String(name);
      const entry = entriesOf(this).find((item) => item[0] === target);
      return entry ? entry[1] : null;
    },
    getAll(name: unknown) {
      const target = String(name);
      return entriesOf(this)
        .filter((entry) => entry[0] === target)
        .map((entry) => entry[1]);
    },
    has(name: unknown) {
      const target = String(name);
      return entriesOf(this).some((item) => item[0] === target);
    },
    set(name: unknown, value: unknown) {
      const target = String(name);
      const entries = entriesOf(this);
      const index = entries.findIndex((entry) => entry[0] === target);
      if (index >= 0) {
        entries[index] = [target, formValue(value)];
        formState.set(
          this,
          entries.filter(
            (entry, position) => position === index || entry[0] !== target
          )
        );
      } else {
        entries.push([target, formValue(value)]);
      }
    },
    forEach(callback: unknown, thisArg: unknown) {
      for (const entry of entriesOf(this).slice()) {
        // SAFETY: FormData.forEach follows the Web IDL callback contract.
        const invoke = callback as (
          this: unknown,
          value: unknown,
          key: string,
          owner: FormDataValue
        ) => unknown;
        invoke.call(thisArg, entry[1], entry[0], this);
      }
    },
  };
  h.methods(FormData.prototype, methodSource);
  h.define(
    FormData.prototype,
    Symbol.iterator,
    h.mark(function entries(this: FormDataValue) {
      return entriesOf(this).slice()[Symbol.iterator]();
    }, "entries"),
    { writable: true, enumerable: false, configurable: true }
  );
  h.tag(FormData.prototype, "FormData");
  h.mark(FormData, "FormData");
  h.define(g, "FormData", FormData, { enumerable: true });
}

function platformDefineFileReader(g: GuestGlobal, h: HelperBag) {
  if (typeof g.FileReader === "function") {
    return;
  }

  // SAFETY: Event and EventTarget are installed by the events shim before FileReader is exposed.
  const Event = g.Event as GuestEventConstructor;
  // SAFETY: Event and EventTarget are installed by the events shim before FileReader is exposed.
  const EventTarget = g.EventTarget as GuestEventTargetConstructor;
  const readerState = new WeakMap<object, FileReaderState>();

  function readerStateFor(reader: FileReaderValue) {
    // SAFETY: every FileReader instance is initialized with a readerState entry.
    return readerState.get(reader) as FileReaderState;
  }
  const HANDLERS = [
    "loadstart",
    "progress",
    "load",
    "error",
    "abort",
    "loadend",
  ];

  function fire(reader: FileReaderValue, type: string) {
    const event = new Event(type);
    event.target = reader;
    const handler = Reflect.get(reader, "on" + type);
    if (typeof handler === "function") {
      try {
        handler.call(reader, event);
      } catch (error) {
        h.log("error", ["file reader handler threw", error]);
      }
    }
    EventTarget.prototype.dispatchEvent.call(reader, event);
  }

  function FileReader(this: FileReaderValue) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'FileReader': Please use the 'new' operator."
      );
    }
    readerState.set(this, { result: null, error: null, readyState: 0 });
  }

  FileReader.prototype = Object.create(EventTarget.prototype);
  h.define(FileReader.prototype, "constructor", FileReader, {
    writable: true,
    enumerable: false,
    configurable: true,
  });
  const readerAccessors: Record<string, unknown> & ThisType<FileReaderValue> = {
    get result() {
      return readerStateFor(this).result;
    },
    get error() {
      return readerStateFor(this).error;
    },
    get readyState() {
      return readerStateFor(this).readyState;
    },
  };
  h.accessors(FileReader.prototype, readerAccessors);

  for (const name of HANDLERS) {
    h.define(FileReader.prototype, "on" + name, null, {
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }

  function base64(bytes: Uint8Array) {
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let output = "";
    for (let index = 0; index < bytes.length; index += 3) {
      const first = bytes[index] ?? 0;
      const second = index + 1 < bytes.length ? bytes[index + 1] : undefined;
      const third = index + 2 < bytes.length ? bytes[index + 2] : undefined;
      output += alphabet.charAt(first >> 2);
      output += alphabet.charAt(
        ((first & 3) << 4) | (second === undefined ? 0 : second >> 4)
      );
      output +=
        second === undefined
          ? "="
          : alphabet.charAt(
              ((second & 15) << 2) | (third === undefined ? 0 : third >> 6)
            );
      output += third === undefined ? "=" : alphabet.charAt(third & 63);
    }
    return output;
  }

  function read(reader: FileReaderValue, produce: () => unknown) {
    const state = readerStateFor(reader);
    state.readyState = 1;
    fire(reader, "loadstart");
    Promise.resolve()
      .then(() => produce())
      .then((result) => {
        state.result = result;
        state.readyState = 2;
        fire(reader, "load");
        fire(reader, "loadend");
      })
      .catch((error) => {
        state.error = error;
        state.readyState = 2;
        fire(reader, "error");
        fire(reader, "loadend");
      });
  }

  const methodSource: Record<string, unknown> & ThisType<FileReaderValue> = {
    readAsText(blob: unknown) {
      read(this, () => {
        if (typeof blob === "string") return blob;
        if (blob && typeof blob === "object") {
          // SAFETY: FileReader accepts Blob-compatible inputs and probes the standard read methods.
          const source = blob as BlobReadable;
          if (typeof source.text === "function") return source.text();
        }
        return String(blob);
      });
    },
    readAsArrayBuffer(blob: unknown) {
      read(this, () => {
        if (blob && typeof blob === "object") {
          // SAFETY: FileReader accepts Blob-compatible inputs and probes the standard read methods.
          const source = blob as BlobReadable;
          if (typeof source.arrayBuffer === "function") {
            return source.arrayBuffer();
          }
        }
        if (blob instanceof ArrayBuffer) return blob.slice(0);
        return new ArrayBuffer(0);
      });
    },
    readAsDataURL(blob: unknown) {
      read(this, () => {
        // SAFETY: FileReader accepts Blob-compatible inputs and probes the standard read methods.
        const source =
          blob && typeof blob === "object" ? (blob as BlobReadable) : null;
        const type = source?.type
          ? String(source.type)
          : "application/octet-stream";
        if (typeof source?.arrayBuffer === "function") {
          return Promise.resolve(source.arrayBuffer()).then(
            (buffer) =>
              "data:" + type + ";base64," + base64(new Uint8Array(buffer))
          );
        }
        return "data:" + type + ";base64,";
      });
    },
    abort() {
      const state = readerStateFor(this);
      state.result = null;
      state.readyState = 2;
      fire(this, "abort");
      fire(this, "loadend");
    },
  };
  h.methods(FileReader.prototype, methodSource);

  h.tag(FileReader.prototype, "FileReader");
  h.mark(FileReader, "FileReader");
  h.define(g, "FileReader", FileReader, { enumerable: true });
}

function platformDefineWebAssembly(g: GuestGlobal, h: HelperBag) {
  if (g.WebAssembly !== undefined) {
    return;
  }

  function wasmBytes(input: unknown) {
    if (input instanceof ArrayBuffer) {
      return new Uint8Array(input);
    }
    if (ArrayBuffer.isView(input)) {
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    return null;
  }

  function validModule(bytes: Uint8Array | null) {
    return Boolean(
      bytes &&
      bytes.length >= 8 &&
      bytes[0] === 0 &&
      bytes[1] === 0x61 &&
      bytes[2] === 0x73 &&
      bytes[3] === 0x6d &&
      bytes[4] === 1 &&
      bytes[5] === 0 &&
      bytes[6] === 0 &&
      bytes[7] === 0
    );
  }

  function defineError(name: string) {
    function WasmError(this: WasmErrorValue, message: unknown) {
      if (!new.target) {
        throw new TypeError(
          "Failed to construct '" + name + "': Please use the 'new' operator."
        );
      }
      this.message = message === undefined ? "" : String(message);
      this.name = name;
    }
    WasmError.prototype = Object.create(Error.prototype);
    h.define(WasmError.prototype, "constructor", WasmError, {
      writable: true,
      enumerable: false,
      configurable: true,
    });
    h.tag(WasmError.prototype, name);
    h.mark(WasmError, name);
    return WasmError;
  }

  const CompileError = defineError("CompileError");
  const LinkError = defineError("LinkError");
  const RuntimeError = defineError("RuntimeError");
  // SAFETY: each error declaration is the constructable WebAssembly error exposed to guest code.
  const CompileErrorConstructor = CompileError as GuestClass;

  function Module(input: unknown) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'WebAssembly.Module': Please use the 'new' operator."
      );
    }
    const bytes = wasmBytes(input);
    if (!validModule(bytes)) {
      throw new CompileErrorConstructor("WebAssembly.Module(): invalid module");
    }
  }

  h.define(
    Module,
    "exports",
    h.mark((module: unknown) => {
      void module;
      return [];
    }, "exports"),
    { writable: true, enumerable: true, configurable: true }
  );
  h.define(
    Module,
    "imports",
    h.mark((module: unknown) => {
      void module;
      return [];
    }, "imports"),
    { writable: true, enumerable: true, configurable: true }
  );

  function Instance(
    this: WasmInstanceValue,
    module: unknown,
    imports: unknown
  ) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'WebAssembly.Instance': Please use the 'new' operator."
      );
    }
    void module;
    void imports;
    this.exports = {};
  }

  // SAFETY: Module and Instance are the constructable WebAssembly declarations exposed below.
  const ModuleConstructor = Module as GuestClass;
  // SAFETY: Module and Instance are the constructable WebAssembly declarations exposed below.
  const InstanceConstructor = Instance as GuestClass;

  function Memory(this: WasmMemoryValue, descriptor: unknown) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'WebAssembly.Memory': Please use the 'new' operator."
      );
    }
    // SAFETY: WebAssembly descriptors are Web IDL dictionaries with known field names.
    const descriptorValue =
      descriptor && typeof descriptor === "object"
        ? (descriptor as WasmDescriptor)
        : null;
    const initial =
      descriptorValue && Number(descriptorValue.initial)
        ? Number(descriptorValue.initial)
        : 0;
    this.buffer = new ArrayBuffer(Math.max(0, initial) * 65_536);
  }

  const memoryMethods: Record<string, unknown> & ThisType<WasmMemoryValue> = {
    grow(delta: unknown) {
      const previous = this.buffer.byteLength / 65_536;
      const next = this.buffer.byteLength + Number(delta) * 65_536;
      this.buffer = new ArrayBuffer(next);
      return previous;
    },
  };
  h.methods(Memory.prototype, memoryMethods);

  function Table(this: WasmTableValue, descriptor: unknown) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'WebAssembly.Table': Please use the 'new' operator."
      );
    }
    // SAFETY: WebAssembly descriptors are Web IDL dictionaries with known field names.
    const descriptorValue =
      descriptor && typeof descriptor === "object"
        ? (descriptor as WasmDescriptor)
        : null;
    this.length = descriptorValue?.initial
      ? Number(descriptorValue.initial)
      : 0;
    this._values = [];
  }

  const tableMethods: Record<string, unknown> & ThisType<WasmTableValue> = {
    get(index: unknown) {
      return this._values[Number(index)] || null;
    },
    set(index: unknown, value: unknown) {
      this._values[Number(index)] = value;
    },
    grow(delta: unknown) {
      const previous = this.length;
      this.length += Number(delta);
      return previous;
    },
  };
  h.methods(Table.prototype, tableMethods);

  function Global(this: WasmGlobalValue, descriptor: unknown) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'WebAssembly.Global': Please use the 'new' operator."
      );
    }
    // SAFETY: WebAssembly descriptors are Web IDL dictionaries with known field names.
    const descriptorValue =
      descriptor && typeof descriptor === "object"
        ? (descriptor as WasmDescriptor)
        : null;
    this.value =
      descriptorValue && "value" in descriptorValue ? descriptorValue.value : 0;
  }

  const globalMethods: Record<string, unknown> & ThisType<WasmGlobalValue> = {
    valueOf() {
      return this.value;
    },
  };
  h.methods(Global.prototype, globalMethods);

  function compile(input: unknown) {
    try {
      return Promise.resolve(new ModuleConstructor(input));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  function instantiate(input: unknown, imports: unknown) {
    try {
      const module =
        input instanceof Module ? input : new ModuleConstructor(input);
      return Promise.resolve({
        module,
        instance: new InstanceConstructor(module, imports),
      });
    } catch (error) {
      return Promise.reject(error);
    }
  }

  const WebAssemblyObject = {
    Module,
    Instance,
    Memory,
    Table,
    Global,
    CompileError,
    LinkError,
    RuntimeError,
    validate: h.mark((input: unknown) => {
      return validModule(wasmBytes(input));
    }, "validate"),
    compile: h.mark(compile, "compile"),
    instantiate: h.mark(instantiate, "instantiate"),
    compileStreaming: h.mark(() => {
      return Promise.reject(
        new CompileErrorConstructor(
          "WebAssembly.compileStreaming(): streaming is unavailable"
        )
      );
    }, "compileStreaming"),
    instantiateStreaming: h.mark(() => {
      return Promise.reject(
        new CompileErrorConstructor(
          "WebAssembly.instantiateStreaming(): streaming is unavailable"
        )
      );
    }, "instantiateStreaming"),
  };

  for (const [name, Constructor] of [
    ["Module", Module],
    ["Instance", Instance],
    ["Memory", Memory],
    ["Table", Table],
    ["Global", Global],
    ["CompileError", CompileError],
    ["LinkError", LinkError],
    ["RuntimeError", RuntimeError],
  ] as const) {
    // SAFETY: each entry is a constructor function declared in this installer.
    const guestConstructor = Constructor as GuestClass;
    h.mark(guestConstructor, name);
    h.tag(guestConstructor.prototype, "WebAssembly." + name);
  }
  h.tag(WebAssemblyObject, "WebAssembly");

  h.define(g, "WebAssembly", WebAssemblyObject, { enumerable: true });
}

function platformDefineReportError(g: GuestGlobal, h: HelperBag) {
  if (typeof g.reportError === "function") {
    return;
  }

  h.define(
    g,
    "reportError",
    h.mark((error: unknown) => {
      h.log("error", ["Uncaught", error]);
      // SAFETY: Event and EventTarget are installed by the events shim before reportError is exposed.
      const Event = g.Event as GuestEventConstructor;
      // SAFETY: Event and EventTarget are installed by the events shim before reportError is exposed.
      const EventTarget = g.EventTarget as GuestEventTargetConstructor;
      const event = new Event("error");
      event.error = error;
      EventTarget.prototype.dispatchEvent.call(g, event);
    }, "reportError"),
    { writable: true, enumerable: true, configurable: true }
  );
}
