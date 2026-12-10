import type {
  GuestClass,
  GuestGlobal,
  GuestValue,
  HelperBag,
} from "./types.js";

export const cryptoInstaller = Object.freeze({
  main: installCrypto,
  helpers: [toBytes, sha256Bytes, isArrayBufferViewLike, at],
});

/**
 * crypto：确定性随机源 + 最小 SubtleCrypto 表面。
 *
 * `getRandomValues` 与 `randomUUID` 使用独立于 Math.random 的熵流，
 * 同一 seed 下可完全复现。`subtle.digest` 提供纯 JS SHA-256；其余
 * 密码学操作返回 NotSupportedError，不产生外部副作用。
 */
export function installCrypto(
  g: GuestGlobal,
  config: GuestValue,
  h: HelperBag
) {
  void config;

  const Crypto: GuestClass = h.defineClass("Crypto");

  function fillRandom(array: GuestValue, random: () => number) {
    if (!isArrayBufferViewLike(array)) {
      throw new TypeError(
        "Failed to execute 'getRandomValues': parameter 1 is not of type 'ArrayBufferView'."
      );
    }

    if (array.byteLength > 65_536) {
      throw new Error("QuotaExceededError: The quota has been exceeded.");
    }

    const bytes = new Uint8Array(
      array.buffer,
      array.byteOffset,
      array.byteLength
    );

    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(random() * 256);
    }

    return array;
  }

  h.methods(Crypto.prototype, {
    getRandomValues(array: GuestValue) {
      return fillRandom(array, h.entropyRandom);
    },
    randomUUID() {
      const bytes = [];

      for (let i = 0; i < 16; i++) {
        bytes.push(Math.floor(h.entropyRandom() * 256));
      }

      bytes[6] = (at(bytes, 6) & 0x0f) | 0x40;
      bytes[8] = (at(bytes, 8) & 0x3f) | 0x80;
      let hex = "";

      for (let j = 0; j < bytes.length; j++) {
        hex += (at(bytes, j) + 0x1_00).toString(16).slice(1);
      }

      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(
        12,
        16
      )}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    },
  });

  const SubtleCrypto: GuestClass = h.defineClass("SubtleCrypto");
  const subtle = Object.create(SubtleCrypto.prototype);
  const notSupported = function notSupported() {
    return Promise.reject(
      new Error(
        "NotSupportedError: operation is not available in this sandbox."
      )
    );
  };

  h.methods(SubtleCrypto.prototype, {
    digest(algorithm: GuestValue, data: GuestValue) {
      const algorithmName =
        algorithm && typeof algorithm === "object"
          ? Reflect.get(algorithm, "name")
          : "";
      const name =
        typeof algorithm === "string" ? algorithm : String(algorithmName || "");
      const normalized = name.toUpperCase().replaceAll(/[-_]/g, "");
      const bytes = toBytes(data);

      if (normalized !== "SHA256") {
        return Promise.reject(
          new Error("NotSupportedError: only SHA-256 digest is available.")
        );
      }

      return Promise.resolve(sha256Bytes(bytes).buffer);
    },
    generateKey: notSupported,
    importKey: notSupported,
    exportKey: notSupported,
    encrypt: notSupported,
    decrypt: notSupported,
    sign: notSupported,
    verify: notSupported,
    deriveKey: notSupported,
    deriveBits: notSupported,
    wrapKey: notSupported,
    unwrapKey: notSupported,
  });

  h.tag(SubtleCrypto.prototype, "SubtleCrypto");
  h.mark(SubtleCrypto, "SubtleCrypto");
  h.define(g, "SubtleCrypto", SubtleCrypto, { enumerable: true });

  const crypto = Object.create(Crypto.prototype);
  h.accessor(Crypto.prototype, "subtle", {
    get() {
      return subtle;
    },
  });

  h.windowAccessors({
    get crypto() {
      return crypto;
    },
  });

  h.define(g, "Crypto", Crypto, { enumerable: true });
}

function toBytes(data: GuestValue) {
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  throw new TypeError(
    "Failed to execute 'digest': parameter 2 is not of type 'BufferSource'."
  );
}

function sha256Bytes(bytes: Uint8Array) {
  const K = [
    0x42_8a_2f_98, 0x71_37_44_91, 0xb5_c0_fb_cf, 0xe9_b5_db_a5, 0x39_56_c2_5b,
    0x59_f1_11_f1, 0x92_3f_82_a4, 0xab_1c_5e_d5, 0xd8_07_aa_98, 0x12_83_5b_01,
    0x24_31_85_be, 0x55_0c_7d_c3, 0x72_be_5d_74, 0x80_de_b1_fe, 0x9b_dc_06_a7,
    0xc1_9b_f1_74, 0xe4_9b_69_c1, 0xef_be_47_86, 0x0f_c1_9d_c6, 0x24_0c_a1_cc,
    0x2d_e9_2c_6f, 0x4a_74_84_aa, 0x5c_b0_a9_dc, 0x76_f9_88_da, 0x98_3e_51_52,
    0xa8_31_c6_6d, 0xb0_03_27_c8, 0xbf_59_7f_c7, 0xc6_e0_0b_f3, 0xd5_a7_91_47,
    0x06_ca_63_51, 0x14_29_29_67, 0x27_b7_0a_85, 0x2e_1b_21_38, 0x4d_2c_6d_fc,
    0x53_38_0d_13, 0x65_0a_73_54, 0x76_6a_0a_bb, 0x81_c2_c9_2e, 0x92_72_2c_85,
    0xa2_bf_e8_a1, 0xa8_1a_66_4b, 0xc2_4b_8b_70, 0xc7_6c_51_a3, 0xd1_92_e8_19,
    0xd6_99_06_24, 0xf4_0e_35_85, 0x10_6a_a0_70, 0x19_a4_c1_16, 0x1e_37_6c_08,
    0x27_48_77_4c, 0x34_b0_bc_b5, 0x39_1c_0c_b3, 0x4e_d8_aa_4a, 0x5b_9c_ca_4f,
    0x68_2e_6f_f3, 0x74_8f_82_ee, 0x78_a5_63_6f, 0x84_c8_78_14, 0x8c_c7_02_08,
    0x90_be_ff_fa, 0xa4_50_6c_eb, 0xbe_f9_a3_f7, 0xc6_71_78_f2,
  ];
  const H = [
    0x6a_09_e6_67, 0xbb_67_ae_85, 0x3c_6e_f3_72, 0xa5_4f_f5_3a, 0x51_0e_52_7f,
    0x9b_05_68_8c, 0x1f_83_d9_ab, 0x5b_e0_cd_19,
  ];
  const length = bytes.length;
  const padded = new Uint8Array(((length + 9 + 63) >> 6) << 6);
  padded.set(bytes);
  padded[length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 4, (length * 8) >>> 0, false);
  view.setUint32(padded.length - 8, Math.floor(length / 0x20_00_00_00), false);

  const words = new Uint32Array(64);
  const rotate = (value: number, amount: number) =>
    (value >>> amount) | (value << (32 - amount));

  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let index = 0; index < 16; index++) {
      words[index] = view.getUint32(offset + index * 4, false);
    }
    for (let index = 16; index < 64; index++) {
      const a = at(words, index - 15);
      const b = at(words, index - 2);
      const s0 = rotate(a, 7) ^ rotate(a, 18) ^ (a >>> 3);
      const s1 = rotate(b, 17) ^ rotate(b, 19) ^ (b >>> 10);
      words[index] =
        (at(words, index - 16) + s0 + at(words, index - 7) + s1) >>> 0;
    }

    let a = at(H, 0);
    let b = at(H, 1);
    let c = at(H, 2);
    let d = at(H, 3);
    let e = at(H, 4);
    let f = at(H, 5);
    let gWord = at(H, 6);
    let hWord = at(H, 7);

    for (let index = 0; index < 64; index++) {
      const S1 = rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25);
      const choice = (e & f) ^ (~e & gWord);
      const temp1 =
        (hWord + S1 + choice + at(K, index) + at(words, index)) >>> 0;
      const S0 = rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + majority) >>> 0;
      hWord = gWord;
      gWord = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    H[0] = (at(H, 0) + a) >>> 0;
    H[1] = (at(H, 1) + b) >>> 0;
    H[2] = (at(H, 2) + c) >>> 0;
    H[3] = (at(H, 3) + d) >>> 0;
    H[4] = (at(H, 4) + e) >>> 0;
    H[5] = (at(H, 5) + f) >>> 0;
    H[6] = (at(H, 6) + gWord) >>> 0;
    H[7] = (at(H, 7) + hWord) >>> 0;
  }

  const output = new Uint8Array(32);
  const outView = new DataView(output.buffer);
  for (let index = 0; index < 8; index++) {
    outView.setUint32(index * 4, at(H, index), false);
  }
  return output;
}

function at(values: ArrayLike<number>, index: number) {
  const value = values[index];

  if (value === undefined) {
    throw new RangeError(`missing value at index ${index}`);
  }

  return value;
}

/** Structural view of an ArrayBuffer view accepted by getRandomValues. */
export interface ArrayBufferViewLike {
  readonly buffer: ArrayBufferLike;
  readonly byteOffset: number;
  readonly byteLength: number;
}

function isArrayBufferViewLike(
  value: GuestValue
): value is ArrayBufferViewLike {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof Reflect.get(value, "byteLength") === "number" &&
    typeof Reflect.get(value, "byteOffset") === "number" &&
    typeof Reflect.get(value, "buffer") === "object"
  );
}
