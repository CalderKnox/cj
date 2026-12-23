import type { CliOutput } from "./model.js";

/**
 * CLI 写入完成协议与错误边界：Node Writable 保留原生回调结算，自定义 writer
 * 通过 CliOutput.completion 显式选择同步返回、Promise 或尾参数回调；未声明
 * 协议的 writer 保留旧启发式分派。
 */

type StreamErrorListener = (error: Error | null) => void;
type StreamWriteResult = undefined | boolean | PromiseLike<void>;

interface EventStream extends CliOutput {
  write: (
    chunk: string,
    encodingOrCallback?: undefined | StreamErrorListener,
    callback?: StreamErrorListener
  ) => StreamWriteResult;
  once: (event: string, listener: StreamErrorListener) => void;
  removeListener?: (event: string, listener: StreamErrorListener) => void;
  off?: (event: string, listener: StreamErrorListener) => void;
  writableFinished?: boolean;
  _writableState?: unknown;
}

/**
 * 把 catch 边界上的未知错误值归一化为可读消息。
 *
 * @param {unknown} error - 捕获到的错误值
 * @returns {string} 错误消息
 */
// SAFETY: catch clauses expose unknown by design; this normalizer narrows it.
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- catch clauses expose unknown by design
export function errorMessage(error: unknown) {
  if (error instanceof Error) {
    return error.message;
  }

  if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof error.message === "string"
  ) {
    return error.message;
  }
  return String(error);
}

function isPromiseLike<T>(value: T): value is T & PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof Reflect.get(value, "then") === "function"
  );
}

// SAFETY: EventEmitter-like outputs expose once plus removeListener/off; the
// optional checks below verify the shape before any cast-derived use.
function asEventStream(output: CliOutput) {
  // SAFETY: Partial<EventStream> only makes the stream hooks optional; the
  // following checks reject every shape that does not provide them.
  const candidate = output as Partial<EventStream>;

  if (
    typeof candidate.once === "function" &&
    (typeof candidate.removeListener === "function" ||
      typeof candidate.off === "function")
  ) {
    // SAFETY: once and removeListener/off were verified above; write comes
    // from CliOutput and accepts injected chunks.
    return candidate as EventStream;
  }
  return null;
}

function isNodeWritable(stream: EventStream) {
  return (
    stream._writableState !== undefined ||
    typeof stream.writableFinished === "boolean"
  );
}

function removeErrorListener(
  stream: EventStream,
  listener: StreamErrorListener
) {
  if (stream.removeListener) {
    stream.removeListener("error", listener);
  } else if (stream.off) {
    stream.off("error", listener);
  }
}

function toError(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- stream errors cross an untyped event boundary
  error: unknown
) {
  return error instanceof Error ? error : new Error(errorMessage(error));
}

async function settleStreamPromise(
  result: PromiseLike<unknown>,
  finish: (error?: Error | null) => void
) {
  try {
    await Promise.resolve(result);
    finish();
  } catch (error) {
    finish(toError(error));
  }
}

function usesTerminalCallback(stream: EventStream) {
  try {
    const source = Function.prototype.toString.call(stream.write);
    const close = source.indexOf(")");
    const header = close === -1 ? source : source.slice(0, close);

    return (
      header.includes("...") ||
      (stream.write.length === 0 && /\barguments\b/u.test(source))
    );
  } catch {
    return false;
  }
}

function writeWithSettlement(stream: EventStream, text: string) {
  // oxlint-disable-next-line promise/avoid-new -- stream completion is bridged from Node events/callbacks into a promise
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onError = (error: Error | null) => {
      finish(error ?? new Error("stream error"));
    };
    const finish = (error?: Error | null, keepListener = false) => {
      if (settled) {
        return;
      }

      settled = true;
      if (keepListener) {
        setImmediate(() => {
          removeErrorListener(stream, onError);
        });
      } else {
        removeErrorListener(stream, onError);
      }

      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };

    stream.once("error", onError);
    const callback = (error?: Error | null) =>
      finish(error ?? null, Boolean(error));

    try {
      let waitForCallback = true;
      let result: StreamWriteResult;

      if (isNodeWritable(stream)) {
        result = stream.write(text, callback);
      } else if (stream.write.length >= 3) {
        result = stream.write(text, undefined, callback);
      } else if (stream.write.length === 2) {
        result = stream.write(text, callback);
      } else {
        result = stream.write(text, callback, callback);
        waitForCallback = usesTerminalCallback(stream);
      }
      if (isPromiseLike(result)) {
        void settleStreamPromise(result, finish);
      } else if (!waitForCallback) {
        setImmediate(() => finish());
      }
    } catch (error) {
      finish(toError(error));
    }
  });
}

type CliCompletion = NonNullable<CliOutput["completion"]>;

type WritableCall = (
  chunk: string,
  encodingOrCallback?: undefined | StreamErrorListener,
  callback?: StreamErrorListener
) => StreamWriteResult;

function writeWithExplicitCompletion(
  output: CliOutput,
  stream: EventStream | null,
  text: string,
  completion: CliCompletion
) {
  // oxlint-disable-next-line promise/avoid-new -- completion protocols bridge callbacks, events, and promises into one settlement
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onError = (error: Error | null) => {
      finish(error ?? new Error("stream error"));
    };
    const finish = (error?: Error | null, keepListener = false) => {
      if (settled) {
        return;
      }

      settled = true;
      if (stream) {
        if (keepListener) {
          setImmediate(() => {
            removeErrorListener(stream, onError);
          });
        } else {
          removeErrorListener(stream, onError);
        }
      }

      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };

    stream?.once("error", onError);

    try {
      if (completion === "sync") {
        output.write(text);
        finish();
        return;
      }
      if (completion === "promise") {
        const result = output.write(text);

        if (!isPromiseLike(result)) {
          finish(
            new Error("promise completion writer did not return a Promise")
          );
          return;
        }
        void settleStreamPromise(result, finish);
        return;
      }

      // SAFETY: explicit callback completion writers receive callback
      // arguments even though CliOutput.write declares only the chunk.
      const write = output.write as WritableCall;
      const callback = (error?: Error | null) =>
        finish(error ?? null, Boolean(error));
      let result: StreamWriteResult;

      if (write.length >= 3) {
        result = write(text, undefined, callback);
      } else if (write.length === 2) {
        result = write(text, callback);
      } else {
        result = write(text, callback, callback);
      }
      if (isPromiseLike(result)) {
        void Promise.resolve(result).catch((error) => {
          finish(toError(error));
        });
      }
    } catch (error) {
      finish(toError(error));
    }
  });
}

/**
 * 写入一个输出块，并按 Node Writable、显式完成协议或旧启发式分派等待完成。
 *
 * @param {object} output - 注入或进程输出
 * @param {string} text - 待写入文本
 * @returns {Promise<void>} 写入完成或失败
 */
export async function writeChunk(output: CliOutput, text: string) {
  if (text.length === 0) {
    return;
  }

  const stream = asEventStream(output);

  if (stream && isNodeWritable(stream)) {
    await writeWithSettlement(stream, text);
    return;
  }
  if (output.completion) {
    await writeWithExplicitCompletion(output, stream, text, output.completion);
    return;
  }
  if (!stream) {
    const result = output.write(text);

    if (isPromiseLike(result)) {
      await Promise.resolve(result);
    }

    return;
  }
  await writeWithSettlement(stream, text);
}
