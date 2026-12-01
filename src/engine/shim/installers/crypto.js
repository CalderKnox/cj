/**
 * crypto：确定性随机源 + 最小 SubtleCrypto 表面。
 *
 * `getRandomValues` 与 `randomUUID` 使用独立于 Math.random 的熵流，
 * 同一 seed 下可完全复现。
 */
export function installCrypto(g, config, h) {
  void config;

  var Crypto = h.defineClass("Crypto");

  function fillRandom(array, random) {
    if (!array || typeof array !== "object") {
      throw new TypeError(
        "Failed to execute 'getRandomValues': parameter 1 is not of type 'ArrayBufferView'.",
      );
    }
    if (typeof array.byteLength === "number" && typeof array.buffer === "object") {
      if (array.byteLength > 65536) {
        throw new Error("QuotaExceededError: The quota has been exceeded.");
      }
      var bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
      for (var i = 0; i < bytes.length; i++) bytes[i] = Math.floor(random() * 256);
      return array;
    }
    if (typeof array.length === "number") {
      for (var j = 0; j < array.length; j++) array[j] = Math.floor(random() * 256);
      return array;
    }
    throw new TypeError(
      "Failed to execute 'getRandomValues': parameter 1 is not of type 'ArrayBufferView'.",
    );
  }

  h.methods(Crypto.prototype, {
    getRandomValues(array) {
      return fillRandom(array, h.entropyRandom);
    },
    randomUUID() {
      var bytes = [];
      for (var i = 0; i < 16; i++) bytes.push(Math.floor(h.entropyRandom() * 256));
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      var hex = "";
      for (var j = 0; j < bytes.length; j++) {
        hex += (bytes[j] + 0x100).toString(16).slice(1);
      }
      return (
        hex.slice(0, 8) +
        "-" +
        hex.slice(8, 12) +
        "-" +
        hex.slice(12, 16) +
        "-" +
        hex.slice(16, 20) +
        "-" +
        hex.slice(20)
      );
    },
  });

  var subtle = {
    digest: function () {
      return Promise.reject(
        new Error("NotSupportedError: digest is not available in this sandbox."),
      );
    },
    generateKey: function () {
      return Promise.reject(
        new Error("NotSupportedError: generateKey is not available in this sandbox."),
      );
    },
    importKey: function () {
      return Promise.reject(
        new Error("NotSupportedError: importKey is not available in this sandbox."),
      );
    },
    exportKey: function () {
      return Promise.reject(
        new Error("NotSupportedError: exportKey is not available in this sandbox."),
      );
    },
    encrypt: function () {
      return Promise.reject(
        new Error("NotSupportedError: encrypt is not available in this sandbox."),
      );
    },
    decrypt: function () {
      return Promise.reject(
        new Error("NotSupportedError: decrypt is not available in this sandbox."),
      );
    },
    sign: function () {
      return Promise.reject(new Error("NotSupportedError: sign is not available in this sandbox."));
    },
    verify: function () {
      return Promise.reject(
        new Error("NotSupportedError: verify is not available in this sandbox."),
      );
    },
  };
  for (var key in subtle) {
    if (typeof subtle[key] === "function") h.mark(subtle[key], key);
  }

  var crypto = Object.create(Crypto.prototype);
  h.define(crypto, "subtle", subtle, { writable: false, enumerable: false, configurable: true });

  h.windowAccessors({
    get crypto() {
      return crypto;
    },
  });

  h.define(g, "Crypto", Crypto, { enumerable: true });
}
