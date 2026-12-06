import { describe, expect, it } from "vitest";

import { restoreProgram } from "../../src/restore/index.js";
import { collectCandidates } from "../../src/restore/verified-reduction.js";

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

  it("ranks reduction candidates with insight evidence", () => {
    const code = `
      function used() { return 1; }
      function orphan() { return 2; }
    `;
    const plain = collectCandidates(code, {
      reduction: { minBodyBytes: 1 },
    });
    const ranked = collectCandidates(code, {
      reduction: { minBodyBytes: 1 },
      evidence: {
        candidates: {
          unreachableFunctions: [{ name: "orphan" }],
        },
      },
    });

    expect(plain.length).toBeGreaterThan(1);
    expect(ranked[0].label).toBe("orphan");
  });
});
