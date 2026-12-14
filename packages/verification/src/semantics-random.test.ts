import { deobfuscate } from "cj";
import { describe, expect, it } from "vitest";

import { execute } from "./fixture-execution.js";
import { makeProgram, mulberry32 } from "./vv/test-lanes/generators.js";

/**
 * 确定性的伪随机语义对比测试。
 *
 * 随机生成只包含 var（以及单独一组 let）的程序，把原程序和去混淆后的
 * 程序放进 node:vm 执行，要求返回完全相同的结果。这样可以覆盖大量
 * “声明/赋值/读/分支/循环/嵌套函数”排列，而不仅仅是手写的固定用例。
 */

describe("randomized semantic equivalence", () => {
  it.each([
    { declaration: "var", useLet: false, seed: 0x5e_ed },
    { declaration: "let", useLet: true, seed: 0xc0_ff_ee },
  ])(
    "preserves $declaration program behavior across generated orderings",
    ({ seed, useLet }) => {
      const random = mulberry32(seed);

      for (let iteration = 0; iteration < 120; iteration++) {
        const code = makeProgram(random, { useLet });
        const output = deobfuscate(code);
        const original = execute(code);
        const transformed = execute(output);

        expect(
          transformed,
          `iteration ${iteration}\n${code}\n---\n${output}`
        ).toEqual(original);
      }
    },
    60_000
  );
});
