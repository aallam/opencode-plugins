import type { SessionMessageInfo } from "@opencode/client";
import type { Plugin } from "@opencode/plugin/tui";
import { useTerminalDimensions } from "@opentui/solid";
import { createSignal, For, onCleanup, onMount, Show } from "solid-js";

type ArchivedSession = { value: string; title: string };

/** Shows the archived history and resolves true only after a successful restore. */
export function previewArchivedSession(
  context: Plugin.Context,
  session: ArchivedSession,
): Promise<boolean> {
  return new Promise((resolve) => {
    let restored = false;
    context.ui.dialog.show(
      () => (
        <Transcript
          context={context}
          session={session}
          onRestore={() => {
            restored = true;
            context.ui.dialog.clear();
          }}
        />
      ),
      () => resolve(restored),
    );
    context.ui.dialog.set({ size: "xlarge", centered: true });
  });
}

function Transcript(props: {
  context: Plugin.Context;
  session: ArchivedSession;
  onRestore: () => void;
}) {
  const { context, session } = props;
  const dimensions = useTerminalDimensions();
  const foreground = context.theme.text;
  const controller = new AbortController();
  const { signal } = controller;
  onCleanup(() => controller.abort());

  const [page, setPage] = createSignal<{ messages: TranscriptMessage[]; next?: string }>();
  const [loading, setLoading] = createSignal(false);
  const [restoring, setRestoring] = createSignal(false);
  const [error, setError] = createSignal<string>();
  let scroll: { focus(): void; scrollTo(position: number): void } | undefined;

  async function loadMessages() {
    const previous = page();
    if (loading() || restoring() || (previous && !previous.next)) return;
    const limit = 30;
    setLoading(true);
    setError(undefined);
    try {
      const result = await context.client.message.list(
        previous?.next
          ? { sessionID: session.value, cursor: previous.next, limit }
          : { sessionID: session.value, order: "desc", limit },
        { signal },
      );
      if (signal.aborted) return;
      const messages = result.data.flatMap(transcriptText).reverse();
      setPage({
        messages: [...messages, ...(previous?.messages ?? [])],
        next:
          result.data.length === limit ? (result.cursor.next ?? undefined) : undefined,
      });
      if (previous && messages.length) scroll?.scrollTo(0);
    } catch (cause) {
      if (!signal.aborted) {
        setError(cause instanceof Error ? cause.message : "Could not load messages");
      }
    } finally {
      setLoading(false);
    }
  }

  async function restore() {
    if (restoring()) return;
    setRestoring(true);
    setError(undefined);
    try {
      await context.client.session.update({ sessionID: session.value, archived: false });
      if (!signal.aborted) props.onRestore();
    } catch (cause) {
      if (!signal.aborted) {
        setError(cause instanceof Error ? cause.message : "Could not unarchive session");
      }
    } finally {
      setRestoring(false);
    }
  }

  onMount(() => {
    scroll?.focus();
    void loadMessages();
  });
  context.keymap.layer(() => ({
    mode: "global",
    priority: 10,
    commands: [
      { bind: "ctrl+l", run: loadMessages },
      { bind: "ctrl+u", run: restore },
    ],
  }));

  return (
    <box flexDirection="column" paddingX={2} paddingY={1} gap={1}>
      <text fg={foreground.base} wrapMode="none" truncate>{session.title}</text>
      <text fg={foreground.muted}>Archived session</text>
      <scrollbox
        ref={(node) => (scroll = node)}
        height={Math.max(3, dimensions().height - 12)}
        stickyScroll
        stickyStart="bottom"
      >
        <Show when={page()?.messages.length === 0}>
          <text fg={foreground.muted}>No conversation text in the loaded messages.</text>
        </Show>
        <For each={page()?.messages}>
          {(message) => (
            <box flexDirection="column" paddingBottom={1}>
              <text fg={foreground.muted}>{message.author}</text>
              <text fg={foreground.base} wrapMode="word">{message.text}</text>
            </box>
          )}
        </For>
      </scrollbox>
      <Show when={error()}>
        <text fg={foreground.base} wrapMode="word">{error()}</text>
      </Show>
      <box flexDirection="row" flexWrap="wrap" gap={2}>
        <text fg={foreground.base} onMouseUp={() => context.ui.dialog.clear()}>Esc Back</text>
        <Show when={loading()}>
          <text fg={foreground.muted}>Loading messages…</text>
        </Show>
        <Show when={!loading() && (!page() || page()?.next)}>
          <text fg={foreground.base} onMouseUp={loadMessages}>
            {page() ? "Ctrl+L Load older messages" : "Ctrl+L Retry loading messages"}
          </text>
        </Show>
        <text
          fg={foreground.base}
          onMouseUp={(event) => {
            if (event.button === 0) void restore();
          }}
        >
          {restoring() ? "Unarchiving…" : "Ctrl+U Unarchive and open"}
        </text>
      </box>
    </box>
  );
}

type TranscriptMessage = { author: "You" | "Assistant"; text: string };

function transcriptText(message: SessionMessageInfo): TranscriptMessage[] {
  if (message.type === "user" && message.text.trim()) {
    return [{ author: "You", text: message.text }];
  }
  if (message.type === "assistant") {
    const text = message.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n\n");
    if (text.trim()) return [{ author: "Assistant", text }];
  }
  return [];
}
