// © Infinitum Corporation®. All rights reserved.

// Argument gate shared by the operator CLIs. It runs before any database or store access: asking for help exits 0, and
// any flag the CLI does not know stops the run with exit 2. A mistyped or imagined flag (say `--dry-run` on a command
// that purges templates) must never quietly turn into a real run.

export type CliArgs = { kind: "help" } | { kind: "refuse"; unknown: string[] } | { kind: "run"; flags: Set<string> };

export function parseCliArgs(argv: readonly string[], allowed: readonly string[] = []): CliArgs {
  const args = argv.filter((arg) => arg !== "--");
  if (args.length > 0 && args.every((arg) => arg === "--help" || arg === "-h")) return { kind: "help" };
  // A --help mixed with other flags is refused too: the operator's intent is unclear.
  const unknown = args.filter((arg) => !allowed.includes(arg));
  if (unknown.length > 0) return { kind: "refuse", unknown };
  return { kind: "run", flags: new Set(args) };
}

/** Applies the gate to process.argv: prints usage and exits on help or unknown flags, otherwise returns the flags. */
export function gateCliArgs(usage: string, allowed: readonly string[] = [], argv: readonly string[] = process.argv.slice(2)): Set<string> {
  const parsed = parseCliArgs(argv, allowed);
  if (parsed.kind === "help") {
    console.log(usage);
    process.exit(0);
  }
  if (parsed.kind === "refuse") {
    console.error(usage);
    process.exit(2);
  }
  return parsed.flags;
}
