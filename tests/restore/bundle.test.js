import fs from "node:fs";

import { parse } from "@babel/parser";
import { describe, expect, it } from "vitest";

import { restoreProgram } from "../../src/restore/index.js";

const targetPath = new URL("../../sample/mssdk.min.js", import.meta.url);

describe("restore: real bundle", () => {
  it("restores the sample bundle and proves equivalence in the closed runtime", async () => {
    const source = fs.readFileSync(targetPath, "utf-8");

    const result = await restoreProgram(source, {
      filename: "target.js",
      replays: 1,
      // 库默认的虚拟定时器窗口是 1s；这个真实 SDK 会调度长延迟定时器，
      // 窗口外仍有 pending 时等价性必须判为 truncated/inconclusive（fail
      // closed）。这里采用 CLI 的 10 分钟窗口来观测完整行为。
      limits: { maxTimerHorizonMs: 600_000 },
    });

    expect(result.audit.status).toBe("verified");
    expect(result.audit.equivalence.status).toBe("equivalent");
    expect(result.audit.runtime.runtime).toBe("quickjs");
    expect(result.audit.runtime.isolation).toBe("strong");
    expect(result.audit.rebuild.status).toBe("verified");
    expect(result.audit.rebuild.idempotent).toBe(true);

    expect(() =>
      parse(result.code, {
        sourceType: "script",
        allowReturnOutsideFunction: true,
      })
    ).not.toThrow();

    const squeeze = result.code.replaceAll(/\s+/g, " ").trim();
    expect(squeeze.startsWith("(function () {")).toBe(true);
    expect(squeeze.endsWith("})();")).toBe(true);
  }, 60_000);
});
