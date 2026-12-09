import { describe, expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import {
  NonNegativeInt,
  NoteId,
  PortSchema,
  PositiveInt,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

describe("TrimmedNonEmptyString", () => {
  const decode = Schema.decodeUnknownExit(TrimmedNonEmptyString);
  const encode = Schema.encodeUnknownExit(TrimmedNonEmptyString);

  it("trims edges and rejects whitespace-only values", () => {
    expect(decode("  title  ")).toEqual(Exit.succeed("title"));
    expect(Exit.isFailure(decode("   "))).toBe(true);
  });

  it("refuses to encode a whitespace-only value that would reach the wire empty", () => {
    expect(Exit.isFailure(encode("   "))).toBe(true);
  });
});

describe("entity ids", () => {
  const decode = Schema.decodeUnknownExit(NoteId);

  it("trims an id and rejects a blank one", () => {
    expect(decode(" note-1 ")).toEqual(Exit.succeed("note-1"));
    expect(Exit.isFailure(decode(""))).toBe(true);
    expect(Exit.isFailure(decode("  "))).toBe(true);
  });
});

describe("integer schemas", () => {
  const accepts = (schema: Schema.Codec<number>, value: number) =>
    Exit.isSuccess(Schema.decodeExit(schema)(value));

  it("bounds ports to the TCP range", () => {
    expect([0, 1, 65535, 65536, 80.5].map((value) => accepts(PortSchema, value))).toEqual([
      false,
      true,
      true,
      false,
      false,
    ]);
  });

  it("starts PositiveInt at 1 and NonNegativeInt at 0", () => {
    expect([-1, 0, 1].map((value) => accepts(PositiveInt, value))).toEqual([false, false, true]);
    expect([-1, 0, 1].map((value) => accepts(NonNegativeInt, value))).toEqual([false, true, true]);
  });
});
