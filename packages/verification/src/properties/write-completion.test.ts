/* oxlint-disable anti-slop/no-unknown-parameters, landmines/no-explicit-return-types -- the writer fixture intentionally models arbitrary stream write signatures and event payloads */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { runCli } from "cj/cli.js";
import { describe, it } from "vitest";

import {
  PROPERTY_SEEDS,
  renderWriteCompletionCase,
  writeCompletionArbitrary,
} from "./generators.js";
import type { RenderedWriteCase, WriteCompletionCase } from "./generators.js";
import {
  PropertyBudgetExceededError,
  propertyRequire,
  runProperty,
} from "./harness.js";
import type { PropertyExecutionContext } from "./harness.js";

type StreamErrorCallback = (error?: Error | null) => void;
type CompletionProtocol = "sync" | "promise" | "callback";
type WriteResult = boolean | undefined | Promise<void>;

interface TestEventOutput {
  completion?: CompletionProtocol;
  write: (chunk: string, second?: unknown, third?: unknown) => WriteResult;
  once: (event: string, listener: (error: Error) => void) => void;
  removeListener: (event: string, listener: (error: Error) => void) => void;
}

interface WriterHarness {
  readonly output: TestEventOutput;
  readonly events: string[];
  readonly chunks: string[];
  readonly auditDuringWrite: (string | null)[];
  readonly abort: (error: Error) => void;
}

function asErrorCallback(value: unknown): StreamErrorCallback | null {
  if (typeof value !== "function") {
    return null;
  }

  // SAFETY: the typeof guard above proves the value is callable; stream callbacks accept one optional error argument.
  return value as StreamErrorCallback;
}

function callbackFromArgs(
  arity: RenderedWriteCase["arity"],
  args: readonly unknown[]
) {
  switch (arity) {
    case "one": {
      return null;
    }
    case "two": {
      return asErrorCallback(args[1]);
    }
    case "three": {
      return asErrorCallback(args[2]);
    }
    case "rest": {
      for (let index = args.length - 1; index >= 0; index--) {
        const callback = asErrorCallback(args[index]);

        if (callback !== null) {
          return callback;
        }
      }
      return null;
    }
    default: {
      throw new Error(`unhandled arity: ${String(arity)}`);
    }
  }
}

function createWriter(
  rendered: RenderedWriteCase,
  auditPath: string | null
): WriterHarness {
  const events: string[] = [];
  const chunks: string[] = [];
  const auditDuringWrite: (string | null)[] = [];
  const listeners = new Map<string, (error: Error) => void>();
  const failure = new Error("write failure");
  const schedule = (task: () => void) => {
    switch (rendered.timing) {
      case "sync": {
        task();
        break;
      }
      case "microtask": {
        queueMicrotask(task);
        break;
      }
      case "timer": {
        setTimeout(task, 1);
        break;
      }
      default: {
        throw new Error(`unhandled timing: ${String(rendered.timing)}`);
      }
    }
  };
  const handleWrite = (args: readonly unknown[]) => {
    const chunk = typeof args[0] === "string" ? args[0] : "";

    events.push("write");
    chunks.push(chunk);

    if (auditPath !== null) {
      auditDuringWrite.push(
        fs.existsSync(auditPath) ? fs.readFileSync(auditPath, "utf8") : null
      );
    }

    if (rendered.outcome === "throw") {
      events.push("throw");
      throw failure;
    }

    if (rendered.writerKind === "event-error") {
      schedule(() => {
        events.push("complete:error");
        listeners.get("error")?.(failure);
      });
      return rendered.returnValue;
    }

    if (rendered.writerKind === "promise") {
      // oxlint-disable-next-line promise/avoid-new -- fixture models an async writer promise
      return new Promise<void>((resolve, reject) => {
        schedule(() => {
          if (rendered.outcome === "reject") {
            events.push("complete:error");
            reject(failure);
          } else {
            events.push("complete:success");
            resolve();
          }
        });
      });
    }

    if (rendered.writerKind === "callback") {
      const callback = callbackFromArgs(rendered.arity, args);

      if (callback === null) {
        throw new Error(
          `fixture expected trailing callback for arity ${rendered.arity}`
        );
      }

      schedule(() => {
        if (rendered.outcome === "callback-error") {
          events.push("complete:error");
          return callback(failure);
        }

        events.push("complete:success");
        return callback(null);
      });
      return rendered.returnValue;
    }

    events.push("complete:success");
    return rendered.returnValue;
  };
  const write: TestEventOutput["write"] = (() => {
    switch (rendered.arity) {
      case "one": {
        return function writeOne(chunk: string) {
          return handleWrite([chunk]);
        };
      }
      case "two": {
        return function writeTwo(chunk: string, second?: unknown) {
          return handleWrite([chunk, second]);
        };
      }
      case "three": {
        return function writeThree(
          chunk: string,
          second?: unknown,
          third?: unknown
        ) {
          return handleWrite([chunk, second, third]);
        };
      }
      case "rest": {
        return function writeRest(...args: unknown[]) {
          return handleWrite(args);
        };
      }
      default: {
        throw new Error(`unhandled arity: ${String(rendered.arity)}`);
      }
    }
  })();
  const output: TestEventOutput = {
    ...(rendered.protocol === undefined
      ? {}
      : { completion: rendered.protocol }),
    write,
    once(event, listener) {
      listeners.set(event, listener);
    },
    removeListener(event, listener) {
      if (listeners.get(event) === listener) {
        listeners.delete(event);
      }
    },
  };

  const abort = (error: Error) => {
    const listener = listeners.get("error");

    if (listener) {
      listeners.delete("error");
      listener(error);
    }
  };

  return { output, events, chunks, auditDuringWrite, abort };
}

function waitForSettlement(promise: Promise<unknown>, timeoutMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // oxlint-disable-next-line promise/avoid-new -- bounded cleanup grace after aborting a hung writer
  const grace = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });

  return Promise.race([promise.catch(() => {}), grace]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}

async function checkWriteCompletionCase(
  input: WriteCompletionCase,
  context: PropertyExecutionContext
) {
  const rendered = renderWriteCompletionCase(input);
  const guardMs = Math.max(
    1,
    Math.min(
      context.sampleTimeoutMs - 1,
      Math.floor(context.sampleTimeoutMs * 0.8)
    )
  );
  let root: string | null = null;
  let guardTimer: ReturnType<typeof setTimeout> | undefined;
  let resultPromise: Promise<number> | null = null;
  let settled = false;
  let hasPendingWork = false;

  try {
    root = rendered.withAudit
      ? fs.mkdtempSync(path.join(os.tmpdir(), "cj-property-write-"))
      : null;
    const auditPath = root === null ? null : path.join(root, "audit.json");
    const inputPath = root === null ? null : path.join(root, "input.js");

    if (root !== null && inputPath !== null && auditPath !== null) {
      fs.writeFileSync(inputPath, "var a = 1;", "utf8");

      if (rendered.preexistingAudit) {
        fs.writeFileSync(auditPath, "previous-audit", "utf8");
      }
    }

    const writer = createWriter(rendered, auditPath);
    const stderrChunks: string[] = [];
    const stderr = {
      write(chunk: string) {
        stderrChunks.push(chunk);
        return true;
      },
    };
    const initialAudit = rendered.preexistingAudit ? "previous-audit" : null;
    const expectsError = rendered.outcome !== "success";
    const argv =
      inputPath !== null && auditPath !== null
        ? [inputPath, "--rebuild", "--audit", auditPath]
        : ["--help"];
    let timedOut = false;
    // oxlint-disable-next-line promise/avoid-new -- guard timer bounds a hung writer without hiding it
    const guard = new Promise<never>((_resolve, reject) => {
      guardTimer = setTimeout(() => {
        timedOut = true;
        const timeoutError = new PropertyBudgetExceededError(
          "write-completion",
          guardMs,
          input
        );

        writer.abort(timeoutError);
        reject(timeoutError);
      }, guardMs);
    });
    const result = runCli(argv, {
      stdout: writer.output,
      stderr,
    }).then((code) => {
      writer.events.push(`resolved:${String(code)}`);
      return code;
    });

    resultPromise = result;
    hasPendingWork = true;
    void result
      .then(() => {
        settled = true;
      })
      .catch(() => {
        settled = true;
      });
    let code: number;

    try {
      code = await Promise.race([result, guard]);
    } catch (error) {
      if (timedOut && !settled) {
        await waitForSettlement(result, 1_000);
      }
      throw error;
    }

    const label = `${JSON.stringify(input)}\nrendered=${JSON.stringify(rendered)}\nevents=${JSON.stringify(writer.events)}\nstderr=${stderrChunks.join("")}`;

    propertyRequire(
      code === (expectsError ? 1 : 0),
      `exit code mismatch for ${label}`
    );
    propertyRequire(
      writer.chunks.length > 0 && writer.chunks.join("").length > 0,
      `writer never received output: ${label}`
    );

    if (expectsError) {
      propertyRequire(
        stderrChunks.join("").length > 0,
        `failed write must report stderr: ${label}`
      );
    } else {
      propertyRequire(
        stderrChunks.join("").length === 0,
        `successful write must not report stderr: ${label}`
      );
    }

    const resolvedIndex = writer.events.findIndex((event) =>
      event.startsWith("resolved:")
    );

    if (rendered.outcome === "throw") {
      const throwIndex = writer.events.indexOf("throw");

      propertyRequire(
        throwIndex >= 0 && resolvedIndex > throwIndex,
        `runCli did not observe the synchronous throw before resolving: ${label}`
      );
    } else {
      const completionEvent = expectsError
        ? "complete:error"
        : "complete:success";
      const completionIndex = writer.events.indexOf(completionEvent);

      propertyRequire(
        completionIndex >= 0 && resolvedIndex > completionIndex,
        `runCli resolved before actual write completion: ${label}`
      );
    }

    if (root !== null && auditPath !== null) {
      propertyRequire(
        writer.auditDuringWrite.length > 0,
        `audit observation missing during write: ${label}`
      );

      for (const observed of writer.auditDuringWrite) {
        propertyRequire(
          observed === initialAudit,
          `audit changed before write completion: observed ${JSON.stringify(observed)}, expected ${JSON.stringify(initialAudit)}: ${label}`
        );
      }

      if (expectsError) {
        const finalAudit = fs.existsSync(auditPath)
          ? fs.readFileSync(auditPath, "utf8")
          : null;

        propertyRequire(
          finalAudit === initialAudit,
          `failed write must not publish success audit: final ${JSON.stringify(finalAudit)}, expected ${JSON.stringify(initialAudit)}: ${label}`
        );
      } else {
        propertyRequire(
          fs.existsSync(auditPath),
          `successful write must publish audit: ${label}`
        );
        const published: unknown = JSON.parse(
          fs.readFileSync(auditPath, "utf8")
        );

        propertyRequire(
          typeof published === "object" &&
            published !== null &&
            Reflect.get(published, "status") === "verified",
          `published audit must be verified: ${label} got ${JSON.stringify(published)}`
        );
      }
    }
  } finally {
    if (guardTimer !== undefined) {
      clearTimeout(guardTimer);
    }

    const cleanupRoot = root;

    if (cleanupRoot !== null) {
      if (hasPendingWork && !settled && resultPromise !== null) {
        const cleanup = () => {
          fs.rmSync(cleanupRoot, { recursive: true, force: true });
        };

        void resultPromise.finally(cleanup).catch(() => {});
      } else {
        fs.rmSync(cleanupRoot, { recursive: true, force: true });
      }
    }
  }
}

describe("property: write completion by protocol", () => {
  it("matches exit code and audit publication to actual write completion", async () => {
    await runProperty({
      name: "write-completion",
      seed: PROPERTY_SEEDS.writeCompletion,
      arbitrary: writeCompletionArbitrary,
      sampleTimeoutMs: 4_000,
      totalBudgetMs: 120_000,
      predicate: checkWriteCompletionCase,
    });
  }, 180_000);
});
