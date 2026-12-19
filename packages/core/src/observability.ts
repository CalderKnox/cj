/* oxlint-disable landmines/no-explicit-return-types, anti-slop/no-unknown-parameters, jsdoc-js/require-jsdoc -- observability boundary accepts arbitrary diagnostic fields and pins explicit sink contracts */
/**
 * Optional, default-off, redacted and deterministically sorted event/metrics
 * sink. The sink never writes anything by itself; callers decide when and
 * where to persist `render()` output.
 */

import {
  CjError,
  sanitizeJsonValue,
  sanitizeText,
  stableJsonStringify,
} from "./errors.js";
import type { SafeJsonObject, SafeJsonValue } from "./errors.js";

/** Version of one event sink record. */
export const EVENT_SINK_SCHEMA_VERSION = 1;

const DEFAULT_MAX_EVENTS = 1024;
const EVENT_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]*$/u;

/** One deterministically sorted event record. */
export interface CjEvent {
  readonly schemaVersion: typeof EVENT_SINK_SCHEMA_VERSION;
  readonly event: string;
  readonly fields: SafeJsonObject;
}

/** Options for {@link createEventSink}. */
export interface EventSinkOptions {
  readonly enabled?: boolean;
  readonly maxEvents?: number;
}

/** Event/metrics sink contract. Disabled sinks are a no-op by default. */
export interface EventSink {
  readonly enabled: boolean;
  readonly size: number;
  readonly dropped: number;
  emit: (event: string, fields?: SafeJsonObject) => void;
  emitMetric: (name: string, value: number, labels?: SafeJsonObject) => void;
  render: () => string;
  clear: () => void;
}

function normalizeMaxEvents(value: number | undefined) {
  return value !== undefined && Number.isInteger(value) && value > 0
    ? value
    : DEFAULT_MAX_EVENTS;
}

function safeString(value: unknown) {
  try {
    return String(value);
  } catch {
    return "[Unsupported]";
  }
}

function toFieldsObject(value: SafeJsonObject | undefined) {
  let sanitized: SafeJsonValue;

  try {
    sanitized = sanitizeJsonValue(value ?? {}, { redact: true });
  } catch {
    sanitized = "[Unsupported]";
  }

  if (
    sanitized !== null &&
    typeof sanitized === "object" &&
    !Array.isArray(sanitized)
  ) {
    // SAFETY: sanitizeJsonValue() only returns primitives, arrays, or plain objects.
    return sanitized as SafeJsonObject;
  }

  return { value: sanitized } satisfies SafeJsonObject;
}

function assertEventName(event: string) {
  if (
    typeof event !== "string" ||
    event.length === 0 ||
    event.length > 128 ||
    !EVENT_NAME_PATTERN.test(event)
  ) {
    const safeEvent = sanitizeText(safeString(event), { maxLength: 128 });

    throw new CjError(
      "CJ_OBSERVABILITY_INVALID",
      `invalid event name: ${safeEvent}`,
      {
        details: { event: safeEvent },
      }
    );
  }
}

/** Create a sink. Defaults to disabled so no events are collected or written. */
export function createEventSink(options: EventSinkOptions = {}): EventSink {
  const enabled = options.enabled === true;
  const maxEvents = normalizeMaxEvents(options.maxEvents);
  let records: CjEvent[] = [];
  let dropped = 0;

  const sink: EventSink = {
    get enabled() {
      return enabled;
    },
    get size() {
      return records.length;
    },
    get dropped() {
      return dropped;
    },
    emit(event, fields) {
      if (!enabled) {
        return;
      }

      assertEventName(event);

      if (records.length >= maxEvents) {
        dropped += 1;
        return;
      }

      records.push(
        Object.freeze({
          schemaVersion: EVENT_SINK_SCHEMA_VERSION,
          event,
          fields: toFieldsObject(fields),
        })
      );
    },
    emitMetric(name, value, labels) {
      if (!enabled) {
        return;
      }

      if (typeof name !== "string" || name.length === 0 || name.length > 128) {
        throw new CjError(
          "CJ_OBSERVABILITY_INVALID",
          "metric name must be a non-empty string",
          {
            details: {
              name: sanitizeText(safeString(name), { maxLength: 128 }),
            },
          }
        );
      }

      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new CjError(
          "CJ_OBSERVABILITY_INVALID",
          "metric value must be a finite number",
          { details: { name, value: safeString(value) } }
        );
      }

      sink.emit("metric", {
        labels: toFieldsObject(labels ?? {}),
        name,
        value,
      });
    },
    render() {
      if (!enabled || records.length === 0) {
        return "";
      }

      const lines = records
        .map((record) => stableJsonStringify(record))
        .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));

      return `${lines.join("\n")}\n`;
    },
    clear() {
      records = [];
      dropped = 0;
    },
  };

  return sink;
}
