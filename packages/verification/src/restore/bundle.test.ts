import fs from "node:fs";

import { parse } from "@babel/parser";
import { restoreProgram } from "@cj/restore";
import { describe, expect, it } from "vitest";

const targetPath = new URL("../../../../sample/mssdk.min.js", import.meta.url);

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

    const runtime = result.audit.runtime;
    const rebuild = result.audit.rebuild;

    expect(runtime).not.toBeNull();
    expect(rebuild).not.toBeNull();

    if (runtime === null || rebuild === null) {
      throw new Error("verified restore must carry runtime and rebuild views");
    }

    expect(runtime.runtime).toBe("quickjs");
    expect(runtime.isolation).toBe("strong");
    expect(rebuild.status).toBe("verified");
    expect(rebuild.idempotent).toBe(true);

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
