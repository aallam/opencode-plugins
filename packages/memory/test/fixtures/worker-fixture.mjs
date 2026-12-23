import { parentPort } from "node:worker_threads";

if (!parentPort) throw new Error("worker fixture requires a parent port");
const port = parentPort;
const incarnation = Math.random().toString(36).slice(2);
const controllers = new Map();
let queue = Promise.resolve();
let stopping = false;

port.on("message", (command) => {
  switch (command.type) {
    case "execute": {
      if (stopping) return;
      const controller = new AbortController();
      controllers.set(command.id, controller);
      const input = command.request?.input ?? {};
      queue = queue.then(async () => {
        await new Promise((resolve) => setImmediate(resolve));
        try {
          if (controller.signal.aborted) throw new Error("aborted before start");
          if (input.behavior === "block") {
            const until = Date.now() + (input.ms ?? 5_000);
            while (Date.now() < until) {
              // Intentionally block the worker thread until the client terminates it.
            }
          } else if (input.behavior === "delay") {
            await new Promise((resolve, reject) => {
              const timer = setTimeout(resolve, input.ms ?? 10);
              controller.signal.addEventListener(
                "abort",
                () => {
                  clearTimeout(timer);
                  reject(new Error("aborted"));
                },
                { once: true },
              );
            });
          }
          port.postMessage({
            id: command.id,
            result: {
              content: JSON.stringify({
                ok: true,
                behavior: input.behavior ?? "echo",
                incarnation,
              }),
            },
          });
        } catch (error) {
          port.postMessage({
            id: command.id,
            result: {
              content: JSON.stringify({
                ok: false,
                error: error instanceof Error ? error.message : String(error),
                incarnation,
              }),
            },
          });
        } finally {
          controllers.delete(command.id);
        }
      });
      break;
    }
    case "cancel":
      controllers.get(command.id)?.abort();
      break;
    case "roots":
      break;
    case "stop":
      if (stopping) return;
      stopping = true;
      for (const controller of controllers.values()) controller.abort();
      void queue.finally(() => {
        port.close();
      });
      break;
  }
});
