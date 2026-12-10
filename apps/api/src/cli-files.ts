// © Infinitum Corporation®. All rights reserved.
//
// File paths for the command-line tools.

import { randomUUID } from "node:crypto";
import { renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * A path typed on the command line, resolved against the folder the command was typed in. `pnpm audit:verify` at the
 * repository root runs the script inside apps/api; INIT_CWD is where pnpm was started.
 */
export function fromInvocationDir(file: string, env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string {
  return path.resolve(env.INIT_CWD || cwd, file);
}

/**
 * Writes a file only its owner can read, also when it replaces one that others could (the mode given to writeFile
 * applies to new files only). Written beside the target and renamed over it, so a failed write keeps the old file.
 */
export function writeOwnerOnly(target: string, text: string): void {
  const existing = statSync(target, { throwIfNoEntry: false });
  // A pipe or device (/dev/stdout) cannot be replaced by a rename.
  if (existing && !existing.isFile()) {
    writeFileSync(target, text);
    return;
  }
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, text, { mode: 0o600, flag: "wx" });
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}
