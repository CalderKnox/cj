import type { JsonSerializable } from "../../hash.js";
import { isRecord } from "./types.js";
import type { Probe } from "./types.js";

const RANDOM_TOKEN = "__cj_probe_random:";
const CRYPTO_TOKEN = "__cj_probe_crypto:";
const UUID_TOKEN = "__cj_probe_uuid:";
const MULBERRY_STEP = 0x6d_2b_79_f5;
const MAX_STREAM_SCAN = 1_048_576;

function outputForState(state: number) {
  let t = state;

  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);

  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
}

function seededSliceMatches(
  seed: number,
  samples: readonly number[],
  asBytes: boolean
) {
  if (samples.length === 0) {
    return false;
  }

  const read = asBytes
    ? (state: number) => Math.floor(outputForState(state) * 256)
    : outputForState;
  let state = seed >>> 0;

  for (let offset = 0; offset < MAX_STREAM_SCAN; offset++) {
    state = (state + MULBERRY_STEP) >>> 0;

    if (read(state) !== samples[0]) {
      continue;
    }

    let candidate = state;
    let matched = true;

    for (let index = 1; index < samples.length; index++) {
      candidate = (candidate + MULBERRY_STEP) >>> 0;

      if (read(candidate) !== samples[index]) {
        matched = false;
        break;
      }
    }

    if (matched) {
      return true;
    }
  }

  return false;
}

function parseUuidBytes(value: string) {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      value
    )
  ) {
    return null;
  }

  const hex = value.replaceAll("-", "");
  const bytes: number[] = [];

  for (let index = 0; index < hex.length; index += 2) {
    bytes.push(Number.parseInt(hex.slice(index, index + 2), 16));
  }

  return bytes;
}

function seededUuidMatches(seed: number, value: string) {
  const bytes = parseUuidBytes(value);

  if (!bytes || bytes.length !== 16) {
    return false;
  }

  let state = seed >>> 0;

  for (let offset = 0; offset < MAX_STREAM_SCAN; offset++) {
    state = (state + MULBERRY_STEP) >>> 0;

    if (Math.floor(outputForState(state) * 256) !== bytes[0]) {
      continue;
    }

    let candidate = state;
    let matched = true;

    for (let index = 1; index < 16; index++) {
      candidate = (candidate + MULBERRY_STEP) >>> 0;
      let byte = Math.floor(outputForState(candidate) * 256);

      if (index === 6) {
        byte = (byte & 0x0f) | 0x40;
      } else if (index === 8) {
        byte = (byte & 0x3f) | 0x80;
      }

      if (byte !== bytes[index]) {
        matched = false;
        break;
      }
    }

    if (matched) {
      return true;
    }
  }

  return false;
}

function logPayload(logs: readonly JsonSerializable[], prefix: string) {
  for (const entry of logs) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(entry, "text");
    if (
      descriptor &&
      "value" in descriptor &&
      typeof descriptor.value === "string" &&
      descriptor.value.startsWith(prefix)
    ) {
      return descriptor.value.slice(prefix.length);
    }
  }

  return null;
}

function parseNumberList(text: string | null) {
  if (text === null || text.length === 0) {
    return null;
  }

  const values: number[] = [];

  for (const part of text.split(",")) {
    if (part.length === 0) {
      return null;
    }

    const value = Number(part);

    if (!Number.isFinite(value)) {
      return null;
    }

    values.push(value);
  }

  return values;
}

/**
 * 时钟 / 定时器 / 随机源探针。
 *
 * 随机源探针把观测样本写入日志并从种子流中定位连续片段，因此不要求
 * sandbox 的 PRNG 处于起始位置；同一 sandbox 重复运行或按过滤器运行
 * 不会改变状态结论。时钟探针只返回相对差值，计时器探针在返回前清理
 * 临时全局，避免跨运行残留。
 */
export const timingProbes = [
  {
    id: "clock.performance",
    category: "timing",
    description: "performance.now 随虚拟时钟推进",
    steps: [
      { code: "(globalThis.__orbitPerfBase = performance.now(), 0)" },
      {
        advanceMs: 100,
        code: "(function () { var delta = performance.now() - __orbitPerfBase; delete globalThis.__orbitPerfBase; return delta; })()",
      },
    ],
    check(value, context) {
      return context.values[0] === 0 && value === 100;
    },
  },
  {
    id: "clock.date",
    category: "timing",
    description: "Date.now 随虚拟时钟推进",
    steps: [
      { code: "(globalThis.__orbitDateBase = Date.now(), 0)" },
      {
        advanceMs: 250,
        code: "(function () { var delta = Date.now() - __orbitDateBase; delete globalThis.__orbitDateBase; return delta; })()",
      },
    ],
    check(value, context) {
      return context.values[0] === 0 && value === 250;
    },
  },
  {
    id: "clock.date-shape",
    category: "timing",
    description: "Date 构造器与实例语义",
    code: "({ isDate: new Date() instanceof Date, zero: new Date(0).getTime(), offset: new Date().getTimezoneOffset(), tag: Object.prototype.toString.call(new Date()) })",
    check(value, context) {
      return (
        isRecord(value) &&
        value.isDate === true &&
        value.zero === 0 &&
        value.offset === context.config.clock.timezoneOffsetMinutes &&
        value.tag === "[object Date]"
      );
    },
  },
  {
    id: "timers.timeout",
    category: "timing",
    description: "setTimeout 在推进到截止时间后触发",
    steps: [
      {
        code: "(function () { globalThis.__orbitTimeline = []; globalThis.__orbitTick = 0; setTimeout(function () { globalThis.__orbitTick = 1; }, 10); __orbitTimeline.push(__orbitTick); return __orbitTimeline; })()",
      },
      {
        advanceMs: 5,
        code: "__orbitTimeline.push(__orbitTick); __orbitTimeline",
      },
      {
        advanceMs: 10,
        code: "(function () { __orbitTimeline.push(__orbitTick); var result = __orbitTimeline.slice(); delete globalThis.__orbitTimeline; delete globalThis.__orbitTick; return result; })()",
      },
    ],
    check(value) {
      return Array.isArray(value) && value.join(",") === "0,0,1";
    },
  },
  {
    id: "timers.interval",
    category: "timing",
    description: "setInterval 按间隔重复触发并可取消",
    steps: [
      {
        code: "(function () { globalThis.__orbitCount = 0; globalThis.__orbitId = setInterval(function () { __orbitCount += 1; }, 5); return __orbitCount; })()",
      },
      { advanceMs: 12, code: "__orbitCount" },
      {
        code: "(function () { var count = __orbitCount; clearInterval(__orbitId); delete globalThis.__orbitCount; delete globalThis.__orbitId; return count; })()",
      },
    ],
    check(value) {
      return value === 2;
    },
  },
  {
    id: "timers.order",
    category: "timing",
    description: "同截止时间按注册顺序触发",
    steps: [
      {
        code: '(function () { globalThis.__orbitOrder = []; setTimeout(function () { __orbitOrder.push("a"); }, 5); setTimeout(function () { __orbitOrder.push("b"); }, 5); return __orbitOrder; })()',
      },
      {
        advanceMs: 5,
        code: "(function () { var result = __orbitOrder.slice(); delete globalThis.__orbitOrder; return result; })()",
      },
    ],
    check(value) {
      return Array.isArray(value) && value.join(",") === "a,b";
    },
  },
  {
    id: "timers.animation-frame",
    category: "timing",
    description: "requestAnimationFrame 接收虚拟时间戳",
    steps: [
      {
        code: "(function () { globalThis.__orbitFrameBase = performance.now(); globalThis.__orbitFrame = null; requestAnimationFrame(function (timestamp) { globalThis.__orbitFrame = timestamp; }); return null; })()",
      },
      {
        advanceMs: 20,
        code: "(function () { var frame = __orbitFrame; var delta = frame === null ? null : frame - __orbitFrameBase; delete globalThis.__orbitFrame; delete globalThis.__orbitFrameBase; return { scheduled: frame !== null, delta: delta }; })()",
      },
    ],
    check(value) {
      return (
        isRecord(value) &&
        value.scheduled === true &&
        typeof value.delta === "number" &&
        value.delta >= 0
      );
    },
  },
  {
    id: "random.deterministic",
    category: "timing",
    description: "Math.random 与种子化 PRNG 完全一致",
    code: `(function () { var samples = [Math.random(), Math.random(), Math.random()]; console.log(${JSON.stringify(RANDOM_TOKEN)} + samples.join(",")); return 0; })()`,
    check(_value, context) {
      const samples = parseNumberList(logPayload(context.logs, RANDOM_TOKEN));

      return (
        samples !== null &&
        samples.length === 3 &&
        samples.every((sample) => sample >= 0 && sample < 1) &&
        seededSliceMatches(context.config.seed, samples, false)
      );
    },
  },
  {
    id: "crypto.random",
    category: "timing",
    description: "crypto.getRandomValues 与熵流完全一致",
    code: `(function () { var bytes = crypto.getRandomValues(new Uint8Array(8)); console.log(${JSON.stringify(CRYPTO_TOKEN)} + bytes.join(",")); return 0; })()`,
    check(_value, context) {
      const samples = parseNumberList(logPayload(context.logs, CRYPTO_TOKEN));

      return (
        samples !== null &&
        samples.length === 8 &&
        samples.every(
          (sample) => Number.isInteger(sample) && sample >= 0 && sample <= 255
        ) &&
        seededSliceMatches(
          (context.config.seed ^ 0x5b_d1_e9_95) >>> 0,
          samples,
          true
        )
      );
    },
  },
  {
    id: "crypto.uuid",
    category: "timing",
    description: "crypto.randomUUID 生成与种子熵流一致的 v4 UUID",
    code: `(function () { var value = crypto.randomUUID(); console.log(${JSON.stringify(UUID_TOKEN)} + value); return 0; })()`,
    check(_value, context) {
      const value = logPayload(context.logs, UUID_TOKEN);

      return (
        typeof value === "string" &&
        seededUuidMatches((context.config.seed ^ 0x5b_d1_e9_95) >>> 0, value)
      );
    },
  },
] satisfies readonly Probe[];
