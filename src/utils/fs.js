import fs from "node:fs";

/** 以 UTF-8 读取文本文件。 */
export function readTextFile(filePath) {
  return fs.readFileSync(filePath, "utf-8");
}

/** 以 UTF-8 写入文本文件。 */
export function writeTextFile(filePath, contents) {
  fs.writeFileSync(filePath, contents);
}
