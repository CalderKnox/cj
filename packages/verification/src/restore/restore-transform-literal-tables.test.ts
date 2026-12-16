import { deobfuscate } from "cj";
import { describe, expect, it } from "vitest";

import { execute, normalize } from "../fixture-execution.js";

describe("literal table optional-call mutation guard", () => {
  it("keeps reads when a dynamic optional call can mutate the table", () => {
    const code =
      '(function (key) { var table = [2, 1]; table[key]?.(); return table[0]; })("sort");';
    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("table[0]");
  });

  it("still folds reads when the optional call is a known read-only method", () => {
    const code =
      "(function () { var table = [2, 1]; table.join?.(); return table[0]; })()";
    const output = deobfuscate(code);

    expect(execute(output)).toEqual(execute(code));
    expect(normalize(output)).toContain("return 2");
  });
});
