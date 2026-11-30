import { Result, isTrap } from "@kw4r3n/triad-core";
import type { JsonError } from "./types.ts";

export const Json = {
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
