import type { JsonValue } from "./redis";

/**
 * Checks that a parsed value holds only JSON-safe data. It walks the value with
 * an explicit stack, so neither deep nesting nor a huge array can overflow.
 */
export function isJsonValue(value: unknown): value is JsonValue {
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === null || typeof current === "string" || typeof current === "boolean") {
      continue;
    }
    if (typeof current === "number") {
      if (!Number.isFinite(current)) return false;
      continue;
    }
    if (typeof current === "object") {
      // Push one at a time: spreading a large array into push() throws RangeError.
      for (const entry of Object.values(current)) {
        pending.push(entry);
      }
      continue;
    }
    return false;
  }
  return true;
}
