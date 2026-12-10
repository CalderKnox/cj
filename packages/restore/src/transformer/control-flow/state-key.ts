type SwitchValue =
  | string
  | number
  | bigint
  | boolean
  | symbol
  | null
  | undefined;

/** 把 switch 比较值规范化为类型敏感的 Map key。 */
export function switchKey(value: SwitchValue) {
  if (value === null) {
    return "null";
  }

  switch (typeof value) {
    case "string": {
      return `s:${value}`;
    }

    case "boolean": {
      return `b:${value}`;
    }

    case "bigint": {
      return `i:${value}`;
    }

    case "number": {
      if (Number.isNaN(value)) {
        return null;
      }
      return `n:${value === 0 ? 0 : value}`;
    }

    default: {
      return null;
    }
  }
}
