import { homedir } from "node:os";
import { join } from "node:path";
import { resolveCacheDir } from "../paths";

/** Parsed arguments for the memory index CLI. */
export interface CliArgs {
  command: "status" | "pause" | "resume" | "purge";
  help: boolean;
  json: boolean;
  progress: boolean;
  storePath: string;
}

/** CLI help text. */
export const USAGE = `Usage: opencode-memory <status|pause|resume|purge> [options]

Purge clears the derived index after an interactive confirmation and leaves indexing paused.

Options:
  --store <path>  Index database path (default: ~/.cache/opencode-memory/index.db)
  --json          Print JSON
  --progress      Estimate source coverage with discovery (status only)
  -h, --help      Show this help`;

/** Parses CLI arguments, defaulting to status. */
export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    command: "status",
    help: argv.includes("--help") || argv.includes("-h"),
    json: false,
    progress: false,
    storePath: join(resolveCacheDir(), "index.db"),
  };
  if (args.help) return args;

  let commandSeen = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "status" || arg === "pause" || arg === "resume" || arg === "purge") {
      if (commandSeen) throw new Error("specify only one command");
      args.command = arg;
      commandSeen = true;
    } else if (arg === "--json") {
      args.json = true;
    } else if (arg === "--progress") {
      args.progress = true;
    } else if (arg === "--store") {
      const next = argv[index + 1];
      if (!next || next.startsWith("--") || isCommand(next)) {
        throw new Error("--store requires a path");
      }
      args.storePath = expandHome(next);
      index += 1;
    } else if (arg.startsWith("--store=")) {
      const value = arg.slice("--store=".length);
      if (!value || isCommand(value)) throw new Error("--store requires a path");
      args.storePath = expandHome(value);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (args.progress && args.command !== "status") {
    throw new Error("--progress only applies to status");
  }

  return args;
}

function isCommand(value: string): boolean {
  return value === "status" || value === "pause" || value === "resume" || value === "purge";
}

function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return join(homedir(), value.slice(2));
  }
  return value;
}
