import { Result, isTrap } from "@kw4r3n/triad-core";
import type { JsonError } from "./types.ts";

/** `[managed]` Pure validated JSON helpers; use instead of banned `JSON.parse` (`E5001`) and `as` casts (`E1005`). */
export const Json = {
  /** Parses JSON text to `unknown` (narrow it afterwards); returns `Result.err` instead of throwing. */
  parse(s: string): Result<unknown, JsonError> {
    try {
      return Result.ok(JSON.parse(s));
    } catch (e) {
      return Result.err({
        code: e instanceof Error ? e.name : "SyntaxError",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  },

  /** Serializes to JSON text; returns `Result.err` for non-serializable values. */
  stringify(value: unknown, space?: number): Result<string, JsonError> {
    try {
      const text = JSON.stringify(value, undefined, space);
      if (text === undefined) {
        return Result.err({
          code: "TypeError",
          message: "Value is not JSON-serializable",
        });
      }
      return Result.ok(text);
    } catch (e) {
      if (isTrap(e)) throw e;
      return Result.err({
        code: e instanceof Error ? e.name : "TypeError",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  },
};
