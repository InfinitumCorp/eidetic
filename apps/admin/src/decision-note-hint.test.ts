// © Infinitum Corporation®. All rights reserved.
//
// The review desk's decision note rules must agree with the API's.

import { describe, expect, it } from "vitest";
import { isReadable } from "../../../packages/contracts/src/index.js";
import { NOTE_MIN, noteReadable, noteShortfall } from "../../reviewer/src/note.js";

const ch = (code: number) => String.fromCodePoint(code);

describe("decision note on the review desk", () => {
  it("does not count characters that show nothing", () => {
    expect(noteShortfall(ch(0x200b).repeat(20))).toBe(NOTE_MIN);
    expect(noteShortfall(`ok${ch(0x2060).repeat(10)}`)).toBe(NOTE_MIN - 2);
    expect(noteShortfall("  ok  ")).toBe(NOTE_MIN - 2);
    expect(noteShortfall("Same face, same scar.")).toBe(0);
  });

  it("accepts ordinary notes, including line breaks, tabs and joiners", () => {
    for (const note of ["Same scar.\nSame ear.", "Checked:\ttwice\r\n", `می${ch(0x200c)}خواهم تایید`]) {
      expect(noteReadable(note)).toBe(true);
    }
  });

  it("refuses what the API refuses", () => {
    const notes = [
      `approved ${ch(0x202e)}denied`,
      `approved ${ch(0x2066)}denied${ch(0x2069)}`,
      `line${ch(0x2028)}separator`,
      `control${ch(0)}character`,
      ch(0x301).repeat(8),
    ];
    for (const note of notes) {
      expect(noteShortfall(note)).toBe(0);
      expect(noteReadable(note)).toBe(false);
    }
  });

  it("agrees with the shared readability rule across the Unicode planes", () => {
    const differing: string[] = [];
    for (let code = 0; code <= 0xe0fff; code += 1) {
      if (code === 9 || code === 10 || code === 13) continue;
      for (const note of [ch(code), `a${ch(code)}`]) {
        if (noteReadable(note) !== isReadable(note)) differing.push(code.toString(16));
      }
    }
    expect(differing).toEqual([]);
  });
});
