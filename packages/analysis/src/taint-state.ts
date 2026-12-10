import type * as t from "@babel/types";

import { matchSourcePattern } from "./taint-spec.js";
import type {
  TaintFindingContext,
  TaintInfo,
  TaintProvenance,
} from "./taint-types.js";

/**
 * 污点值代数与访问路径读写。
 *
 * MECE 定位：本模块只实现 `TaintInfo` 的并（join）、等价判定与状态读写，
 * 不含控制流求解、sink 检测或过程间摘要。
 *
 */

export const MAX_PROVENANCE = 32;

/** 空污点值。 */
export function emptyInfo() {
  const info: TaintInfo = {
    sources: new Set(),
    provenance: [],
    unknown: false,
    sanitized: false,
  };

  return info;
}

/** 完全不携带污点（含被清洗）的值。 */
export function isCleanInfo(info: TaintInfo) {
  return info.sources.size === 0 && !info.unknown && !info.sanitized;
}

/** 过程间 override 的身份：CFG id + 调用点节点 id，跨 CFG 不碰撞。 */
export function overrideKey(
  cfg: { readonly id?: number | null } | null | undefined,
  nodeId: number
) {
  return `${cfg?.id ?? -1}:${nodeId}`;
}

/** 深拷贝污点值（Set / provenance 数组均复制）。 */
export function cloneInfo(info: TaintInfo) {
  return {
    sources: new Set(info.sources),
    provenance: info.provenance.map((entry) => ({ ...entry })),
    unknown: Boolean(info.unknown),
    sanitized: Boolean(info.sanitized),
  };
}

function mergeProvenance(
  left: readonly TaintProvenance[],
  right: readonly TaintProvenance[]
) {
  const seen = new Map<string, TaintProvenance>();

  for (const entry of [...left, ...right]) {
    seen.set(`${entry.nodeId}|${entry.accessPath}|${entry.kind}`, entry);
  }

  return [...seen.values()]
    .sort(compareProvenance)
    .slice(0, MAX_PROVENANCE)
    .map((entry) => ({ ...entry }));
}

/** 传播轨迹的稳定排序比较器。 */
export function compareProvenance(
  left: TaintProvenance,
  right: TaintProvenance
) {
  if (left.nodeId !== right.nodeId) {
    return left.nodeId - right.nodeId;
  }

  const path = compareText(left.accessPath, right.accessPath);

  if (path !== 0) {
    return path;
  }

  return compareText(left.kind, right.kind);
}

/** 稳定的字符串比较器。 */
export function compareText(left: string, right: string) {
  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
}

function asInfo(info: TaintInfo) {
  return info;
}

/**
 * 合并两个污点值（来源取并集，unknown / sanitized 保守合并）。
 *
 */
export function joinInfo(
  left: TaintInfo | null | undefined,
  right: TaintInfo | null | undefined
) {
  if (!left) {
    return right ? cloneInfo(right) : emptyInfo();
  }

  if (!right) {
    return cloneInfo(left);
  }

  if (isCleanInfo(left)) {
    return cloneInfo(right);
  }

  if (isCleanInfo(right)) {
    return cloneInfo(left);
  }

  const sources = new Set(left.sources);

  for (const source of right.sources) {
    sources.add(source);
  }

  return asInfo({
    sources,
    provenance: mergeProvenance(left.provenance, right.provenance),
    unknown: Boolean(left.unknown || right.unknown),
    sanitized: sources.size === 0 && Boolean(left.sanitized || right.sanitized),
  });
}

/**
 * 在传播轨迹上追加一个程序点（用于 finding 的 trace）。
 *
 */
export function markPropagated(
  info: TaintInfo | null | undefined,
  nodeId: number,
  accessPath: string
) {
  if (!info || isCleanInfo(info)) {
    return info ?? emptyInfo();
  }

  if (!info.sources.size && !info.unknown) {
    return cloneInfo(info);
  }

  return asInfo({
    sources: new Set(info.sources),
    provenance: mergeProvenance(info.provenance, [
      { nodeId, accessPath, kind: "propagate" },
    ]),
    unknown: info.unknown,
    sanitized: false,
  });
}

function infoEqual(
  left: TaintInfo | null | undefined,
  right: TaintInfo | null | undefined
) {
  if (left === right) {
    return true;
  }

  if (!left || !right) {
    return false;
  }

  if (left.unknown !== right.unknown || left.sanitized !== right.sanitized) {
    return false;
  }

  if (left.sources.size !== right.sources.size) {
    return false;
  }

  for (const source of left.sources) {
    if (!right.sources.has(source)) {
      return false;
    }
  }

  if (left.provenance.length !== right.provenance.length) {
    return false;
  }

  for (let index = 0; index < left.provenance.length; index++) {
    const a = left.provenance[index];
    const b = right.provenance[index];

    if (!a || !b) {
      return false;
    }

    if (
      a.nodeId !== b.nodeId ||
      a.accessPath !== b.accessPath ||
      a.kind !== b.kind
    ) {
      return false;
    }
  }

  return true;
}

/** 浅拷贝状态 Map（`TaintInfo` 从不原地修改）。 */
export function cloneState(state: ReadonlyMap<string, TaintInfo>) {
  return new Map(state);
}

/**
 * 合并两个状态（键取并集，同键合并污点值）。
 *
 */
export function joinState(
  left: ReadonlyMap<string, TaintInfo>,
  right: ReadonlyMap<string, TaintInfo>
) {
  const result = new Map<string, TaintInfo>(left);

  for (const [accessPath, info] of right) {
    result.set(accessPath, joinInfo(result.get(accessPath), info));
  }

  return result;
}

/** 结构相等（不动点收敛判定）。 */
export function stateEqual(
  left: ReadonlyMap<string, TaintInfo> | null | undefined,
  right: ReadonlyMap<string, TaintInfo> | null | undefined
) {
  if (left === right) {
    return true;
  }

  if (!left || !right || left.size !== right.size) {
    return false;
  }

  for (const [accessPath, info] of left) {
    if (!right.has(accessPath)) {
      return false;
    }

    if (!infoEqual(info, right.get(accessPath))) {
      return false;
    }
  }

  return true;
}

/* ------------------------------------------------------------------ */
/* 访问路径读写                                                        */
/* ------------------------------------------------------------------ */

function segmentPrefix(prefix: readonly string[], target: readonly string[]) {
  if (prefix.length > target.length) {
    return false;
  }

  for (let index = 0; index < prefix.length; index++) {
    const left = prefix[index];
    const right = target[index];

    if (left !== right && left !== "[*]" && right !== "[*]") {
      return false;
    }
  }

  return true;
}

/**
 * 读取某访问路径的污点：精确键 + 段前缀（`a` 的污点流向 `a.b`）+ 动态下标记。
 *
 */
export function lookupPath(
  accessPath: string | null | undefined,
  state: ReadonlyMap<string, TaintInfo>
) {
  if (!accessPath) {
    return emptyInfo();
  }

  const targetSegments = accessPath.split(".");
  let result = emptyInfo();

  for (const [key, info] of state) {
    if (isCleanInfo(info)) {
      continue;
    }

    if (segmentPrefix(key.split("."), targetSegments)) {
      result = joinInfo(result, info);
    }
  }

  return result;
}

/**
 * 写入某访问路径；字段写入会把污点保守汇总到根（过近似）。
 *
 */
export function writePath(
  state: Map<string, TaintInfo>,
  accessPath: string | null | undefined,
  info: TaintInfo
) {
  if (!accessPath) {
    return;
  }

  state.set(accessPath, info);
  const segments = accessPath.split(".");

  if (segments.length > 1 && (info.sources.size > 0 || info.unknown)) {
    const root = segments[0];

    if (root) {
      state.set(root, joinInfo(state.get(root), info));
    }
  }
}

/**
 * 记录一个 source 并返回对应的污点值。
 *
 */
export function makeSource(
  pattern: string,
  accessPath: string | null,
  loc: t.SourceLocation | null | undefined,
  ctx: TaintFindingContext
) {
  const id = `src:${pattern}@${ctx.currentNodeId}#${accessPath ?? pattern}`;

  if (!ctx.sources.has(id)) {
    ctx.sources.set(id, {
      id,
      accessPath: accessPath ?? pattern,
      nodeId: ctx.currentNodeId,
      loc: loc ?? null,
    });
  }

  return asInfo({
    sources: new Set([id]),
    provenance: [
      {
        nodeId: ctx.currentNodeId,
        accessPath: accessPath ?? pattern,
        kind: "source",
      },
    ],
    unknown: false,
    sanitized: false,
  });
}

/**
 * 读取表达式访问路径的污点，并按 source 模式补充来源。
 *
 */
export function lookupRead(
  accessPath: string | null,
  name: string | null,
  state: ReadonlyMap<string, TaintInfo>,
  ctx: TaintFindingContext
) {
  let info = lookupPath(accessPath, state);
  const pattern = matchSourcePattern(ctx.spec, accessPath, name);

  if (pattern) {
    info = joinInfo(info, makeSource(pattern, accessPath, ctx.currentLoc, ctx));
  }

  return info;
}

/**
 * 归一化调用方提供的入口污点（`Map` 或普通对象）。
 *
 */
export function normalizeEntryState(
  value:
    | ReadonlyMap<string, TaintInfo>
    | Readonly<Record<string, TaintInfo>>
    | undefined
) {
  const state = new Map<string, TaintInfo>();

  if (value instanceof Map) {
    for (const [accessPath, info] of value) {
      if (info && info.sources instanceof Set) {
        state.set(accessPath, cloneInfo(info));
      }
    }

    return state;
  }

  if (value && !(value instanceof Map)) {
    // SAFETY: the normalized entry-state contract is exactly Map or a plain record.
    const record = value as Readonly<Record<string, TaintInfo>>;

    for (const accessPath of Object.keys(record)) {
      const info = record[accessPath];

      if (info && info.sources instanceof Set) {
        state.set(accessPath, cloneInfo(info));
      }
    }
  }

  return state;
}
