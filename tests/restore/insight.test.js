import { describe, expect, it } from "vitest";

import { restoreProgram } from "../../src/restore/index.js";

const CODE = `
  function pick(flag) {
    if (flag) { return 1; }
    return 2;
  }
`;

describe("restore insight evidence", () => {
  it("attaches read-only insight evidence to the rebuild audit", async () => {
    const result = await restoreProgram(CODE, {
      insight: true,
      replays: 2,
    });

    expect(result.audit.status).toBe("verified");
    expect(result.audit.equivalence.status).toBe("equivalent");
    expect(result.audit.rebuild.insight).toMatchObject({
      schemaVersion: 1,
      engine: "cj-restore-evidence",
    });
    expect(result.audit.rebuild.insight.candidates).toBeTypeOf("object");
  });
});
