/**
 * guest 安全序列化器源码片段。
 *
 * 从 prelude 中拆分出来只为控制单文件行数；它按字节拼接回
 * `HELPERS_SOURCE` 的原位置，因此生成的 guest 源码、environmentHash
 * 与观测语义完全不变。片段依赖 prelude IIFE 中已捕获的内建与局部变量
 * （日志、safeName/safeLength、state 等），不能单独执行。
 */
export const SERIALIZER_SOURCE = String.raw`
  /* ── 日志与安全序列化 ────────────────────────────────────────── */

  var logs = [];
  var droppedLogs = 0;

  // 品牌检查与迭代器在引导期捕获：序列化发生在用户代码之后，不能信任
  // 被 guest 改写的原型方法，也不能信任可伪造的 Symbol.toStringTag。
  var getPrototypeOf = Object.getPrototypeOf;
  var objectIsPrototypeOf = Object.prototype.isPrototypeOf;
  var stringFunction = String;
  var dateGetTime = Date.prototype.getTime;
  var regexpSourceDescriptor = getOwnPropertyDescriptor(RegExp.prototype, "source");
  var regexpFlagsDescriptor = getOwnPropertyDescriptor(RegExp.prototype, "flags");
  var regexpSourceGetter = regexpSourceDescriptor && regexpSourceDescriptor.get;
  var regexpFlagsGetter = regexpFlagsDescriptor && regexpFlagsDescriptor.get;
  var mapHas = typeof Map === "function" ? Map.prototype.has : null;
  var mapForEach = typeof Map === "function" ? Map.prototype.forEach : null;
  var setHas = typeof Set === "function" ? Set.prototype.has : null;
  var setForEach = typeof Set === "function" ? Set.prototype.forEach : null;
  var arrayBufferConstructor = typeof ArrayBuffer === "function" ? ArrayBuffer : null;
  var arrayBufferIsView =
    arrayBufferConstructor && typeof arrayBufferConstructor.isView === "function"
      ? arrayBufferConstructor.isView
      : null;
  var dataViewPrototype = typeof DataView === "function" ? DataView.prototype : null;
  var errorPrototype = Error.prototype;
  var brandProbe = {};
  var mathFloor = Math.floor;
  var mathMin = Math.min;
  var objectIs = Object.is;
  var numberIsNaN = Number.isNaN;
  var reflectApply = Reflect.apply;
  var reflectOwnKeys = Reflect.ownKeys;
  var dateToISOString =
    typeof dateGetTime === "function" && typeof Date.prototype.toISOString === "function"
      ? Date.prototype.toISOString
      : null;
  var mapSizeGetter = null;
  var setSizeGetter = null;
  try {
    var mapSizeDescriptor =
      typeof Map === "function" ? getOwnPropertyDescriptor(Map.prototype, "size") : undefined;
    if (mapSizeDescriptor && typeof mapSizeDescriptor.get === "function") {
      mapSizeGetter = mapSizeDescriptor.get;
    }
  } catch (error) {
    void error;
  }
  try {
    var setSizeDescriptor =
      typeof Set === "function" ? getOwnPropertyDescriptor(Set.prototype, "size") : undefined;
    if (setSizeDescriptor && typeof setSizeDescriptor.get === "function") {
      setSizeGetter = setSizeDescriptor.get;
    }
  } catch (error) {
    void error;
  }
  var toStringTagSymbol = typeof Symbol === "function" ? Symbol.toStringTag : null;
  var typedArrayLengthGetter = null;
  try {
    if (typeof Uint8Array === "function") {
      var typedArrayPrototype = getPrototypeOf(Uint8Array.prototype);
      var typedArrayLengthDescriptor = typedArrayPrototype
        ? getOwnPropertyDescriptor(typedArrayPrototype, "length")
        : undefined;
      if (
        typedArrayLengthDescriptor &&
        typeof typedArrayLengthDescriptor.get === "function"
      ) {
        typedArrayLengthGetter = typedArrayLengthDescriptor.get;
      }
    }
  } catch (error) {
    void error;
  }


  function isDateValue(value) {
    if (typeof dateGetTime !== "function") return false;
    try {
      reflectApply(dateGetTime, value, []);
      return true;
    } catch (error) {
      return false;
    }
  }

  function isRegExpValue(value) {
    if (typeof regexpSourceGetter !== "function") return false;
    try {
      reflectApply(regexpSourceGetter, value, []);
      return true;
    } catch (error) {
      return false;
    }
  }

  function isErrorValue(value) {
    if (!errorPrototype || typeof objectIsPrototypeOf !== "function") return false;
    try {
      return reflectApply(objectIsPrototypeOf, errorPrototype, [value]);
    } catch (error) {
      return false;
    }
  }

  function isMapValue(value) {
    if (typeof mapHas !== "function") return false;
    try {
      reflectApply(mapHas, value, [brandProbe]);
      return true;
    } catch (error) {
      return false;
    }
  }

  function isSetValue(value) {
    if (typeof setHas !== "function") return false;
    try {
      reflectApply(setHas, value, [brandProbe]);
      return true;
    } catch (error) {
      return false;
    }
  }

  function readDataProperty(value, key) {
    var current = value;
    for (var depth = 0; depth < 32 && current !== null && current !== undefined; depth++) {
      var descriptor;
      try {
        descriptor = getOwnPropertyDescriptor(current, key);
      } catch (error) {
        return undefined;
      }
      if (descriptor) {
        return "value" in descriptor ? descriptor.value : undefined;
      }
      try {
        current = getPrototypeOf(current);
      } catch (error) {
        return undefined;
      }
    }
    return undefined;
  }

  function safeText(value, fallback) {
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
      return stringFunction(value);
    }
    return fallback;
  }

  function safeName(fn) {
    try {
      var name = readDataProperty(fn, "name");
      return typeof name === "string" ? name : "";
    } catch (error) {
      return "";
    }
  }

  function safeLength(value) {
    try {
      var length = readDataProperty(value, "length");
      if (typeof length === "number" && numberIsFinite(length)) {
        return mathFloor(length);
      }
      if (typedArrayLengthGetter && value !== null && typeof value === "object") {
        var typedLength = reflectApply(typedArrayLengthGetter, value, []);
        if (typeof typedLength === "number" && numberIsFinite(typedLength)) {
          return mathFloor(typedLength);
        }
      }
      return 0;
    } catch (error) {
      return 0;
    }
  }

  function safeTag(value) {
    try {
      if (toStringTagSymbol) {
        var current = value;
        for (var depth = 0; depth < 32 && current !== null && current !== undefined; depth++) {
          var descriptor;
          try {
            descriptor = getOwnPropertyDescriptor(current, toStringTagSymbol);
          } catch (error) {
            return "[object Unknown]";
          }
          if (descriptor) {
            if ("value" in descriptor && typeof descriptor.value === "string") {
              return "[object " + descriptor.value + "]";
            }
            return "[object Object]";
          }
          try {
            current = getPrototypeOf(current);
          } catch (error) {
            return "[object Unknown]";
          }
        }
      }
      return reflectApply(objectToString, value, []);
    } catch (error) {
      return "[object Unknown]";
    }
  }

  // 协议字符串字段（错误信息、正则源、bigint、键等）必须与 guest 字符串
  // 分支使用同一上限：超长值截断到 limits.maxStringLength 并标记
  // state.truncated，否则 QuickJS safeDump 会丢弃整个结果，而 vm 会正常
  // 截断，导致跨运行时观测不一致。
  function boundProtocolString(value, state) {
    var text = typeof value === "string" ? value : "";
    if (text.length > limits.maxStringLength) {
      state.truncated = true;
      return reflectApply(stringSlice, text, [0, limits.maxStringLength]);
    }
    return text;
  }

  function opaqueNode(tag, state) {
    return { type: "opaque", tag: boundProtocolString(tag, state) };
  }

  function truncatedNode(reason, state) {
    state.truncated = true;
    return { type: "truncated", reason: boundProtocolString(reason, state) };
  }

  function numberNode(value) {
    if (value !== value) return { type: "number", value: "NaN" };
    if (value === Infinity) return { type: "number", value: "Infinity" };
    if (value === -Infinity) return { type: "number", value: "-Infinity" };
    if (value === 0 && 1 / value === -Infinity) return { type: "number", value: "-0" };
    return { type: "number", value: value };
  }

  function scrubStack(stack) {
    if (!cfg.policy.scrubStack) return stack;
    var forbidden = /(?:__cj_|cj-engine|node:|quickjs|\/Users\/|\/home\/|internal\/)/;
    var lines = reflectApply(stringSplit, stringFunction(stack), ["\n"]);
    var kept = [];
    for (var index = 0; index < lines.length; index++) {
      if (!reflectApply(regexpTest, forbidden, [lines[index]])) {
        arrayAppend(kept, lines[index]);
      }
    }
    return reflectApply(arrayJoin, kept, ["\n"]);
  }

  // Read the stack descriptor-safely: own data values are recorded, a known
  // engine stack getter may run, and any guest-defined accessor is skipped.
  function readTrustedStack(error) {
    var current = error;
    for (var depth = 0; depth < 32 && current !== null && current !== undefined; depth++) {
      var descriptor;
      try {
        descriptor = getOwnPropertyDescriptor(current, "stack");
      } catch (descriptorError) {
        return null;
      }
      if (descriptor) {
        if ("value" in descriptor) {
          return typeof descriptor.value === "string" ? descriptor.value : null;
        }
        if (
          typeof trustedStackGetter === "function" &&
          descriptor.get === trustedStackGetter
        ) {
          try {
            var nativeStack = reflectApply(trustedStackGetter, error, []);
            return typeof nativeStack === "string" ? nativeStack : null;
          } catch (stackReadError) {
            return null;
          }
        }
        return null;
      }
      try {
        current = getPrototypeOf(current);
      } catch (prototypeError) {
        return null;
      }
    }
    return null;
  }

  function errorNode(error, state) {
    var rawName = readDataProperty(error, "name");
    var rawMessage = readDataProperty(error, "message");
    var node = {
      type: "error",
      name: boundProtocolString(safeText(rawName, "Error") || "Error", state),
      message: boundProtocolString(safeText(rawMessage, ""), state)
    };
    if (cfg.policy.captureStack) {
      try {
        var rawStack = readTrustedStack(error);
        if (typeof rawStack === "string") {
          node.stack = boundProtocolString(scrubStack(rawStack), state);
        }
      } catch (ignored) {
        void ignored;
      }
    }
    return node;
  }

  function serialize(value) {
    var state = { truncated: false, seen: [], symbols: [], symbolLabels: [] };
    var node = walk(value, 0, state);
    return { node: node, truncated: state.truncated };
  }

  function walk(value, depth, state) {
    var type = typeof value;
    try {
      if (value === null) return { type: "null" };
      if (type === "undefined") return { type: "undefined" };
      if (type === "boolean") return { type: "boolean", value: value };
      if (type === "number") return numberNode(value);
      if (type === "bigint") {
        var bigintText = stringFunction(value);
        if (bigintText.length > limits.maxStringLength) {
          state.truncated = true;
          return {
            type: "bigint",
            value: boundProtocolString("<bigint>", state)
          };
        }
        return { type: "bigint", value: bigintText };
      }
      if (type === "symbol") {
        return {
          type: "symbol",
          description: boundProtocolString(symbolDescription(value), state)
        };
      }
      if (type === "string") {
        if (value.length > limits.maxStringLength) {
          state.truncated = true;
          return {
            type: "string",
            value: reflectApply(stringSlice, value, [0, limits.maxStringLength]),
            truncated: true
          };
        }
        return { type: "string", value: value };
      }
      if (type === "function") {
        return {
          type: "function",
          name: boundProtocolString(safeName(value), state),
          length: safeLength(value)
        };
      }
    } catch (error) {
      return opaqueNode("Throwing", state);
    }

    if (depth >= limits.maxResultDepth) {
      return truncatedNode("depth", state);
    }
    for (var s = 0; s < state.seen.length; s++) {
      if (state.seen[s] === value) {
        return truncatedNode("cycle", state);
      }
    }
    arrayAppend(state.seen, value);

    try {
      if (isDateValue(value)) {
        return { type: "date", value: numberFunction(reflectApply(dateGetTime, value, [])) };
      }
      if (isRegExpValue(value)) {
        return {
          type: "regexp",
          source: boundProtocolString(reflectApply(regexpSourceGetter, value, []), state),
          flags: boundProtocolString(
            regexpFlagsGetter ? reflectApply(regexpFlagsGetter, value, []) : "",
            state
          )
        };
      }
      if (isErrorValue(value)) return errorNode(value, state);
      if (arrayIsArray(value)) return arrayNode(value, depth, state);
      if (isMapValue(value)) return mapNode(value, depth, state);
      if (isSetValue(value)) return setNode(value, depth, state);
      if (isTypedArray(value)) return typedNode(value, depth, state);
      return objectNode(value, depth, state);
    } finally {
      state.seen.length = state.seen.length - 1;
    }
  }

  function isTypedArray(value) {
    if (typeof arrayBufferIsView !== "function") return false;
    try {
      if (!reflectApply(arrayBufferIsView, arrayBufferConstructor, [value])) return false;
    } catch (error) {
      return false;
    }
    if (dataViewPrototype && typeof objectIsPrototypeOf === "function") {
      try {
        if (reflectApply(objectIsPrototypeOf, dataViewPrototype, [value])) return false;
      } catch (error) {
        return false;
      }
    }
    return true;
  }

  function arrayNode(value, depth, state) {
    var length = safeLength(value);
    var limit = mathMin(length, limits.maxResultEntries);
    if (length === limit) {
      var keys;
      try {
        keys = reflectOwnKeys(value);
      } catch (error) {
        return truncatedNode("keys", state);
      }
      // 普通数组保留空洞和原指纹。额外键需要同时记录索引、length 和自有描述符。
      if (keys.length > limits.maxResultEntries + 1) return truncatedNode("entries", state);
      for (var k = 0; k < keys.length; k++) {
        var key = keys[k];
        if (key === "length") continue;
        if (typeof key === "symbol" || (key >>> 0) >= length || stringFunction(key >>> 0) !== key) {
          return objectNode(value, depth, state, keys);
        }
      }
    }
    var items = [];
    for (var i = 0; i < limit; i++) {
      // 只读取自有描述符：空洞（含仅原型链上存在索引的情况）不读取
      // value[i]，避免触发原型 getter 或数组索引 accessor。
      var descriptor;
      try {
        descriptor = getOwnPropertyDescriptor(value, i);
      } catch (error) {
        arrayAppend(items, opaqueNode("Throwing", state));
        continue;
      }
      if (!descriptor) {
        arrayAppend(items, { type: "hole" });
        continue;
      }
      var item;
      if ("value" in descriptor) {
        try {
          item = walk(descriptor.value, depth + 1, state);
        } catch (error) {
          item = opaqueNode("Throwing", state);
        }
      } else {
        item = propertyNode(value, i, depth, state);
      }
      arrayAppend(items, item);
    }
    var truncated = length > limit;
    if (truncated) state.truncated = true;
    return { type: "array", items: items, truncated: truncated };
  }

  // 自有属性：默认数据属性（enumerable/writable/configurable 全为 true）
  // 保持原有序列化形状；只有非默认描述符才额外记录属性标志，避免改变
  // 普通对象（全默认属性）的既有指纹。非枚举属性也进入序列化，否则
  // defineProperty 产生的状态在指纹中完全不可见。
  function propertyNode(value, key, depth, state, requireOwn) {
    var descriptor;
    try {
      descriptor = getOwnPropertyDescriptor(value, key);
    } catch (error) {
      if (requireOwn) return truncatedNode("descriptor", state);
      return opaqueNode("Throwing", state);
    }
    if (!descriptor && requireOwn) return truncatedNode("descriptor", state);
    if (!descriptor) return { type: "undefined" };

    if ("value" in descriptor) {
      var node;
      try {
        node = walk(descriptor.value, depth + 1, state);
      } catch (error) {
        node = opaqueNode("Throwing", state);
      }
      if (
        descriptor.enumerable === true &&
        descriptor.writable === true &&
        descriptor.configurable === true
      ) {
        return node;
      }
      return {
        type: "property",
        value: node,
        enumerable: descriptor.enumerable === true,
        writable: descriptor.writable === true,
        configurable: descriptor.configurable === true
      };
    }

    // 对象字面量 accessor 默认 enumerable/configurable 为 true，保持
    // 既有形状（只记录 get/set）；只有 defineProperty 式非默认描述符
    // 才记录标志与 accessor 函数的 name/length。
    if (descriptor.enumerable === true && descriptor.configurable === true) {
      return {
        type: "accessor",
        get: typeof descriptor.get === "function",
        set: typeof descriptor.set === "function"
      };
    }
    var accessor = {
      type: "accessor",
      get: typeof descriptor.get === "function",
      set: typeof descriptor.set === "function",
      enumerable: descriptor.enumerable === true,
      configurable: descriptor.configurable === true
    };
    if (typeof descriptor.get === "function") {
      accessor.getterName = boundProtocolString(safeName(descriptor.get), state);
      accessor.getterLength = safeLength(descriptor.get);
    }
    if (typeof descriptor.set === "function") {
      accessor.setterName = boundProtocolString(safeName(descriptor.set), state);
      accessor.setterLength = safeLength(descriptor.set);
    }
    return accessor;
  }

  function objectNode(value, depth, state, arrayKeys) {
    var keys;
    try {
      // getOwnPropertyNames（而非 Object.keys）保留非枚举自有属性：class
      // 方法、defineProperty 缺省 enumerable:false、bundler 的 __esModule
      // 都依赖可枚举性，不能继续静默丢弃。
      keys = arrayKeys || getOwnPropertyNames(value);
    } catch (error) {
      return opaqueNode("Unreadable", state);
    }
    var limit = mathMin(keys.length, limits.maxResultEntries);
    var entries = [];
    for (var i = 0; i < limit; i++) {
      var key = keys[i];
      var symbol = typeof key === "symbol";
      var entry = [
        boundProtocolString(symbol ? symbolLabel(key, state) : key, state),
        propertyNode(value, key, depth, state, !!arrayKeys)
      ];
      if (symbol) arrayAppend(entry, "symbol");
      arrayAppend(entries, entry);
    }
    var truncated = keys.length > limit;

    // symbol 键在可枚举字符串键之后枚举（与 Reflect.ownKeys 的普通对象
    // 顺序一致）。用第三位标记 "symbol"，宿主侧据此与同名字符串键区分。
    // 身份仅在同次序列化内可区分；跨进程 symbol 身份仍不可证。
    if (!arrayKeys && getOwnPropertySymbols) {
      var symbols;
      try {
        symbols = getOwnPropertySymbols(value);
      } catch (error) {
        symbols = null;
      }
      if (symbols) {
        for (var s = 0; s < symbols.length; s++) {
          if (entries.length >= limits.maxResultEntries) {
            truncated = true;
            break;
          }
          arrayAppend(entries, [
            boundProtocolString(symbolLabel(symbols[s], state), state),
            propertyNode(value, symbols[s], depth, state),
            "symbol"
          ]);
        }
      }
    }

    if (truncated) state.truncated = true;
    return {
      type: arrayKeys ? "arrayRecord" : "object",
      entries: entries,
      truncated: truncated,
      tag: boundProtocolString(safeTag(value), state)
    };
  }

  function mapNode(value, depth, state) {
    var entries = [];
    var truncated = false;
    try {
      if (typeof mapForEach !== "function") return opaqueNode("Unreadable", state);
      reflectApply(mapForEach, value, [function (entryValue, entryKey) {
        if (entries.length >= limits.maxResultEntries) {
          truncated = true;
          return;
        }
        arrayAppend(entries, [walk(entryKey, depth + 1, state), walk(entryValue, depth + 1, state)]);
      }]);
    } catch (error) {
      return opaqueNode("Unreadable", state);
    }
    if (truncated) state.truncated = true;
    return { type: "map", entries: entries, truncated: truncated };
  }

  function setNode(value, depth, state) {
    var items = [];
    var truncated = false;
    try {
      if (typeof setForEach !== "function") return opaqueNode("Unreadable", state);
      reflectApply(setForEach, value, [function (entryValue) {
        if (items.length >= limits.maxResultEntries) {
          truncated = true;
          return;
        }
        arrayAppend(items, walk(entryValue, depth + 1, state));
      }]);
    } catch (error) {
      return opaqueNode("Unreadable", state);
    }
    if (truncated) state.truncated = true;
    return { type: "set", items: items, truncated: truncated };
  }

  function typedNode(value, depth, state) {
    var length = safeLength(value);
    var limit = mathMin(length, limits.maxResultEntries);
    var constructorName = "Uint8Array";
    try {
      var ctor = readDataProperty(value, "constructor");
      var ctorName = ctor ? safeName(ctor) : "";
      if (ctorName) constructorName = ctorName;
    } catch (ignored) {
      void ignored;
    }
    var bigintElements =
      constructorName === "BigInt64Array" || constructorName === "BigUint64Array";
    var items = [];
    for (var i = 0; i < limit; i++) {
      var item = value[i];
      if (!bigintElements && typeof item === "bigint") {
        if (items.length > 0) return typedRefusal(state);
        bigintElements = true;
      }
      if (bigintElements) {
        if (typeof item !== "bigint") return typedRefusal(state);
        var text = stringFunction(item);
        if (text.length > limits.maxStringLength) return typedRefusal(state);
        arrayAppend(items, text);
      } else {
        arrayAppend(items, numberFunction(item));
      }
    }
    if (length > limit) state.truncated = true;
    var node = {
      type: "typed",
      ctor: boundProtocolString(constructorName, state),
      items: items,
      truncated: length > limit
    };
    if (bigintElements) node.itemType = "bigint";
    return node;
  }

  function typedRefusal(state) {
    state.truncated = true;
    return {
      type: "truncated",
      reason: boundProtocolString("string", state)
    };
  }

  function preview(value, depth, seen) {
    var type = typeof value;
    if (value === null) return "null";
    if (type === "undefined") return "undefined";
    if (type === "string") {
      return value.length > 200
        ? reflectApply(stringSlice, value, [0, 200]) + "…"
        : value;
    }
    if (type === "number") return objectIs(value, -0) ? "-0" : stringFunction(value);
    if (type === "bigint") return stringFunction(value) + "n";
    if (type === "boolean") return value ? "true" : "false";
    if (type === "symbol") return "Symbol(" + symbolDescription(value) + ")";
    if (type === "function") {
      // 只对非零 arity 追加 length：零参函数的既有日志指纹保持不变，
      // 同时让 console.log(function (a) {}) 与 function (a, b) {} 可区分。
      var previewLength = safeLength(value);
      return "[Function " + safeName(value) + (previewLength ? "/" + previewLength : "") + "]";
    }
    if (depth > 2) {
      return "[" + reflectApply(stringSlice, safeTag(value), [8, -1]) + "]";
    }
    for (var s = 0; s < seen.length; s++) if (seen[s] === value) return "[Circular]";
    arrayAppend(seen, value);
    var output;
    try {
      if (isDateValue(value)) {
        var time = reflectApply(dateGetTime, value, []);
        output = numberIsNaN(time)
          ? "Date(Invalid)"
          : "Date(" + (dateToISOString ? reflectApply(dateToISOString, value, []) : stringFunction(time)) + ")";
      } else if (isRegExpValue(value)) {
        output = "RegExp(" + reflectApply(regexpSourceGetter, value, []) + "/" + (regexpFlagsGetter ? reflectApply(regexpFlagsGetter, value, []) : "") + ")";
      } else if (isErrorValue(value)) {
        output = "Error(" + safeText(readDataProperty(value, "name"), "Error") + ": " + safeText(readDataProperty(value, "message"), "") + ")";
      } else if (isMapValue(value)) {
        var mapItems = [];
        var mapCount = 0;
        if (mapForEach) {
          reflectApply(mapForEach, value, [function (item, key) {
            if (mapCount >= 10) return;
            arrayAppend(mapItems, preview(key, depth + 1, seen) + ": " + preview(item, depth + 1, seen));
            mapCount++;
          }]);
        }
        var mapSize = mapCount;
        if (mapSizeGetter) {
          try {
            mapSize = reflectApply(mapSizeGetter, value, []);
          } catch (error) {
            void error;
          }
        }
        output = "Map{" + reflectApply(arrayJoin, mapItems, [", "]) + (mapSize > 10 ? ", …" : "") + "}";
      } else if (isSetValue(value)) {
        var setItems = [];
        var setCount = 0;
        if (setForEach) {
          reflectApply(setForEach, value, [function (item) {
            if (setCount >= 10) return;
            arrayAppend(setItems, preview(item, depth + 1, seen));
            setCount++;
          }]);
        }
        var setSize = setCount;
        if (setSizeGetter) {
          try {
            setSize = reflectApply(setSizeGetter, value, []);
          } catch (error) {
            void error;
          }
        }
        output = "Set{" + reflectApply(arrayJoin, setItems, [", "]) + (setSize > 10 ? ", …" : "") + "}";
      } else if (arrayIsArray(value)) {
        var items = [];
        var arrayLength = safeLength(value);
        for (var index = 0; index < mathMin(arrayLength, 10); index++) {
          var descriptor = getOwnPropertyDescriptor(value, stringFunction(index));
          if (!descriptor) {
            arrayAppend(items, "undefined");
          } else if ("value" in descriptor) {
            arrayAppend(items, preview(descriptor.value, depth + 1, seen));
          } else {
            arrayAppend(items, "[accessor]");
          }
        }
        output = "[" + reflectApply(arrayJoin, items, [", "]) + (arrayLength > 10 ? ", …" : "") + "]";
      } else {
        var keys = objectKeys(value);
        var entries = [];
        for (var k = 0; k < mathMin(keys.length, 10); k++) {
          var entryDescriptor = getOwnPropertyDescriptor(value, keys[k]);
          if (entryDescriptor && "value" in entryDescriptor) {
            arrayAppend(entries, keys[k] + ": " + preview(entryDescriptor.value, depth + 1, seen));
          }
        }
        output = "{" + reflectApply(arrayJoin, entries, [", "]) + (keys.length > 10 ? ", …" : "") + "}";
      }
    } catch (error) {
      output = "[" + reflectApply(stringSlice, safeTag(value), [8, -1]) + "]";
    }
    seen.length = seen.length - 1;
    return output;
  }

  function formatArgs(args) {
    var parts = [];
    for (var i = 0; i < args.length; i++) {
      arrayAppend(parts, preview(args[i], 0, []));
    }
    return reflectApply(arrayJoin, parts, [" "]);
  }

  function log(level, args) {
    if (logs.length >= limits.maxLogEntries) {
      droppedLogs++;
      return;
    }
    var text = formatArgs(args);
    var maxStringLength = limits.maxStringLength;
    if (typeof maxStringLength === "number" && text.length > maxStringLength) {
      text = maxStringLength > 0
        ? reflectApply(stringSlice, text, [0, maxStringLength - 1]) + "…"
        : "";
    }
    arrayAppend(logs, { level: level, text: text });
  }

  function drainLogs() {
    // 用引导期捕获的原始 slice：guest 改写 Array.prototype.slice 不能
    // 让日志在结算时被静默清空。
    var entries = reflectApply(arraySlice, logs, []);
    logs.length = 0;
    var dropped = droppedLogs;
    droppedLogs = 0;
    return { entries: entries, dropped: dropped };
  }
`;
