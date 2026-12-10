/**
 * 纯数据 evidence 辅助函数。
 *
 * `evidence` 只能包含可 JSON 序列化的字段：这里不接触 AST / NodePath，
 * 只做键编码、丢弃 undefined 与 case 摘要。
 */

interface BindingLike {
  kind?: string | null;
  identifier?: {
    name?: string | null;
    start?: number | null;
  } | null;
}

interface ParsedJumpCase {
  kind: "jump";
  target: string;
}

interface ParsedBranchCase {
  kind: "branch";
  consequent: { target: string };
  alternate: { target: string };
}

interface ParsedTerminalCase {
  kind: "terminal";
}

/** 归一化后的 case 表：按稳定 key 索引，并记录是否存在 default 分支。 */
export interface ParsedCases {
  list: Map<string, ParsedJumpCase | ParsedBranchCase | ParsedTerminalCase>;
  hasDefault: boolean;
}

/** case 表的纯 JSON 摘要，保持稳定顺序以便证据比较。 */
export interface SerializedCase {
  key: string;
  kind: "jump" | "branch" | "terminal";
  targets: string[];
}

/** 可序列化为 JSON 的证据值类型。 */
export type EvidenceValue =
  | string
  | number
  | boolean
  | null
  | EvidenceValue[]
  | { [key: string]: EvidenceValue };

/** 把绑定对象编码为稳定的纯文本键。 */
export function bindingKey(binding: BindingLike | null | undefined) {
  const identifier = binding?.identifier;

  return `${binding?.kind ?? "unknown"}:${identifier?.name ?? "?"}:${
    identifier?.start ?? "?"
  }`;
}

/** 把归一化 case 表序列化为纯 JSON（保持稳定顺序）。 */
export function serializeCases(cases: ParsedCases) {
  const list: SerializedCase[] = [];

  for (const [key, parsed] of cases.list) {
    if (parsed.kind === "jump") {
      list.push({ key, kind: "jump", targets: [parsed.target] });
    } else if (parsed.kind === "branch") {
      list.push({
        key,
        kind: "branch",
        targets: [parsed.consequent.target, parsed.alternate.target],
      });
    } else {
      list.push({ key, kind: "terminal", targets: [] });
    }
  }

  return list;
}

/** 移除对象中的 null / undefined 字段，生成紧凑证据。 */
export function compact(object: Readonly<Record<string, EvidenceValue>>) {
  const result: Record<string, EvidenceValue> = {};

  for (const [key, value] of Object.entries(object)) {
    if (value !== undefined) {
      result[key] = value;
    }
  }

  return result;
}
