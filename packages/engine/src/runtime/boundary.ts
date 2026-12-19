import { types } from "node:util";

/**
 * 运行时隔离边界合同。
 *
 * QuickJS 的独立 WASM 堆提供强宿主对象隔离，但 QuickJS 与 Node `vm` 都
 * 运行在宿主进程内：它们不是恶意代码安全沙箱，不提供进程 / 容器级
 * 文件、网络或权限边界。需要执行敌对输入时，调用方必须把整个宿主进程
 * 放入独立进程或容器隔离，并通过 `externalIsolation` 显式声明。
 */

/** 进程内运行时的隔离边界描述。 */
export interface RuntimeBoundaryContract {
  readonly runtime: "quickjs" | "vm";
  readonly mode: "in-process";
  readonly hostIsolation: "strong" | "weak";
  readonly hostileCodeSafe: false;
  readonly processIsolated: false;
  readonly externalIsolationRequired: true;
  readonly description: string;
}

/** 外部隔离类型：由调用方在进程或容器级别提供。 */
export type HostileIsolationKind = "process" | "container";

/**
 * 调用方声明的外部隔离证明（contract / attestation，不是运行时创建或
 * 验证的沙箱）。
 *
 * `verified: true` 仅表示调用方声称已在宿主进程 / 容器之外提供了外部隔离
 * 边界；`createSandbox()` 不会创建进程或容器，也不会在进程内再次验证该
 * 声明。进程内运行时本身仍以 `processIsolated: false` 报告其能力。
 */
export interface ExternalIsolationDescriptor {
  readonly kind: HostileIsolationKind;
  readonly verified: true;
}

/** 隔离边界错误码。 */
export type SandboxIsolationErrorCode =
  | "hostile-input-requires-external-isolation"
  | "invalid-external-isolation";

/** 隔离边界违反时抛出的 fail-closed 错误。 */
export class SandboxIsolationError extends Error {
  readonly code: SandboxIsolationErrorCode;

  /** 创建带稳定 code 的隔离边界错误。 */
  constructor(code: SandboxIsolationErrorCode, message: string) {
    super(message);
    this.name = "SandboxIsolationError";
    this.code = code;
  }
}

const QUICKJS_BOUNDARY: RuntimeBoundaryContract = Object.freeze({
  runtime: "quickjs",
  mode: "in-process",
  hostIsolation: "strong",
  hostileCodeSafe: false,
  processIsolated: false,
  externalIsolationRequired: true,
  description:
    "QuickJS-WASI runs in-process with a separate WASM heap; it is not a security sandbox for hostile code.",
});

const VM_BOUNDARY: RuntimeBoundaryContract = Object.freeze({
  runtime: "vm",
  mode: "in-process",
  hostIsolation: "weak",
  hostileCodeSafe: false,
  processIsolated: false,
  externalIsolationRequired: true,
  description:
    "Node vm shares the host process and V8 isolate capabilities; it is not a security boundary.",
});

/** 返回指定运行时的进程内隔离边界描述（未知运行时返回 null）。 */
export function runtimeBoundaryContract(runtime: string) {
  switch (runtime) {
    case "quickjs": {
      return QUICKJS_BOUNDARY;
    }

    case "vm": {
      return VM_BOUNDARY;
    }

    default: {
      return null;
    }
  }
}

/** 列出所有进程内运行时的边界描述。 */
export function listRuntimeBoundaryContracts() {
  return [QUICKJS_BOUNDARY, VM_BOUNDARY] as const;
}

const EXTERNAL_ISOLATION_KEYS = new Set(["kind", "verified"]);

function readOwnDataField(
  // oxlint-disable-next-line anti-slop/no-object-parameters -- boundary descriptors are untrusted host options
  target: object,
  key: string
) {
  let descriptor: PropertyDescriptor | undefined;

  try {
    descriptor = Object.getOwnPropertyDescriptor(target, key);
  } catch {
    return null;
  }

  if (!descriptor || !("value" in descriptor)) {
    return null;
  }

  return descriptor.value;
}

/**
 * 校验调用方提供的进程 / 容器隔离声明。
 *
 * 只接受自有数据字段、拒绝 Proxy / accessor / 未知字段，并要求
 * `kind` 为 `process` 或 `container` 且 `verified === true`。
 * 缺失时返回 null；其他非法形状返回 null，由调用方统一失败关闭。
 */
export function parseExternalIsolation(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- external isolation descriptors are untrusted host input
  input: unknown
) {
  if (
    input === null ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    types.isProxy(input)
  ) {
    return null;
  }

  let prototype: object | null;

  try {
    prototype = Object.getPrototypeOf(input);
  } catch {
    return null;
  }

  if (prototype !== Object.prototype && prototype !== null) {
    return null;
  }

  let keys: (string | symbol)[];

  try {
    keys = Reflect.ownKeys(input);
  } catch {
    return null;
  }

  for (const key of keys) {
    if (typeof key !== "string" || !EXTERNAL_ISOLATION_KEYS.has(key)) {
      return null;
    }
  }

  const kind = readOwnDataField(input, "kind");
  const verified = readOwnDataField(input, "verified");

  if ((kind !== "process" && kind !== "container") || verified !== true) {
    return null;
  }

  const descriptor: ExternalIsolationDescriptor = { kind, verified: true };

  return descriptor;
}

interface TrustBoundary {
  readonly trust: "trusted" | "hostile";
  readonly externalIsolation: ExternalIsolationDescriptor | null;
}

/**
 * 解析并强制沙箱信任边界。
 *
 * `trust` 默认 `"trusted"`。若调用方声明 `trust: "hostile"`，必须同时
 * 提供合法且 `verified: true` 的外部进程 / 容器隔离声明，否则抛出
 * `SandboxIsolationError` 且不创建任何运行时。
 *
 * 注意：这里只校验调用方提供的隔离声明形状（contract / attestation），
 * 不会创建进程 / 容器沙箱。实际外部隔离必须由调用方在调用前提供。
 */
export function resolveTrustBoundary(
  trust: "trusted" | "hostile" | undefined,
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- external isolation descriptors are untrusted host input
  externalIsolation: unknown
) {
  if (trust !== undefined && trust !== "trusted" && trust !== "hostile") {
    throw new SandboxIsolationError(
      "invalid-external-isolation",
      "sandbox trust must be 'trusted' or 'hostile'"
    );
  }

  if (trust !== "hostile") {
    const trustedBoundary: TrustBoundary = {
      trust: "trusted",
      externalIsolation: null,
    };

    return trustedBoundary;
  }

  if (externalIsolation === undefined) {
    throw new SandboxIsolationError(
      "hostile-input-requires-external-isolation",
      "hostile input requires explicit external process or container isolation; in-process runtimes are not a security sandbox"
    );
  }

  const descriptor = parseExternalIsolation(externalIsolation);

  if (!descriptor) {
    throw new SandboxIsolationError(
      "invalid-external-isolation",
      "externalIsolation must be a plain { kind: 'process' | 'container', verified: true } descriptor"
    );
  }

  const hostileBoundary: TrustBoundary = {
    trust: "hostile",
    externalIsolation: descriptor,
  };

  return hostileBoundary;
}
