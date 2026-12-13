import { memoryContextTool } from "./recall-context";
import { memoryGetTool } from "./recall-get";
import { memoryMessagesTool } from "./recall-messages";
import { memoryProjectTool } from "./recall-project";
import { memoryRecallTool } from "./recall";
import { memorySessionsTool } from "./recall-sessions";
import { memorySourcesTool } from "./recall-sources";

/** Tool definitions shared by OpenCode registration and worker execution. */
export const memoryToolFactories = {
  memory_recall: memoryRecallTool,
  memory_get: memoryGetTool,
  memory_context: memoryContextTool,
  memory_messages: memoryMessagesTool,
  memory_sessions: memorySessionsTool,
  memory_sources: memorySourcesTool,
  memory_project: memoryProjectTool,
};

/** The names exposed to OpenCode and routed to the worker. */
export type MemoryToolName = keyof typeof memoryToolFactories;

/** Stable list of registered memory tool names. */
export const memoryToolNames = Object.keys(memoryToolFactories) as MemoryToolName[];
