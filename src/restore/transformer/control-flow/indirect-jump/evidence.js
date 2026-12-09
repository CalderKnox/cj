/**
 * 纯数据 evidence 辅助函数。
 *
 * `evidence` 只能包含可 JSON 序列化的字段：这里不接触 AST / NodePath，
 * 只做键编码、丢弃 undefined 与 case 摘要。
 */

export function bindingKey(binding) {
  const identifier = binding?.identifier;

  return `${binding?.kind ?? "unknown"}:${identifier?.name ?? "?"}:${
    identifier?.start ?? "?"
  }`;
}

/** 把归一化 case 表序列化为纯 JSON（保持稳定顺序）。 */
export function serializeCases(cases) {
  const list = [];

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
export function compact(object) {
  const result = {};

  for (const [key, value] of Object.entries(object)) {
    if (value !== undefined) {
      result[key] = value;
    }
  }

  return result;
}
