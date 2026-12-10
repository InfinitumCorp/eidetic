// © Infinitum Corporation®. All rights reserved.

import { describe, expect, it } from "vitest";
import {
  bytesField,
  encodeBytesField,
  encodeMessageField,
  encodeStringField,
  encodeVarint,
  encodeVarintField,
  packBytes,
  readFields,
  readVarint,
  textField,
  varintField,
} from "./protobuf.js";

describe("protobuf wire reader", () => {
  it("round-trips varints up to 2^32 - 1", () => {
    for (const value of [0, 1, 127, 128, 300, 2 ** 21, 0xffff_ffff]) {
      const bytes = Uint8Array.from(encodeVarint(value));
      expect(readVarint(bytes, 0)).toEqual({ value, offset: bytes.length });
    }
  });

  it("refuses varints out of range when encoding", () => {
    expect(() => encodeVarint(-1)).toThrow(/out of range/);
    expect(() => encodeVarint(1.5)).toThrow(/out of range/);
    expect(() => encodeVarint(2 ** 32)).toThrow(/out of range/);
  });

  it("refuses truncated and overlong varints", () => {
    expect(() => readVarint(Uint8Array.from([0x80, 0x80]), 0)).toThrow(/truncated/);
    expect(() => readVarint(Uint8Array.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01]), 0)).toThrow(/too long/);
  });

  it("reads nested messages, strings and varints", () => {
    const inner = [...encodeStringField(1, "RU"), ...encodeVarintField(3, 1)];
    const bytes = packBytes([encodeMessageField(1, inner), encodeBytesField(2, Uint8Array.from([1, 2, 3]))]);
    const fields = readFields(bytes);
    const nested = readFields(bytesField(fields, 1)[0]!);
    expect(textField(nested, 1)).toBe("RU");
    expect(varintField(nested, 3)).toBe(1);
    expect([...bytesField(fields, 2)[0]!]).toEqual([1, 2, 3]);
    expect(textField(fields, 9)).toBe("");
    expect(varintField(fields, 9)).toBeUndefined();
  });

  it("skips fixed32 and fixed64 fields and refuses truncated ones", () => {
    const fixed32 = [(4 << 3) | 5, 1, 2, 3, 4];
    const fixed64 = [(5 << 3) | 1, 1, 2, 3, 4, 5, 6, 7, 8];
    const fields = readFields(packBytes([fixed32, fixed64, encodeVarintField(6, 9)]));
    expect(fields).toEqual([{ field: 6, wire: 0, value: 9 }]);
    expect(() => readFields(Uint8Array.from([(4 << 3) | 5, 1, 2]))).toThrow(/fixed32 field is truncated/);
    expect(() => readFields(Uint8Array.from([(5 << 3) | 1, 1, 2]))).toThrow(/fixed64 field is truncated/);
  });

  it("refuses a length-delimited field that runs past the end", () => {
    expect(() => readFields(Uint8Array.from([(1 << 3) | 2, 5, 1, 2]))).toThrow(/truncated/);
  });

  it("refuses field number 0, group wire types and keys wider than 32 bits", () => {
    expect(() => readFields(Uint8Array.from([0x02, 0x00]))).toThrow(/field number is missing/);
    expect(() => readFields(Uint8Array.from([(1 << 3) | 3]))).toThrow(/wire type 3/);
    // Key 2^32 + 8 would wrap to field 1, varint under >>> if it were not refused.
    const key = [0x88, 0x80, 0x80, 0x80, 0x10];
    expect(() => readFields(Uint8Array.from([...key, 0x01]))).toThrow(/field key is out of range/);
  });

  it("refuses invalid UTF-8 in text fields", () => {
    const fields = readFields(Uint8Array.from(encodeBytesField(1, Uint8Array.from([0xff, 0xfe]))));
    expect(() => textField(fields, 1)).toThrow();
  });
});
