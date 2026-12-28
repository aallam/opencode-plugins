import type { SessionMessageInfo } from "@opencode/client";
import type { Plugin } from "@opencode/plugin/tui";
import { SyntaxStyle, TextAttributes, type RGBA } from "@opentui/core";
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
  const theme = context.theme;
  const userBorderColor = userMessageBorderColor(context, session.value, theme);
  const controller = new AbortController();
  const { signal } = controller;
  const syntaxStyle = createMarkdownSyntaxStyle(theme, context.renderer.nativeScene);
  onCleanup(() => {
    controller.abort();
    syntaxStyle.destroy();
  });

  const [page, setPage] = createSignal<{ messages: TranscriptMessage[]; next?: string }>();
  const [loading, setLoading] = createSignal(false);
  const [restoring, setRestoring] = createSignal(false);
  const [error, setError] = createSignal<string>();
  let scroll:
    | {
        focus(): void;
        readonly scrollTop: number;
        readonly scrollHeight: number;
        afterLayout(callback: () => void): void;
      }
    | undefined;

  async function loadMessages() {
    const previous = page();
    if (loading() || restoring() || (previous && !previous.next)) return;
    const previousScrollTop = previous ? scroll?.scrollTop : undefined;
    const previousScrollHeight = previous ? scroll?.scrollHeight : undefined;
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
      if (
        previous &&
        messages.length &&
        scroll &&
        previousScrollTop !== undefined &&
        previousScrollHeight !== undefined
      ) {
        scroll.afterLayout(() => {
          if (signal.aborted) return;
          const addedHeight = scroll.scrollHeight - previousScrollHeight;
          scroll.scrollTop = previousScrollTop + Math.max(0, addedHeight);
        });
      }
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
      await context.client.session.update(
        { sessionID: session.value, archived: false },
        { signal },
      );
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
      ...(restoring()
        ? [
            { bind: "escape", title: "Back", group: "Dialog", run() {} },
            { bind: "ctrl+c", title: "Back", group: "Dialog", run() {} },
          ]
        : []),
    ],
  }));

  return (
    <box flexDirection="column" paddingX={3} paddingY={1} gap={1}>
      <box flexDirection="column" gap={1} flexShrink={0}>
        <box flexDirection="row" alignItems="center" gap={2}>
          <text
            fg={theme.markdown.heading}
            attributes={TextAttributes.BOLD}
            wrapMode="none"
            truncate
          >
            {session.title}
          </text>
          <box
            backgroundColor={theme.background.raised.high}
            paddingLeft={1}
            paddingRight={1}
            flexShrink={0}
          >
            <text fg={theme.text.muted} wrapMode="none">Archived</text>
          </box>
        </box>
        <box border={["bottom"]} borderColor={theme.border.base} height={1} />
      </box>
      <scrollbox
        ref={(node) => (scroll = node)}
        height={Math.max(3, dimensions().height - 14)}
        stickyScroll
        stickyStart="bottom"
      >
        <Show when={!page() && loading()}>
          <text fg={theme.text.muted}>Loading transcript…</text>
        </Show>
        <Show when={page()?.messages.length === 0}>
          <text fg={theme.text.muted}>No conversation text in the loaded messages.</text>
        </Show>
        <For each={page()?.messages}>
          {(message) => (
            <TranscriptMessageView
              message={message}
              theme={theme}
              syntaxStyle={syntaxStyle}
              userBorderColor={userBorderColor}
            />
          )}
        </For>
      </scrollbox>
      <Show when={error()}>
        <text fg={theme.text.feedback.error.base} wrapMode="word">{error()}</text>
      </Show>
      <box
        flexDirection="row"
        justifyContent="space-between"
        alignItems="center"
        flexWrap="wrap"
        gap={2}
        border={["top"]}
        borderColor={theme.border.base}
        paddingTop={1}
        flexShrink={0}
      >
        <box flexDirection="row" flexWrap="wrap" alignItems="center" gap={2}>
          <box
            flexDirection="row"
            gap={1}
            onMouseUp={() => {
              if (!restoring()) context.ui.dialog.clear();
            }}
          >
            <text fg={theme.text.muted} wrapMode="none">esc</text>
            <text fg={theme.text.base} wrapMode="none">Back</text>
          </box>
          <Show when={loading() && page()}>
            <text fg={theme.text.muted} wrapMode="none">Loading messages…</text>
          </Show>
          <Show when={!loading() && (!page() || page()?.next)}>
            <box flexDirection="row" gap={1} onMouseUp={loadMessages}>
              <text fg={theme.text.muted} wrapMode="none">ctrl+l</text>
              <text fg={theme.text.base} wrapMode="none">
                {page() ? "Load older messages" : "Retry loading messages"}
              </text>
            </box>
          </Show>
        </box>
        <box
          backgroundColor={
            restoring()
              ? theme.background.raised.high
              : theme.background.action.primary.focused
          }
          paddingLeft={1}
          paddingRight={1}
          flexShrink={0}
          onMouseUp={(event) => {
            if (event.button === 0) void restore();
          }}
        >
          <text
            fg={restoring() ? theme.text.muted : theme.text.action.primary.focused}
            wrapMode="none"
          >
            {restoring() ? "Unarchiving…" : "ctrl+u Unarchive and open"}
          </text>
        </box>
      </box>
    </box>
  );
}

function createMarkdownSyntaxStyle(
  theme: Plugin.Context["theme"],
  scene: Parameters<typeof SyntaxStyle.fromStyles>[1],
) {
  const styles: Record<
    string,
    { fg?: string; bg?: string; bold?: boolean; italic?: boolean; underline?: boolean }
  > = {};
  const add = (
    names: readonly string[],
    fg: string,
    options: { bg?: string; bold?: boolean; italic?: boolean; underline?: boolean } = {},
  ) => {
    for (const name of names) styles[name] = { fg, ...options };
  };

  add(["default"], theme.markdown.text);
  add(
    [
      "markup.heading",
      "markup.heading.2",
      "markup.heading.3",
      "markup.heading.4",
      "markup.heading.5",
      "markup.heading.6",
    ],
    theme.markdown.heading,
    { bold: true },
  );
  add(["markup.heading.1"], theme.markdown.heading, { bold: true, underline: true });
  add(["markup.bold", "markup.strong"], theme.markdown.strong, { bold: true });
  add(["markup.italic"], theme.markdown.emphasis, { italic: true });
  add(["markup.list"], theme.markdown.listItem);
  add(["markup.quote"], theme.markdown.blockQuote, { italic: true });
  add(["markup.raw", "markup.raw.block"], theme.markdown.code);
  add(["markup.raw.inline"], theme.markdown.code, {
    bg: theme.background.raised.high,
  });
  add(
    ["markup.link", "markup.link.url", "string.special", "string.special.url"],
    theme.markdown.link,
    { underline: true },
  );
  add(["markup.link.label", "label"], theme.markdown.linkText, { underline: true });
  add(["markup.underline"], theme.markdown.text, { underline: true });
  add(["markup.strikethrough", "markup.list.unchecked"], theme.text.muted);
  add(["markup.list.checked"], theme.text.feedback.success.base);

  add(["comment", "comment.documentation"], theme.syntax.comment, { italic: true });
  add(["string", "symbol", "character.special", "character"], theme.syntax.string);
  add(["number", "boolean", "constant", "float"], theme.syntax.number);
  add(
    [
      "keyword",
      "keyword.import",
      "string.escape",
      "string.regexp",
      "tag.attribute",
      "keyword.export",
      "keyword.return",
      "keyword.conditional",
      "keyword.repeat",
      "keyword.coroutine",
    ],
    theme.syntax.keyword,
  );
  add(
    ["operator", "keyword.operator", "punctuation.delimiter"],
    theme.syntax.operator,
  );
  add(
    [
      "variable",
      "variable.parameter",
      "function.method.call",
      "function.call",
      "property",
      "parameter",
      "field",
      "variable.member",
    ],
    theme.syntax.variable,
  );
  add(["function", "constructor"], theme.syntax.function);
  add(["type", "module", "class", "namespace"], theme.syntax.type);
  add(["punctuation", "punctuation.bracket"], theme.syntax.punctuation);

  return SyntaxStyle.fromStyles(styles, scene);
}

type TranscriptMessage = { role: "user" | "assistant"; text: string };

const USER_MESSAGE_BORDER_CHARS = {
  topLeft: "",
  bottomLeft: "",
  vertical: "┃",
  topRight: "",
  bottomRight: "",
  horizontal: " ",
  bottomT: "",
  topT: "",
  cross: "",
  leftT: "",
  rightT: "",
};

function TranscriptMessageView(props: {
  message: TranscriptMessage;
  theme: Plugin.Context["theme"];
  syntaxStyle: SyntaxStyle;
  userBorderColor: RGBA;
}) {
  const { message, theme } = props;
  return (
    <box marginTop={1} flexShrink={0}>
      <Show
        when={message.role === "user"}
        fallback={
          <box paddingLeft={3} flexShrink={0}>
            <markdown
              content={message.text.trim()}
              syntaxStyle={props.syntaxStyle}
              fg={theme.markdown.text}
              conceal
              tableOptions={{
                style: "grid",
                cellPaddingX: 1,
                borderColor: theme.border.base,
              }}
            />
          </box>
        }
      >
        <box
          border={["left"]}
          borderColor={props.userBorderColor}
          customBorderChars={USER_MESSAGE_BORDER_CHARS}
          backgroundColor={theme.background.raised.high}
        >
          <box
            paddingTop={1}
            paddingBottom={1}
            paddingLeft={2}
            paddingRight={2}
            backgroundColor={theme.background.raised.high}
            flexShrink={0}
          >
            <text fg={theme.text.base} wrapMode="word">
              {message.text}
            </text>
          </box>
        </box>
      </Show>
    </box>
  );
}

function userMessageBorderColor(
  context: Plugin.Context,
  sessionID: string,
  theme: Plugin.Context["theme"],
): RGBA {
  const agents = (context.data.location.agent.list() ?? []).filter(
    (agent) => !agent.hidden,
  );
  const agentID = context.data.session.get(sessionID)?.agent ?? "build";
  const index = agents.findIndex((agent) => agent.id === agentID);
  const agent = index === -1 ? undefined : agents[index];
  if (agent?.color) return RGBA.fromHex(agent.color);
  const palette = theme.categorical.map((scale) => scale[200]);
  if (palette.length > 0) return palette[(index === -1 ? 0 : index) % palette.length];
  return theme.border.base;
}

function transcriptText(message: SessionMessageInfo): TranscriptMessage[] {
  if (message.type === "user" && message.text.trim()) {
    return [{ role: "user", text: message.text }];
  }
  if (message.type === "assistant") {
    const text = message.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n\n");
    if (text.trim()) return [{ role: "assistant", text }];
  }
  return [];
}
