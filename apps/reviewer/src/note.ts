// © Infinitum Corporation®. All rights reserved.
//
// The API's rules for a decision note, so the desk does not offer a decision that will be refused.
// apps/admin/src/decision-note-hint.test.ts keeps them in step with the service.

export const NOTE_MIN = 8;
export const NOTE_MAX = 2000;

const IGNORABLE = /\p{Default_Ignorable_Code_Point}/gu;
const INVISIBLE = /[\p{White_Space}\p{Default_Ignorable_Code_Point}\p{M}\p{C}]/gu;
const UNSAFE = /[\p{Cc}\p{Zl}\p{Zp}‪-‮⁦-⁩]/u;

/** How many more characters the note needs. Characters that show nothing do not count. */
export function noteShortfall(notes: string): number {
  return Math.max(0, NOTE_MIN - notes.replace(IGNORABLE, "").trim().length);
}

/** True when the note shows something in the order it was typed. Line breaks and tabs are allowed. */
export function noteReadable(notes: string): boolean {
  const line = notes.replace(/[\t\r\n]/g, " ");
  return line.replace(INVISIBLE, "").length > 0 && !UNSAFE.test(line);
}
