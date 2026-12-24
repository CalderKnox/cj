import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

let tempSequence = 0;

/**
 * 以 UTF-8 读取文本文件。
 *
 * 使用 fatal 解码：非法字节序列必须显式失败，而不是静默替换为 U+FFFD
 * 后继续处理（那会把损坏的字面量当作合法输入并返回 exit 0）。
 *
 * @param {string} filePath
 * @returns {string}
 */
export function readTextFile(filePath: string) {
  const bytes = fs.readFileSync(filePath);

  try {
    return new TextDecoder("utf-8", {
      fatal: true,
      // Source identity includes a leading UTF-8 BOM; JSON evidence decoding
      // remains separate and may retain its own parser policy.
      ignoreBOM: true,
    }).decode(bytes);
  } catch (error) {
    throw new Error(`${filePath} is not valid UTF-8`, { cause: error });
  }
}

/**
 * 以 UTF-8 原子写入文本文件。
 *
 * 先写同目录临时文件并刷新到磁盘，再用 rename 替换目标，避免进程中断或
 * 磁盘错误留下半个输出文件（审计证据尤其不能出现“文件存在但内容不完整”
 * 的状态）。临时文件以 `wx` 独占创建，避免覆盖同名残留文件。
 *
 * @param {string} filePath
 * @param {string} contents
 * @returns {void}
 */
export function writeTextFile(filePath: string, contents: string) {
  const resolved = resolveWriteTarget(filePath);
  const tempPrefix = path.basename(resolved).slice(0, 32);
  const temp = path.join(
    path.dirname(resolved),
    `.${tempPrefix}.${process.pid}.${(tempSequence++).toString(36)}.${randomBytes(6).toString("hex")}.tmp`
  );
  const mode = existingFileMode(resolved);
  let handle: number | null = null;
  let created = false;

  try {
    handle = fs.openSync(temp, "wx", mode ?? 0o666);
    created = true;

    if (mode !== null) {
      fs.fchmodSync(handle, mode);
    }

    fs.writeFileSync(handle, contents, "utf8");
    fs.fsyncSync(handle);
    fs.closeSync(handle);
    handle = null;
    fs.renameSync(temp, resolved);
  } catch (error) {
    if (handle !== null) {
      try {
        fs.closeSync(handle);
      } catch (closeError) {
        void closeError;
      }
    }

    if (created) {
      try {
        fs.unlinkSync(temp);
      } catch (cleanupError) {
        void cleanupError;
      }
    }

    throw error;
  }
}

function existingFileMode(filePath: string) {
  try {
    return fs.statSync(filePath).mode & 0o777;
  } catch (error) {
    void error;

    return null;
  }
}

function isPathSeparator(character: string | undefined) {
  return character === path.sep || (path.sep === "\\" && character === "/");
}

function stripTrailingSeparators(filePath: string) {
  let end = filePath.length;

  while (end > 1 && isPathSeparator(filePath[end - 1])) {
    end -= 1;
  }

  return filePath.slice(0, end);
}

function absolutePath(filePath: string) {
  if (path.isAbsolute(filePath)) {
    return filePath;
  }

  return `${process.cwd()}${path.sep}${filePath}`;
}

/**
 * 解析路径的真实身份（存在则 realpath；不存在则解析最近的现存祖先目录，
 * 再拼回缺失的路径段，保证中间目录尚不存在时也能穿透上游符号链接）。
 * 使用 native realpath 并保留 `..`，避免 lexical 归一化把 `symlink/..`
 * 解析到错误目录。
 */
function canonicalPath(filePath: string) {
  const absolute = stripTrailingSeparators(absolutePath(filePath));
  const trailing: string[] = [];
  let current = absolute;

  while (true) {
    try {
      const real = fs.realpathSync.native(current);

      return trailing.length > 0 ? path.join(real, ...trailing) : real;
    } catch (error) {
      void error;

      const parent = path.dirname(current);

      if (parent === current) {
        return path.resolve(filePath);
      }

      trailing.unshift(path.basename(current));
      current = parent;
    }
  }
}

/**
 * 写入目标路径：解析父目录的真实路径后再接上文件名，使 `symlink/..`
 * 与操作系统 rename 的目标目录一致，同时不跟随最终组件的符号链接。
 */
function resolveWriteTarget(filePath: string) {
  const absolute = stripTrailingSeparators(absolutePath(filePath));
  const base = path.basename(absolute);
  const parent = path.dirname(absolute);

  if (base === "" || base === "." || base === "..") {
    return path.resolve(filePath);
  }

  try {
    const realParent = fs.realpathSync.native(parent);

    return path.join(realParent, base);
  } catch (error) {
    void error;

    return path.resolve(filePath);
  }
}

type OptionalPath = string | null | undefined;

interface PathIdentity {
  readonly real: string;
  readonly statKey: string | null;
  readonly folded: string;
  readonly caseInsensitive: boolean;
}

function pathIdentity(filePath: string) {
  const real = canonicalPath(filePath);
  let statKey: string | null = null;

  try {
    const stat = fs.statSync(real);
    statKey = `${stat.dev}:${stat.ino}`;
  } catch (error) {
    void error;
  }

  return {
    real,
    statKey,
    folded: real.normalize("NFC").toLowerCase(),
    caseInsensitive: isCaseInsensitiveFileSystem(real),
  };
}

function toggleCaseSegment(segment: string) {
  for (let index = 0; index < segment.length; index += 1) {
    const character = segment[index];

    if (!character) {
      continue;
    }

    const lower = character.toLowerCase();
    const upper = character.toUpperCase();

    if (
      lower === upper ||
      lower.length !== character.length ||
      upper.length !== character.length
    ) {
      continue;
    }

    const toggled = character === lower ? upper : lower;

    return `${segment.slice(0, index)}${toggled}${segment.slice(index + 1)}`;
  }

  return segment;
}

function existingAnchor(filePath: string) {
  let current = filePath;

  while (true) {
    try {
      fs.statSync(current);

      return current;
    } catch (error) {
      void error;

      const parent = path.dirname(current);

      if (parent === current) {
        return current;
      }

      current = parent;
    }
  }
}

/**
 * 探测路径所在文件系统是否大小写不敏感。
 *
 * 通过逐级翻转现存祖先路径中带字母路径段的大小写并比较 dev / ino 判定；
 * 跳过不改变大小写或会改变路径长度的映射，无法确认时按大小写不敏感处理
 * （fail-closed，只可能多拒绝，不会漏拒绝）。
 */
function isCaseInsensitiveFileSystem(filePath: string) {
  let current = existingAnchor(filePath);
  let probed = false;

  while (true) {
    const base = path.basename(current);
    const toggled = toggleCaseSegment(base);

    if (toggled !== base) {
      probed = true;

      const alternate = path.join(path.dirname(current), toggled);

      try {
        const originalStat = fs.statSync(current);

        try {
          const alternateStat = fs.statSync(alternate);

          return (
            originalStat.dev === alternateStat.dev &&
            originalStat.ino === alternateStat.ino
          );
        } catch (error) {
          const code =
            typeof error === "object" && error !== null && "code" in error
              ? error.code
              : null;

          if (code !== "ENOENT" && code !== "ENOTDIR") {
            return true;
          }
        }
      } catch (error) {
        void error;

        return true;
      }
    }

    const parent = path.dirname(current);

    if (parent === current) {
      return !probed;
    }

    current = parent;
  }
}

function identitiesCollide(left: PathIdentity, right: PathIdentity) {
  if (left.real === right.real) {
    return true;
  }

  if (
    left.statKey !== null &&
    right.statKey !== null &&
    left.statKey === right.statKey
  ) {
    return true;
  }

  return (
    (left.caseInsensitive || right.caseInsensitive) &&
    left.folded === right.folded
  );
}

/**
 * 拒绝任何会覆盖输入 / 证据文件或彼此覆盖的写入路径。
 *
 * `cj in.js --audit in.js` 曾在输出被回退时把审计 JSON 写进源文件；路径
 * 冲突必须在任何写入之前失败，而不是依赖 fail-closed 的回退语义。
 *
 * @param {string} input - 输入文件
 * @param {Array<string | undefined | null>} writes - 将要写入的文件
 * @param {Array<string | undefined | null>} [reads] - 会话读取的文件（trace / dynamic）
 * @returns {void}
 */
export function assertNoPathCollision(
  input: string,
  writes: readonly OptionalPath[],
  reads: readonly OptionalPath[] = []
) {
  const inputIdentity = pathIdentity(input);
  const protectedReads = reads
    .filter(
      (entry): entry is string => typeof entry === "string" && entry.length > 0
    )
    .map((entry) => ({ path: entry, identity: pathIdentity(entry) }));
  const seen: { path: string; identity: PathIdentity }[] = [];

  for (const write of writes) {
    if (typeof write !== "string" || write.length === 0) {
      continue;
    }

    const identity = pathIdentity(write);

    if (identitiesCollide(identity, inputIdentity)) {
      throw new Error(
        `refusing to write ${write}: it is the input file (choose a different output or audit path)`
      );
    }

    const readMatch = protectedReads.find((entry) =>
      identitiesCollide(identity, entry.identity)
    );

    if (readMatch) {
      throw new Error(
        `refusing to write ${write}: it would overwrite the ${readMatch.path} input`
      );
    }

    const existing = seen.find((entry) =>
      identitiesCollide(identity, entry.identity)
    );

    if (existing) {
      throw new Error(
        `refusing to write both ${existing.path} and ${write}: they resolve to the same file`
      );
    }

    seen.push({ path: write, identity });
  }
}
