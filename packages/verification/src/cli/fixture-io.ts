/** 分别收集 CLI 的标准输出与错误输出。 */
export function makeIo() {
  const stdout: string[] = [];
  const stderr: string[] = [];

  return {
    stdout: { write: (chunk: string) => stdout.push(chunk) },
    stderr: { write: (chunk: string) => stderr.push(chunk) },
    stdoutText: () => stdout.join(""),
    stderrText: () => stderr.join(""),
  };
}
