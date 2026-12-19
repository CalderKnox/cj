/* oxlint-disable anti-slop/no-object-parameters, anti-slop/no-unknown-parameters, landmines/no-explicit-return-types, anti-slop/require-safety-comment-for-type-assertion -- proof obligation validation reads untrusted subject metadata through descriptor-safe helpers */
import { types } from "node:util";

import {
  PINNED_PROBE_IDS,
  PINNED_PROBE_SET_HASH,
  PROBES,
  probeSetHashFor,
} from "./probes/index.js";
import type { Probe, ProbeStep } from "./probes/types.js";

/** 证明义务编号：与 docs/engine-verification.md 的 PO-1…PO-8 对齐。 */
export type ProofObligationId =
  | "PO-1"
  | "PO-2"
  | "PO-3"
  | "PO-4"
  | "PO-5"
  | "PO-6"
  | "PO-7"
  | "PO-8";

/** 义务到探针 ID 与类别的绑定。 */
export interface ProofObligationProbe {
  readonly id: string;
  readonly category: string;
}

/** 前缀类别规则：`identity.*` 必须全部属于 `identity` 等。 */
export interface ProofObligationCategoryPrefix {
  readonly prefix: string;
  readonly category: string;
}

/** 单条证明义务的机器可验证映射。 */
export interface ProofObligationMapping {
  readonly id: ProofObligationId;
  readonly title: string;
  readonly probes: readonly ProofObligationProbe[];
  readonly categoryPrefixes: readonly ProofObligationCategoryPrefix[];
  readonly testFiles: readonly string[];
  readonly lanes: readonly string[];
}

/** 映射校验失败码。 */
export type ProofObligationIssueCode =
  | "mapping-empty"
  | "probe-set-mismatch"
  | "probe-set-hash-mismatch"
  | "probe-unmapped"
  | "probe-missing"
  | "probe-category-mismatch"
  | "probe-duplicate"
  | "probe-not-executed"
  | "result-unexpected"
  | "result-category-mismatch"
  | "result-duplicate"
  | "prefix-category-mismatch";

/** 映射校验问题。 */
export interface ProofObligationIssue {
  readonly code: ProofObligationIssueCode;
  readonly obligationId: ProofObligationId | null;
  readonly probeId: string | null;
  readonly detail: string;
}

/** 探针 / 结果映射输入。 */
export interface ProofObligationSubject {
  readonly id: string;
  readonly category: string;
}

const IDENTITY_PROBES = [
  "identity.window-alias",
  "identity.window-prototype",
  "identity.window-tag",
  "identity.window-metrics",
  "identity.window-keys",
  "identity.navigator-fields",
  "identity.navigator-chain",
  "identity.navigator-plugins",
  "identity.navigator-ua-data",
  "identity.location-fields",
  "identity.location-mutation",
  "identity.screen-fields",
  "identity.storage-roundtrip",
  "identity.storage-named",
  "identity.storage-tag",
  "identity.intl",
  "identity.timezone-consistency",
  "identity.browser-apis",
  "identity.profile-presence",
] as const;

const NATIVE_PROBES = [
  "native.tostring",
  "native.user-function",
  "native.arities",
  "native.prototype-absent",
  "native.instance-keys",
  "native.getter-name",
] as const;

const DOM_PROBES = [
  "dom.ready-state",
  "dom.document-shape",
  "dom.create-element",
  "dom.cookie",
  "dom.query-empty",
  "dom.title-mutation",
  "events.dispatch",
  "events.window-target",
  "events.observers",
  "network.surface",
  "network.fetch-rejects",
  "dom.element-classes",
  "dom.canvas-surface",
] as const;

const CODEC_PROBES = [
  "codec.base64",
  "codec.url",
  "codec.text",
  "codec.json",
  "codec.sha256",
] as const;

const CLOCK_PROBES = [
  "clock.performance",
  "clock.date",
  "clock.date-shape",
  "random.deterministic",
  "crypto.random",
  "crypto.uuid",
] as const;

const TIMER_PROBES = [
  "timers.timeout",
  "timers.interval",
  "timers.order",
  "timers.animation-frame",
] as const;

function probesOf(ids: readonly string[], category: string) {
  return Object.freeze(ids.map((id) => Object.freeze({ id, category })));
}

const ISOLATION_CATEGORY = "isolation";
const IDENTITY_CATEGORY = "identity";
const NATIVE_CATEGORY = "native";
const DOM_CATEGORY = "dom";
const CODEC_CATEGORY = "codec";
const TIMING_CATEGORY = "timing";

/**
 * PO-1…PO-8 → probe ID → test lane 的机器可验证映射。
 *
 * 每个内置探针（64 个）必须至少归属一个义务，探针 ID 集合与完整定义哈希
 * 由 `PINNED_PROBE_IDS` / `PINNED_PROBE_SET_HASH` 固定。任何探针 ID 缺失、
 * 改名、类别改变、定义变化、重复、未归属义务或完整套件运行时未执行必需
 * 探针，都会使验证失败并使 engine lane 失败。测试文件与 lane 路径由专属
 * 测试验证其存在性与 lane 声明。
 */
export const PROOF_OBLIGATIONS: readonly ProofObligationMapping[] =
  Object.freeze([
    {
      id: "PO-1",
      title: "宿主隔离（QuickJS）",
      probes: probesOf(
        [
          "isolation.host-globals",
          "isolation.constructor-escape",
          "isolation.object-escape",
          "isolation.no-host-require",
          "isolation.global-constructor",
          "isolation.function-codegen",
        ],
        ISOLATION_CATEGORY
      ),
      categoryPrefixes: [],
      testFiles: [
        "packages/verification/src/engine/adversarial.test.ts",
        "packages/verification/src/engine/improvement-p0c-runtime-boundary.test.ts",
      ],
      lanes: [],
    },
    {
      id: "PO-2",
      title: "无痕引导",
      probes: probesOf(["isolation.bootstrap-traces"], ISOLATION_CATEGORY),
      categoryPrefixes: [],
      testFiles: ["packages/verification/src/engine/adversarial.test.ts"],
      lanes: [],
    },
    {
      id: "PO-3",
      title: "栈不泄漏宿主",
      probes: probesOf(
        ["isolation.stack-no-host", "isolation.stack-v8-shape"],
        ISOLATION_CATEGORY
      ),
      categoryPrefixes: [],
      testFiles: ["packages/verification/src/engine/stealth.test.ts"],
      lanes: [],
    },
    {
      id: "PO-4",
      title: "确定性",
      probes: probesOf(CLOCK_PROBES, TIMING_CATEGORY),
      categoryPrefixes: [],
      testFiles: [
        "packages/verification/src/engine/property.test.ts",
        "packages/verification/src/engine/probes.test.ts",
        "packages/verification/src/quickjs-runtime.test.ts",
        "packages/verification/src/wave8-engine-quickjs-vm.test.ts",
      ],
      lanes: ["engine/determinism"],
    },
    {
      id: "PO-5",
      title: "资源边界",
      probes: probesOf(TIMER_PROBES, TIMING_CATEGORY),
      categoryPrefixes: [],
      testFiles: [
        "packages/verification/src/engine/adversarial.test.ts",
        "packages/verification/src/engine/formal.test.ts",
        "packages/verification/src/wave8-engine-quickjs-vm.test.ts",
        "packages/verification/src/engine/improvement-p0c-runtime-boundary.test.ts",
      ],
      lanes: [],
    },
    {
      id: "PO-6",
      title: "结构和 native 伪装",
      probes: Object.freeze([
        ...probesOf(IDENTITY_PROBES, IDENTITY_CATEGORY),
        ...probesOf(NATIVE_PROBES, NATIVE_CATEGORY),
        ...probesOf(["isolation.native-source"], ISOLATION_CATEGORY),
      ]),
      categoryPrefixes: Object.freeze([
        Object.freeze({ prefix: "identity.", category: IDENTITY_CATEGORY }),
        Object.freeze({ prefix: "native.", category: NATIVE_CATEGORY }),
      ]),
      testFiles: [
        "packages/verification/src/engine/descriptors.test.ts",
        "packages/verification/src/engine/stealth.test.ts",
      ],
      lanes: [],
    },
    {
      id: "PO-7",
      title: "跨运行时一致性",
      probes: Object.freeze([
        ...probesOf(DOM_PROBES, DOM_CATEGORY),
        ...probesOf(CODEC_PROBES, CODEC_CATEGORY),
      ]),
      categoryPrefixes: Object.freeze([
        Object.freeze({ prefix: "dom.", category: DOM_CATEGORY }),
        Object.freeze({ prefix: "codec.", category: CODEC_CATEGORY }),
      ]),
      testFiles: [
        "packages/verification/src/engine/probes.test.ts",
        "packages/verification/src/wave8-engine-quickjs-vm.test.ts",
      ],
      lanes: ["engine/differential", "engine/environment-identity"],
    },
    {
      id: "PO-8",
      title: "去特征面",
      probes: Object.freeze([
        ...probesOf(["isolation.engine-globals"], ISOLATION_CATEGORY),
        ...probesOf(
          [
            "identity.intl",
            "identity.timezone-consistency",
            "identity.browser-apis",
            "identity.profile-presence",
          ],
          IDENTITY_CATEGORY
        ),
        ...probesOf(
          ["dom.element-classes", "dom.canvas-surface"],
          DOM_CATEGORY
        ),
      ]),
      categoryPrefixes: [],
      testFiles: ["packages/verification/src/engine/stealth.test.ts"],
      lanes: [],
    },
  ] as const);

function issue(
  code: ProofObligationIssueCode,
  obligationId: ProofObligationId | null,
  probeId: string | null,
  detail: string
) {
  return Object.freeze({ code, obligationId, probeId, detail });
}

function collectSubjects(
  subjects: readonly ValidatedSubject[],
  code: "probe-duplicate" | "result-duplicate"
) {
  const byId = new Map<string, ValidatedSubject>();
  const issues: ProofObligationIssue[] = [];

  for (const subject of subjects) {
    if (byId.has(subject.id)) {
      issues.push(
        issue(
          code,
          null,
          subject.id,
          `duplicate ${code.split("-")[0]} id: ${subject.id}`
        )
      );
      continue;
    }

    byId.set(subject.id, subject);
  }

  return { byId, issues };
}

interface ValidatedSubject {
  readonly id: string;
  readonly category: string;
  readonly source: object;
}

function readOwnDataProperty(target: object, key: string) {
  if (types.isProxy(target)) {
    return { ok: false };
  }

  try {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);

    if (!descriptor) {
      return { ok: true, present: false, value: undefined };
    }

    if (!("value" in descriptor)) {
      return { ok: false };
    }

    return { ok: true, present: true, value: descriptor.value };
  } catch {
    return { ok: false };
  }
}

function readValidatedSubject(value: unknown) {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    types.isProxy(value)
  ) {
    return null;
  }

  const id = readOwnDataProperty(value, "id");
  const category = readOwnDataProperty(value, "category");

  if (
    !id.ok ||
    !id.present ||
    typeof id.value !== "string" ||
    !category.ok ||
    !category.present ||
    typeof category.value !== "string"
  ) {
    return null;
  }

  return { id: id.value, category: category.value, source: value };
}

function validatedSubjects(
  input: unknown,
  invalidCode: "probe-set-mismatch" | "result-unexpected",
  label: string
) {
  const subjects: ValidatedSubject[] = [];
  const issues: ProofObligationIssue[] = [];

  if (!Array.isArray(input) || types.isProxy(input)) {
    issues.push(
      issue(invalidCode, null, null, `${label} collection is not an array`)
    );

    return { subjects, issues };
  }

  for (let index = 0; index < input.length; index++) {
    const entry = readOwnDataProperty(input, String(index));
    const validated =
      entry.ok && entry.present ? readValidatedSubject(entry.value) : null;

    if (validated) {
      subjects.push(validated);
    } else {
      issues.push(
        issue(
          invalidCode,
          null,
          null,
          `${label} subject at index ${index} is invalid`
        )
      );
    }
  }

  return { subjects, issues };
}

function readProbeSteps(source: object) {
  const field = readOwnDataProperty(source, "steps");

  if (!field.ok) {
    return null;
  }

  if (!field.present || field.value === undefined || field.value === null) {
    return { steps: undefined };
  }

  if (!Array.isArray(field.value) || types.isProxy(field.value)) {
    return null;
  }

  const rawSteps = field.value;

  if (rawSteps.length > 10_000) {
    return null;
  }

  const steps: ProbeStep[] = [];

  for (let index = 0; index < rawSteps.length; index++) {
    const rawStep = readOwnDataProperty(rawSteps, String(index));

    if (
      !rawStep.ok ||
      !rawStep.present ||
      typeof rawStep.value !== "object" ||
      rawStep.value === null ||
      Array.isArray(rawStep.value) ||
      types.isProxy(rawStep.value)
    ) {
      return null;
    }

    const code = readOwnDataProperty(rawStep.value, "code");
    const advance = readOwnDataProperty(rawStep.value, "advanceMs");

    if (
      !code.ok ||
      !code.present ||
      typeof code.value !== "string" ||
      !advance.ok
    ) {
      return null;
    }

    if (
      advance.present &&
      advance.value !== undefined &&
      advance.value !== null
    ) {
      if (
        typeof advance.value !== "number" ||
        !Number.isFinite(advance.value)
      ) {
        return null;
      }

      steps.push({ code: code.value, advanceMs: advance.value });
      continue;
    }

    steps.push({ code: code.value });
  }

  return { steps };
}

function readProbeDefinition(subject: ValidatedSubject) {
  const source = subject.source;
  const description = readOwnDataProperty(source, "description");
  const check = readOwnDataProperty(source, "check");
  const code = readOwnDataProperty(source, "code");
  const expected = readOwnDataProperty(source, "expected");
  const steps = readProbeSteps(source);

  if (
    !description.ok ||
    !description.present ||
    typeof description.value !== "string" ||
    !check.ok ||
    !check.present ||
    typeof check.value !== "function" ||
    types.isProxy(check.value) ||
    !code.ok ||
    !expected.ok ||
    steps === null
  ) {
    return null;
  }

  let codeValue: string | undefined;

  if (code.present && code.value !== undefined && code.value !== null) {
    if (typeof code.value !== "string") {
      return null;
    }
    codeValue = code.value;
  }

  let expectedValue: string | undefined;

  if (
    expected.present &&
    expected.value !== undefined &&
    expected.value !== null
  ) {
    if (typeof expected.value !== "string") {
      return null;
    }
    expectedValue = expected.value;
  }

  return {
    id: subject.id,
    category: subject.category,
    description: description.value,
    code: codeValue,
    steps: steps.steps,
    expected: expectedValue,
    check: check.value,
  };
}

function fullProbeDefinitions(probes: readonly ValidatedSubject[]) {
  const definitions: Probe[] = [];

  for (const subject of probes) {
    const definition = readProbeDefinition(subject);

    if (definition === null) {
      return null;
    }

    definitions.push(definition);
  }

  return definitions;
}

function pinnedProbeSetIssues(probes: readonly ValidatedSubject[]) {
  const issues: ProofObligationIssue[] = [];
  const actualIds = probes.map((probe) => probe.id);
  const mismatch =
    actualIds.length !== PINNED_PROBE_IDS.length ||
    actualIds.some((id, index) => id !== PINNED_PROBE_IDS[index]);

  if (mismatch) {
    const missing = PINNED_PROBE_IDS.filter((id) => !actualIds.includes(id));
    const unexpected = actualIds.filter(
      (id, index) =>
        actualIds.indexOf(id) === index && !PINNED_PROBE_IDS.includes(id)
    );

    issues.push(
      issue(
        "probe-set-mismatch",
        null,
        null,
        `probe set differs from pinned set: expected ${PINNED_PROBE_IDS.length}, found ${actualIds.length}; missing [${missing.join(", ")}], unexpected [${unexpected.join(", ")}]`
      )
    );
  }

  const definitions = fullProbeDefinitions(probes);

  if (definitions === null) {
    issues.push(
      issue(
        "probe-set-hash-mismatch",
        null,
        null,
        `probe set hash unavailable: probe definition incomplete (expected pinned ${PINNED_PROBE_SET_HASH})`
      )
    );
  } else {
    let hash: string | null = null;

    try {
      hash = probeSetHashFor(definitions);
    } catch {
      hash = null;
    }

    if (hash !== PINNED_PROBE_SET_HASH) {
      issues.push(
        issue(
          "probe-set-hash-mismatch",
          null,
          null,
          `probe set hash ${hash ?? "<error>"} does not match pinned ${PINNED_PROBE_SET_HASH}`
        )
      );
    }
  }

  return issues;
}

/**
 * 校验证明义务映射。
 *
 * - 不带结果时校验探针定义：固定 ID 集合 / 完整定义哈希、必需 ID 存在、
 *   类别匹配、无重复、无未归属义务的探针、前缀规则成立；
 * - 传入已执行结果时额外校验每个必需探针都实际执行、结果类别一致且没有
 *   预期之外的探针结果。
 */
export function validateProofObligationMapping(
  probes: readonly ProofObligationSubject[] = PROBES,
  results?: readonly ProofObligationSubject[]
) {
  const validatedProbes = validatedSubjects(
    probes,
    "probe-set-mismatch",
    "probe"
  );
  const probeList = validatedProbes.subjects;
  const probeCollection = collectSubjects(probeList, "probe-duplicate");
  const issues: ProofObligationIssue[] = [
    ...validatedProbes.issues,
    ...probeCollection.issues,
    ...pinnedProbeSetIssues(probeList),
  ];
  const validatedResults =
    results === undefined
      ? null
      : validatedSubjects(results, "result-unexpected", "result");
  const resultCollection = validatedResults
    ? collectSubjects(validatedResults.subjects, "result-duplicate")
    : null;

  if (validatedResults && resultCollection) {
    issues.push(...validatedResults.issues, ...resultCollection.issues);

    for (const subject of resultCollection.byId.values()) {
      if (!probeCollection.byId.has(subject.id)) {
        issues.push(
          issue(
            "result-unexpected",
            null,
            subject.id,
            `executed probe ${subject.id} is not part of the expected probe set`
          )
        );
      }
    }
  }

  const requiredIds = new Set<string>();
  const checkedPrefixes = new Set<string>();

  for (const obligation of PROOF_OBLIGATIONS) {
    if (
      obligation.probes.length === 0 &&
      obligation.testFiles.length === 0 &&
      obligation.lanes.length === 0
    ) {
      issues.push(
        issue(
          "mapping-empty",
          obligation.id,
          null,
          `${obligation.id} has no probes, tests or lanes`
        )
      );
    }

    for (const required of obligation.probes) {
      requiredIds.add(required.id);
      const actual = probeCollection.byId.get(required.id);

      if (!actual) {
        issues.push(
          issue(
            "probe-missing",
            obligation.id,
            required.id,
            `${obligation.id} requires probe ${required.id} (category ${required.category})`
          )
        );
      } else if (actual.category !== required.category) {
        issues.push(
          issue(
            "probe-category-mismatch",
            obligation.id,
            required.id,
            `${required.id} must stay in category ${required.category}, found ${actual.category}`
          )
        );
      }

      if (resultCollection) {
        const executed = resultCollection.byId.get(required.id);

        if (!executed) {
          issues.push(
            issue(
              "probe-not-executed",
              obligation.id,
              required.id,
              `${obligation.id} required probe ${required.id} was not executed`
            )
          );
        } else if (executed.category !== required.category) {
          issues.push(
            issue(
              "result-category-mismatch",
              obligation.id,
              required.id,
              `${required.id} result category ${executed.category} does not match ${required.category}`
            )
          );
        }
      }
    }

    for (const rule of obligation.categoryPrefixes) {
      const key = `${rule.prefix}\u0000${rule.category}`;

      if (checkedPrefixes.has(key)) {
        continue;
      }

      checkedPrefixes.add(key);

      for (const probe of probeList) {
        if (
          probe.id.startsWith(rule.prefix) &&
          probe.category !== rule.category
        ) {
          issues.push(
            issue(
              "prefix-category-mismatch",
              obligation.id,
              probe.id,
              `${probe.id} uses prefix ${rule.prefix} but category ${probe.category} (expected ${rule.category})`
            )
          );
        }
      }
    }
  }

  const reportedUnmapped = new Set<string>();

  for (const probe of probeList) {
    if (requiredIds.has(probe.id) || reportedUnmapped.has(probe.id)) {
      continue;
    }

    reportedUnmapped.add(probe.id);
    issues.push(
      issue(
        "probe-unmapped",
        null,
        probe.id,
        `probe ${probe.id} is not assigned to any proof obligation`
      )
    );
  }

  return issues;
}

/** 从探针对象提取 ID / 类别对，供映射校验复用。 */
export function proofObligationSubjects(probes: readonly Probe[]) {
  return probes.map((probe) => ({ id: probe.id, category: probe.category }));
}
