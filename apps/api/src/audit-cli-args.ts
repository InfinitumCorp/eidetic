// © Infinitum Corporation®. All rights reserved.

// Strict argument parsing for audit-cli. Every subcommand has a fixed set of flags; anything else stops the run with
// exit 2 before the database, the signer or any file is touched. A mistyped flag (`--fiel export.json`) must not
// quietly turn an offline file check into a database check, a flag with its value missing (`--out --anchor ...`)
// must not write a file named after the next flag, and a flag given twice must not leave the operator guessing which
// one won.

export const AUDIT_CLI_USAGE =
  "Usage: audit-cli.ts verify [--file export.json [--key public.pem]] [--anchor seq:hash]... [--sign-legacy] | export [--out file.json] | public-key";

export type AuditCommand = "verify" | "export" | "public-key";

export type AuditCliArgs =
  | { kind: "help" }
  | { kind: "refuse"; reason: string }
  | {
      kind: "run";
      command: AuditCommand;
      file?: string;
      key?: string;
      out?: string;
      anchors: string[];
      signLegacy: boolean;
    };

const VALUE_FLAGS: Record<AuditCommand, readonly string[]> = {
  verify: ["--file", "--key", "--anchor"],
  export: ["--out"],
  "public-key": [],
};
const SWITCHES: Record<AuditCommand, readonly string[]> = {
  verify: ["--sign-legacy"],
  export: [],
  "public-key": [],
};

const isHelp = (arg: string) => arg === "--help" || arg === "-h";

export function parseAuditCliArgs(argv: readonly string[]): AuditCliArgs {
  // pnpm passes a literal "--" through when the operator writes `pnpm audit:verify -- --file x`.
  const args = argv.filter((arg) => arg !== "--");
  if (args.length > 0 && args.every(isHelp)) return { kind: "help" };
  const [command, ...rest] = args;
  if (command !== "verify" && command !== "export" && command !== "public-key") {
    return { kind: "refuse", reason: command === undefined ? "no command given" : `unknown command ${JSON.stringify(command)}` };
  }
  const values = new Map<string, string>();
  const anchors: string[] = [];
  let signLegacy = false;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (isHelp(arg)) return { kind: "refuse", reason: `${arg} cannot be combined with other arguments` };
    if (SWITCHES[command].includes(arg)) {
      if (signLegacy) return { kind: "refuse", reason: `${arg} given twice` };
      signLegacy = true;
      continue;
    }
    if (!VALUE_FLAGS[command].includes(arg)) {
      if (arg === "--anchor") return { kind: "refuse", reason: "--anchor goes with verify and takes a receipt as <seq>:<64-character hash>." };
      return { kind: "refuse", reason: arg.startsWith("-") ? `${command} does not take ${arg}` : `unexpected argument ${JSON.stringify(arg)}` };
    }
    const value = rest[index + 1];
    if (value === undefined || value === "" || value.startsWith("-")) {
      if (arg === "--anchor") return { kind: "refuse", reason: "--anchor goes with verify and takes a receipt as <seq>:<64-character hash>." };
      return { kind: "refuse", reason: `${arg} needs a value` };
    }
    index += 1;
    if (arg === "--anchor") {
      anchors.push(value);
      continue;
    }
    if (values.has(arg)) return { kind: "refuse", reason: `${arg} given twice` };
    values.set(arg, value);
  }
  const file = values.get("--file");
  const key = values.get("--key");
  // A key pins an export file's signer; the database check uses the deployment's own signer and would ignore it.
  if (key !== undefined && file === undefined) {
    return { kind: "refuse", reason: "--key pins the signer of an export file: pnpm audit:verify -- --file <export.json> --key <public.pem>" };
  }
  // --sign-legacy writes signatures into the database; with --file the database is never opened, so it would be ignored.
  if (signLegacy && file !== undefined) {
    return { kind: "refuse", reason: "--sign-legacy signs checkpoints in the database and cannot be combined with --file" };
  }
  return { kind: "run", command, file, key, out: values.get("--out"), anchors, signLegacy };
}
