import type { Options } from "./options";
import type { MemoryToolName } from "./tools/definitions";
import type { MemoryToolContext, ToolResult } from "./tools/shared";

/** Configuration shared by every location using one worker. */
export interface WorkerConfig {
  options: Options;
  opencodeDbPath: string;
  projectRoots: string[];
}

/** Request data that can cross the worker boundary. */
export interface MemoryRequest {
  name: MemoryToolName;
  input: unknown;
  sessionID: MemoryToolContext["sessionID"];
  project: string;
  directory: string;
  global: boolean;
}

/** Messages sent from the plugin to the index worker. */
export type WorkerCommand =
  | { type: "execute"; id: number; deadline: number; request: MemoryRequest }
  | { type: "cancel"; id: number }
  | { type: "roots"; roots: string[] }
  | { type: "stop" };

/** A finished memory request, including structured tool errors. */
export interface WorkerResponse {
  id: number;
  result: ToolResult;
}
