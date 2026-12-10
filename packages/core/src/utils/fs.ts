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
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    throw new Error(`${filePath} is not valid UTF-8`, { cause: error });
  }
}

/**
 * 以 UTF-8 原子写入文本文件。
 *
 * 先写同目录临时文件再 rename，避免进程中断或磁盘错误留下半个输出文件
 * （审计证据尤其不能出现“文件存在但内容不完整”的状态）。
 *
 * @param {string} filePath
 * @param {string} contents
 * @returns {void}
 */
export function writeTextFile(filePath: string, contents: string) {
  const resolved = path.resolve(filePath);
  const temp = path.join(
    path.dirname(resolved),
    `.${path.basename(resolved)}.${process.pid}.${(tempSequence++).toString(36)}.tmp`
  );

  try {
    fs.writeFileSync(temp, contents);
    fs.renameSync(temp, resolved);
  } catch (error) {
    try {
      fs.unlinkSync(temp);
    } catch (cleanupError) {
      void cleanupError;
    }

    throw error;
  }
}

/**
 * 解析路径的真实身份（存在则 realpath；不存在则解析父目录）。
 *
 * @param {string} filePath
 * @returns {string}
 */
function canonicalPath(filePath: string) {
  const resolved = path.resolve(filePath);

  try {
    return fs.realpathSync(resolved);
  } catch (error) {
    void error;

    try {
      return path.join(
        fs.realpathSync(path.dirname(resolved)),
        path.basename(resolved)
      );
    } catch (parentError) {
      void parentError;

      return resolved;
    }
  }
}

type OptionalPath = string | null | undefined;

/**
 * 拒绝任何会覆盖输入 / 证据文件或彼此覆盖的写入路径。
 *
 * `cj in.js --audit in.js` 曾在输出被回退时把审计 JSON 写进源文件；路径
 * 冲突必须在任何写入之前失败，而不是依赖 fail-closed 的回退语义。
 *
 * @param {string} input 输入文件
 * @param {Array<string | undefined | null>} writes 将要写入的文件
 * @param {Array<string | undefined | null>} [reads] 会话读取的文件（trace / dynamic）
 * @returns {void}
 */
export function assertNoPathCollision(
  input: string,
  writes: readonly OptionalPath[],
  reads: readonly OptionalPath[] = []
) {
  const inputReal = canonicalPath(input);
  const protectedReads = reads
    .filter(
      (entry): entry is string => typeof entry === "string" && entry.length > 0
    )
    .map((entry) => ({ path: entry, real: canonicalPath(entry) }));
  const seen = new Map<string, string>();

  for (const write of writes) {
    if (typeof write !== "string" || write.length === 0) {
      continue;
    }

    const real = canonicalPath(write);

    if (real === inputReal) {
      throw new Error(
        `refusing to write ${write}: it is the input file (choose a different output or audit path)`
      );
    }

    const readMatch = protectedReads.find((entry) => entry.real === real);

    if (readMatch) {
      throw new Error(
        `refusing to write ${write}: it would overwrite the ${readMatch.path} input`
      );
    }

    const existing = seen.get(real);

    if (existing) {
      throw new Error(
        `refusing to write both ${existing} and ${write}: they resolve to the same file`
      );
    }

    seen.set(real, write);
  }
}
