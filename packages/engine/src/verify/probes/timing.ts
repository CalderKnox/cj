import { mulberry32 } from "../../shim/identity.js";
import { isRecord } from "./types.js";
import type { Probe } from "./types.js";

/**
 * 时钟 / 定时器 / 随机源探针。
 *
 * 随机源探针依赖「同一 sandbox 内此前没有任何代码消费 Math.random /
 * crypto 熵流」；probe 顺序固定，且这些探针排在计时组末尾。
 */
export const timingProbes = [
  {
    id: "clock.performance",
    category: "timing",
    description: "performance.now 随虚拟时钟推进",
    steps: [
      { code: "performance.now()" },
      { advanceMs: 100, code: "performance.now()" },
    ],
    check(value, context) {
      return (
        typeof value === "number" &&
        typeof context.values[0] === "number" &&
        value === context.values[0] + 100
      );
    },
  },
  {
    id: "clock.date",
    category: "timing",
    description: "Date.now 随虚拟时钟推进",
    steps: [{ code: "Date.now()" }, { advanceMs: 250, code: "Date.now()" }],
    check(value, context) {
      return (
        typeof value === "number" &&
        typeof context.values[0] === "number" &&
        value === context.values[0] + 250
      );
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
        code: "__orbitTimeline.push(__orbitTick); __orbitTimeline",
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
        code: "(function () { globalThis.__orbitCount = 0; globalThis.__orbitId = setInterval(function () { globalThis.__orbitCount += 1; }, 5); return __orbitCount; })()",
      },
      { advanceMs: 12, code: "__orbitCount" },
      { code: "(clearInterval(__orbitId), __orbitCount)" },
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
      { advanceMs: 5, code: "__orbitOrder" },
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
        code: "(function () { globalThis.__orbitFrame = null; requestAnimationFrame(function (timestamp) { globalThis.__orbitFrame = timestamp; }); return __orbitFrame; })()",
      },
      { advanceMs: 20, code: "__orbitFrame" },
    ],
    check(value) {
      return typeof value === "number" && value >= 0;
    },
  },
  {
    id: "random.deterministic",
    category: "timing",
    description: "Math.random 与种子化 PRNG 完全一致",
    code: "[Math.random(), Math.random(), Math.random()]",
    check(value, context) {
      const random = mulberry32(context.config.seed);
      const expected = [random(), random(), random()];

      return (
        Array.isArray(value) &&
        value.length === 3 &&
        value.every((sample, index) => {
          const expectedSample = expected[index];

          return (
            typeof sample === "number" &&
            expectedSample !== undefined &&
            Math.abs(sample - expectedSample) < 1e-12
          );
        })
      );
    },
  },
  {
    id: "crypto.random",
    category: "timing",
    description: "crypto.getRandomValues 与熵流完全一致",
    code: "Array.from(crypto.getRandomValues(new Uint8Array(8)))",
    check(value, context) {
      const random = mulberry32((context.config.seed ^ 0x5b_d1_e9_95) >>> 0);
      const expected = [];

      for (let index = 0; index < 8; index++) {
        expected.push(Math.floor(random() * 256));
      }

      return Array.isArray(value) && value.join(",") === expected.join(",");
    },
  },
  {
    id: "crypto.uuid",
    category: "timing",
    description: "crypto.randomUUID 生成 v4 UUID",
    code: "crypto.randomUUID()",
    check(value) {
      return (
        typeof value === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
          value
        )
      );
    },
  },
] satisfies readonly Probe[];
