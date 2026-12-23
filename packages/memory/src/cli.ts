#!/usr/bin/env node
import { realpath } from "node:fs/promises";
import { stdin, stderr } from "node:process";
import { createInterface } from "node:readline";
import { createDefaultAdapters } from "./adapters/defaults";
import { parseArgs, USAGE } from "./cli/args";
import { purgeIndex, updateIndexing } from "./cli/control";
import { collectStatus, formatStatus } from "./cli/status";
import { discoverAll } from "./index/scan";
import { parseOptions } from "./options";

async function discoverSources() {
  const options = parseOptions({}).options;
  return discoverAll(createDefaultAdapters(options, [process.cwd()]), {
    maxSourceBytes: options.maxSourceBytes,
  });
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return;
  }

  if (args.command === "purge") {
    const storePath = await realpath(args.storePath).catch(() => undefined);
    if (!storePath) throw new Error(`unable to open database: ${args.storePath}`);
    if (!(await confirmPurge(storePath))) {
      console.log(args.json ? JSON.stringify({ purged: false }) : "Purge cancelled.");
      return;
    }

    console.error("Pausing indexing and waiting for any active writer to finish.");
    const result = await purgeIndex(storePath);
    if (args.json) {
      console.log(JSON.stringify({ purged: true, storePath, ...result }));
    } else {
      console.log(`Purged the derived index at ${storePath}.`);
      if (result.paused) console.log("Run opencode-memory resume to rebuild the index.");
      if (result.compactionWarning) {
        console.error(
          `Index cleared, but disk space may still be in use (${result.compactionWarning}).`,
        );
      }
    }
    return;
  }

  if (args.command !== "status") {
    const paused = args.command === "pause";
    await updateIndexing(args.storePath, paused);
    console.log(
      args.json
        ? JSON.stringify({ storePath: args.storePath, paused })
        : paused
          ? `Indexing paused for ${args.storePath}. Any source in progress may finish.`
          : `Indexing resumed for ${args.storePath}. The next scan will pick up changes.`,
    );
    return;
  }

  const status = await collectStatus(args.storePath, {
    progress: args.progress,
    ...(args.progress ? { discovery: discoverSources } : {}),
  });
  console.log(args.json ? JSON.stringify(status, null, 2) : formatStatus(status));
}

async function confirmPurge(storePath: string): Promise<boolean> {
  if (!stdin.isTTY || !stderr.isTTY) {
    throw new Error("purge requires an interactive terminal for confirmation");
  }
  const prompt = createInterface({ input: stdin, output: stderr });
  try {
    console.error(`Clear the derived index at ${JSON.stringify(storePath)}?`);
    console.error("Source histories will be kept. Indexing will stay paused until you resume it.");
    stderr.write("Type purge to confirm. ");
    for await (const line of prompt) return line.trim() === "purge";
    return false;
  } finally {
    prompt.close();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`opencode-memory: ${message}`);
  if (/unable to open database|no such table/i.test(message)) {
    console.error("Start OpenCode once to build the index, or pass --store <path>.");
  }
  process.exitCode = 1;
});
