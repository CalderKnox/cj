/** 默认种子（黄金比例常数，避免全零状态的退化序列）。 */
export const DEFAULT_SEED = 0x9e_37_79_b9;

/** Mulberry32：32 位状态、返回 [0, 1) 的确定性 PRNG。 */
export function mulberry32(seed: number) {
  let state = seed >>> 0;

  return function random() {
    state = (state + 0x6d_2b_79_f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);

    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** 把任意种子规范成 uint32；字符串使用 FNV-1a 折叠。 */
export function normalizeSeed(seed: number | string | undefined) {
  if (seed === undefined) {
    return DEFAULT_SEED;
  }

  if (typeof seed === "number") {
    if (!Number.isFinite(seed)) {
      throw new TypeError("seed must be a finite number or string");
    }

    return seed >>> 0;
  }

  if (typeof seed === "string") {
    let hash = 0x81_1c_9d_c5;

    for (let index = 0; index < seed.length; index++) {
      hash ^= seed.charCodeAt(index);
      hash = Math.imul(hash, 0x01_00_01_93) >>> 0;
    }

    return hash >>> 0;
  }

  throw new TypeError("seed must be a finite number or string");
}

/** 用确定性 PRNG 生成固定长度的十六进制串。 */
export function seededHex(seed: number, length: number) {
  const random = mulberry32(seed);
  let output = "";

  while (output.length < length) {
    output += Math.floor(random() * 0x1_00_00_00_00)
      .toString(16)
      .padStart(8, "0");
  }

  return output.slice(0, length);
}
