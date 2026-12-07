export const platformInstaller = Object.freeze({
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
function installPlatform(g, config, h) {
  void config;
  platformDefineDomException(g, h);
  platformDefineStructuredClone(g, h);
  platformDefineAbort(g, h);
  platformDefineBlob(g, h);
  platformDefineFormData(g, h);
  platformDefineFileReader(g, h);
  platformDefineWebAssembly(g, h);
  platformDefineReportError(g, h);
}

function platformDefineDomException(g, h) {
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
  };

  function DOMException(message, name) {
    if (!new.target) {
      throw new TypeError("Illegal constructor");
    }
    this.message = message === undefined ? "" : String(message);
    this.name = name === undefined ? "Error" : String(name);
    this.code = CODES[this.name] || 0;
  }

  DOMException.prototype = Object.create(Error.prototype);
  h.define(DOMException.prototype, "constructor", DOMException, {
    writable: true,
    enumerable: false,
    configurable: true,
  });
  h.tag(DOMException.prototype, "DOMException");

  for (const name of Object.keys(CODES)) {
    h.define(
      DOMException,
      name.toUpperCase().replace(/ERROR$/, "_ERR"),
      CODES[name],
      {
        writable: false,
        enumerable: true,
        configurable: false,
      }
    );
  }

  h.mark(DOMException, "DOMException");
  h.define(g, "DOMException", DOMException, { enumerable: true });
}

function platformDefineStructuredClone(g, h) {
  function clone(value, seen) {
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

    if (value instanceof g.Date) {
      return new g.Date(value.getTime());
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
      return new value.constructor(value);
    }
    if (value instanceof g.Map) {
      const map = new g.Map();
      seen.set(value, map);
      value.forEach((entryValue, entryKey) => {
        map.set(clone(entryKey, seen), clone(entryValue, seen));
      });
      return map;
    }
    if (value instanceof g.Set) {
      const set = new g.Set();
      seen.set(value, set);
      value.forEach((entry) => set.add(clone(entry, seen)));
      return set;
    }
    if (typeof g.Blob === "function" && value instanceof g.Blob) {
      const blob = new g.Blob([value], { type: value.type });
      seen.set(value, blob);
      return blob;
    }

    const result = Array.isArray(value) ? [] : {};
    seen.set(value, result);
    for (const key of Object.keys(value)) {
      result[key] = clone(value[key], seen);
    }
    return result;
  }

  const structuredClone = function structuredClone(value) {
    return clone(value, new Map());
  };

  h.define(g, "structuredClone", h.mark(structuredClone, "structuredClone"), {
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function cloneError(g, name, message) {
  if (typeof g.DOMException === "function") {
    return new g.DOMException(message, name);
  }
  const error = new Error(message);
  error.name = name;
  return error;
}

function platformDefineAbort(g, h) {
  if (typeof g.AbortController === "function") {
    return;
  }

  const signalState = new WeakMap();
  const controllerSignal = new WeakMap();

  function createSignal() {
    const signal = Object.create(AbortSignal.prototype);
    signalState.set(signal, {
      aborted: false,
      reason: undefined,
      handler: null,
    });
    return signal;
  }

  function abortSignal(signal, reason) {
    const state = signalState.get(signal);
    if (!state || state.aborted) {
      return;
    }
    state.aborted = true;
    state.reason =
      reason === undefined
        ? cloneError(g, "AbortError", "signal is aborted without reason")
        : reason;
    const event = new g.Event("abort");
    event.target = signal;
    if (typeof state.handler === "function") {
      try {
        state.handler.call(signal, event);
      } catch (error) {
        h.log("error", ["abort handler threw", error]);
      }
    }
    g.EventTarget.prototype.dispatchEvent.call(signal, event);
  }

  function AbortSignal() {
    throw new TypeError("Illegal constructor");
  }

  AbortSignal.prototype = Object.create(g.EventTarget.prototype);
  h.define(AbortSignal.prototype, "constructor", AbortSignal, {
    writable: true,
    enumerable: false,
    configurable: true,
  });
  h.tag(AbortSignal.prototype, "AbortSignal");
  h.accessors(AbortSignal.prototype, {
    get aborted() {
      return signalState.get(this).aborted;
    },
    get reason() {
      return signalState.get(this).reason;
    },
    get onabort() {
      return signalState.get(this).handler;
    },
    set onabort(value) {
      signalState.get(this).handler =
        typeof value === "function" ? value : null;
    },
  });
  h.methods(AbortSignal.prototype, {
    throwIfAborted() {
      const state = signalState.get(this);
      if (state.aborted) {
        throw state.reason;
      }
    },
  });

  h.define(
    AbortSignal,
    "abort",
    h.mark((reason) => {
      const signal = createSignal();
      abortSignal(signal, reason);
      return signal;
    }, "abort"),
    { writable: true, enumerable: true, configurable: true }
  );

  h.define(
    AbortSignal,
    "timeout",
    h.mark((ms) => {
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
    h.mark((signals) => {
      const combined = createSignal();
      const list = Array.isArray(signals) ? signals : [];
      for (const signal of list) {
        if (signalState.get(signal)?.aborted) {
          abortSignal(combined, signalState.get(signal).reason);
          return combined;
        }
        g.EventTarget.prototype.addEventListener.call(signal, "abort", () => {
          abortSignal(combined, signalState.get(signal).reason);
        });
      }
      return combined;
    }, "any"),
    { writable: true, enumerable: true, configurable: true }
  );

  h.mark(AbortSignal, "AbortSignal");
  h.define(g, "AbortSignal", AbortSignal, { enumerable: true });

  function AbortController() {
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
      get() {
        return controllerSignal.get(this);
      },
    },
    { enumerable: true }
  );

  h.methods(AbortController.prototype, {
    abort(reason) {
      abortSignal(controllerSignal.get(this), reason);
    },
  });
  h.tag(AbortController.prototype, "AbortController");
  h.mark(AbortController, "AbortController");
  h.define(g, "AbortController", AbortController, { enumerable: true });
}

function platformDefineBlob(g, h) {
  if (typeof g.Blob === "function") {
    return;
  }

  const blobState = new WeakMap();
  const fileState = new WeakMap();
  const encoder =
    typeof g.TextEncoder === "function" ? new g.TextEncoder() : null;
  const decoder =
    typeof g.TextDecoder === "function" ? new g.TextDecoder() : null;

  function encode(text) {
    return encoder
      ? encoder.encode(text)
      : new Uint8Array([...text].map((char) => char.charCodeAt(0)));
  }

  function decode(bytes) {
    return decoder ? decoder.decode(bytes) : String.fromCharCode(...bytes);
  }

  function bytesOfPart(part) {
    if (part instanceof ArrayBuffer) {
      return new Uint8Array(part.slice(0));
    }
    if (ArrayBuffer.isView(part)) {
      return new Uint8Array(
        part.buffer.slice(part.byteOffset, part.byteOffset + part.byteLength)
      );
    }
    if (typeof g.Blob === "function" && part instanceof g.Blob) {
      return blobState.get(part).bytes.slice();
    }
    return encode(String(part));
  }

  function createBlob(parts, options) {
    const list = [];
    const input = parts === undefined || parts === null ? [] : parts;
    if (typeof input === "string") {
      list.push(encode(input));
    } else if (
      typeof Array.from === "function" &&
      typeof input[Symbol.iterator] === "function"
    ) {
      for (const part of Array.from(input)) {
        list.push(bytesOfPart(part));
      }
    } else {
      list.push(bytesOfPart(input));
    }
    let size = 0;
    for (const bytes of list) size += bytes.length;
    const merged = new Uint8Array(size);
    let offset = 0;
    for (const bytes of list) {
      merged.set(bytes, offset);
      offset += bytes.length;
    }
    const type =
      options && options.type ? String(options.type).toLowerCase() : "";
    return { bytes: merged, type };
  }

  function Blob(parts, options) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'Blob': Please use the 'new' operator."
      );
    }
    blobState.set(this, createBlob(parts, options));
  }

  h.accessors(Blob.prototype, {
    get size() {
      return blobState.get(this).bytes.length;
    },
    get type() {
      return blobState.get(this).type;
    },
  });
  h.methods(Blob.prototype, {
    text() {
      return Promise.resolve(decode(blobState.get(this).bytes));
    },
    arrayBuffer() {
      return Promise.resolve(blobState.get(this).bytes.slice().buffer);
    },
    slice(start, end, contentType) {
      const state = blobState.get(this);
      return new Blob(
        [
          state.bytes.slice(
            start || 0,
            end === undefined ? state.bytes.length : end
          ),
        ],
        {
          type: contentType === undefined ? "" : contentType,
        }
      );
    },
  });
  h.tag(Blob.prototype, "Blob");
  h.mark(Blob, "Blob");

  function File(parts, name, options) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'File': Please use the 'new' operator."
      );
    }
    blobState.set(this, createBlob(parts, options));
    fileState.set(this, {
      name: String(name),
      lastModified:
        options && options.lastModified
          ? Number(options.lastModified)
          : Date.now(),
    });
  }

  File.prototype = Object.create(Blob.prototype);
  h.define(File.prototype, "constructor", File, {
    writable: true,
    enumerable: false,
    configurable: true,
  });
  h.accessors(File.prototype, {
    get name() {
      return fileState.get(this).name;
    },
    get lastModified() {
      return fileState.get(this).lastModified;
    },
  });
  h.tag(File.prototype, "File");
  h.mark(File, "File");

  h.define(g, "Blob", Blob, { enumerable: true });
  h.define(g, "File", File, { enumerable: true });
}

function platformDefineFormData(g, h) {
  if (typeof g.FormData === "function") {
    return;
  }

  const formState = new WeakMap();

  function FormData() {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'FormData': Please use the 'new' operator."
      );
    }
    formState.set(this, []);
  }

  function entriesOf(form) {
    return formState.get(form) || [];
  }

  h.methods(FormData.prototype, {
    append(name, value) {
      entriesOf(this).push([String(name), value]);
    },
    delete(name) {
      const target = String(name);
      const next = entriesOf(this).filter((entry) => entry[0] !== target);
      formState.set(this, next);
    },
    get(name) {
      const target = String(name);
      const entry = entriesOf(this).find((item) => item[0] === target);
      return entry ? entry[1] : null;
    },
    getAll(name) {
      const target = String(name);
      return entriesOf(this)
        .filter((entry) => entry[0] === target)
        .map((entry) => entry[1]);
    },
    has(name) {
      return this.get(name) !== null;
    },
    set(name, value) {
      const target = String(name);
      const entries = entriesOf(this);
      const index = entries.findIndex((entry) => entry[0] === target);
      if (index >= 0) {
        entries[index] = [target, value];
        formState.set(
          this,
          entries.filter(
            (entry, position) => position === index || entry[0] !== target
          )
        );
      } else {
        entries.push([target, value]);
      }
    },
    forEach(callback, thisArg) {
      for (const entry of entriesOf(this).slice()) {
        callback.call(thisArg, entry[1], entry[0], this);
      }
    },
  });
  h.define(
    FormData.prototype,
    Symbol.iterator,
    h.mark(function entries() {
      return entriesOf(this).slice()[Symbol.iterator]();
    }, "entries"),
    { writable: true, enumerable: false, configurable: true }
  );
  h.tag(FormData.prototype, "FormData");
  h.mark(FormData, "FormData");
  h.define(g, "FormData", FormData, { enumerable: true });
}

function platformDefineFileReader(g, h) {
  if (typeof g.FileReader === "function") {
    return;
  }

  const readerState = new WeakMap();
  const HANDLERS = [
    "loadstart",
    "progress",
    "load",
    "error",
    "abort",
    "loadend",
  ];

  function fire(reader, type) {
    const event = new g.Event(type);
    event.target = reader;
    const handler = reader["on" + type];
    if (typeof handler === "function") {
      try {
        handler.call(reader, event);
      } catch (error) {
        h.log("error", ["file reader handler threw", error]);
      }
    }
    g.EventTarget.prototype.dispatchEvent.call(reader, event);
  }

  function FileReader() {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'FileReader': Please use the 'new' operator."
      );
    }
    readerState.set(this, { result: null, error: null, readyState: 0 });
  }

  FileReader.prototype = Object.create(g.EventTarget.prototype);
  h.define(FileReader.prototype, "constructor", FileReader, {
    writable: true,
    enumerable: false,
    configurable: true,
  });
  h.accessors(FileReader.prototype, {
    get result() {
      return readerState.get(this).result;
    },
    get error() {
      return readerState.get(this).error;
    },
    get readyState() {
      return readerState.get(this).readyState;
    },
  });

  for (const name of HANDLERS) {
    h.define(FileReader.prototype, "on" + name, null, {
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }

  function base64(bytes) {
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let output = "";
    for (let index = 0; index < bytes.length; index += 3) {
      const first = bytes[index];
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

  function read(reader, produce) {
    const state = readerState.get(reader);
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

  h.methods(FileReader.prototype, {
    readAsText(blob) {
      read(this, () => {
        if (typeof blob === "string") return blob;
        if (blob && typeof blob.text === "function") return blob.text();
        return String(blob);
      });
    },
    readAsArrayBuffer(blob) {
      read(this, () => {
        if (blob && typeof blob.arrayBuffer === "function") {
          return blob.arrayBuffer();
        }
        if (blob instanceof ArrayBuffer) return blob.slice(0);
        return new ArrayBuffer(0);
      });
    },
    readAsDataURL(blob) {
      read(this, () => {
        const type =
          blob && blob.type ? String(blob.type) : "application/octet-stream";
        if (blob && typeof blob.arrayBuffer === "function") {
          return blob
            .arrayBuffer()
            .then(
              (buffer) =>
                "data:" + type + ";base64," + base64(new Uint8Array(buffer))
            );
        }
        return "data:" + type + ";base64,";
      });
    },
    abort() {
      const state = readerState.get(this);
      state.result = null;
      state.readyState = 2;
      fire(this, "abort");
      fire(this, "loadend");
    },
  });

  h.tag(FileReader.prototype, "FileReader");
  h.mark(FileReader, "FileReader");
  h.define(g, "FileReader", FileReader, { enumerable: true });
}

function platformDefineWebAssembly(g, h) {
  if (g.WebAssembly !== undefined) {
    return;
  }

  function wasmBytes(input) {
    if (input instanceof ArrayBuffer) {
      return new Uint8Array(input);
    }
    if (ArrayBuffer.isView(input)) {
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    return null;
  }

  function validModule(bytes) {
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

  function defineError(name) {
    function WasmError(message) {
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

  function Module(input) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'WebAssembly.Module': Please use the 'new' operator."
      );
    }
    const bytes = wasmBytes(input);
    if (!validModule(bytes)) {
      throw new CompileError("WebAssembly.Module(): invalid module");
    }
  }

  h.define(
    Module,
    "exports",
    h.mark((module) => {
      void module;
      return [];
    }, "exports"),
    { writable: true, enumerable: true, configurable: true }
  );
  h.define(
    Module,
    "imports",
    h.mark((module) => {
      void module;
      return [];
    }, "imports"),
    { writable: true, enumerable: true, configurable: true }
  );

  function Instance(module, imports) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'WebAssembly.Instance': Please use the 'new' operator."
      );
    }
    void module;
    void imports;
    this.exports = {};
  }

  function Memory(descriptor) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'WebAssembly.Memory': Please use the 'new' operator."
      );
    }
    const initial =
      descriptor && Number(descriptor.initial) ? Number(descriptor.initial) : 0;
    this.buffer = new ArrayBuffer(Math.max(0, initial) * 65_536);
  }

  h.methods(Memory.prototype, {
    grow(delta) {
      const next = this.buffer.byteLength + Number(delta) * 65_536;
      this.buffer = new ArrayBuffer(next);
      return next / 65_536;
    },
  });

  function Table(descriptor) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'WebAssembly.Table': Please use the 'new' operator."
      );
    }
    this.length =
      descriptor && descriptor.initial ? Number(descriptor.initial) : 0;
    this._values = [];
  }

  h.methods(Table.prototype, {
    get(index) {
      return this._values[Number(index)] || null;
    },
    set(index, value) {
      this._values[Number(index)] = value;
    },
    grow(delta) {
      const previous = this.length;
      this.length += Number(delta);
      return previous;
    },
  });

  function Global(descriptor) {
    if (!new.target) {
      throw new TypeError(
        "Failed to construct 'WebAssembly.Global': Please use the 'new' operator."
      );
    }
    this.value = descriptor && "value" in descriptor ? descriptor.value : 0;
  }

  h.methods(Global.prototype, {
    valueOf() {
      return this.value;
    },
  });

  function compile(input) {
    try {
      return Promise.resolve(new Module(input));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  function instantiate(input, imports) {
    try {
      const module = input instanceof Module ? input : new Module(input);
      return Promise.resolve({
        module,
        instance: new Instance(module, imports),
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
    validate: h.mark((input) => {
      return validModule(wasmBytes(input));
    }, "validate"),
    compile: h.mark(compile, "compile"),
    instantiate: h.mark(instantiate, "instantiate"),
    compileStreaming: h.mark(() => {
      return Promise.reject(
        new CompileError(
          "WebAssembly.compileStreaming(): streaming is unavailable"
        )
      );
    }, "compileStreaming"),
    instantiateStreaming: h.mark(() => {
      return Promise.reject(
        new CompileError(
          "WebAssembly.instantiateStreaming(): streaming is unavailable"
        )
      );
    }, "instantiateStreaming"),
  };

  for (const name of [
    "Module",
    "Instance",
    "Memory",
    "Table",
    "Global",
    "CompileError",
    "LinkError",
    "RuntimeError",
  ]) {
    h.mark(WebAssemblyObject[name], name);
    h.tag(WebAssemblyObject[name].prototype, "WebAssembly." + name);
  }
  h.tag(WebAssemblyObject, "WebAssembly");

  h.define(g, "WebAssembly", WebAssemblyObject, { enumerable: true });
}

function platformDefineReportError(g, h) {
  if (typeof g.reportError === "function") {
    return;
  }

  h.define(
    g,
    "reportError",
    h.mark((error) => {
      h.log("error", ["Uncaught", error]);
      const event = new g.Event("error");
      event.error = error;
      g.EventTarget.prototype.dispatchEvent.call(g, event);
    }, "reportError"),
    { writable: true, enumerable: true, configurable: true }
  );
}
