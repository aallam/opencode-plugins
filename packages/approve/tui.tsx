import { Plugin } from "@opencode/plugin/tui";
import { createResource, createSignal, For, onMount, Show } from "solid-js";
import { reviewSummary, reviewTime } from "./activity.js";
import { ApprovalReview } from "./rpc.js";

const unavailableMessages = {
  "missing-config":
    "Create an approval-review.json reviewer configuration and restart OpenCode.",
  "globally-disabled":
    "Approval review is disabled globally. Set mode to enforce in approval-review.json and restart OpenCode.",
  "project-not-opted-in":
    "This project is outside the approval scope. Add its directory to projects in approval-review.json and restart OpenCode.",
  "unsupported-session":
    "Approval review requires a local session and its parents in the same directory.",
};
const logPanelName = "opencode-approve.log";
const maxLogEntries = 50;

type ReviewStarted = {
  readonly at: string;
  readonly sessionID: string;
  readonly callID: string;
  readonly action: string;
  readonly detail: string;
  readonly reviewerType: string;
  readonly model: string;
};

type ReviewEntry = ReviewStarted & {
  readonly decision?: "allow" | "ask" | "deny";
  readonly effect: "allow" | "ask" | "deny";
  readonly outcome: string;
  readonly durationMs: number;
};

export default Plugin.define({
  id: "opencode-approve-tui",
  setup(context) {
    const rpc = context.client.rpc(ApprovalReview);
    const [statusRevision, setStatusRevision] = createSignal(0);
    const [logRevision, setLogRevision] = createSignal(0);
    const [activeReviews, setActiveReviews] = createSignal(
      new Map<string, ReviewStarted[]>(),
    );
    const locationFor = (sessionID: string) =>
      context.data.session.get(sessionID)?.location ?? context.location;
    const rootFor = (sessionID: string) => {
      try {
        return context.data.session.root(sessionID) || sessionID;
      } catch {
        return sessionID;
      }
    };
    const sessionReview = (
      sessionID: string,
      command: "on" | "off" | "status",
      location = locationFor(sessionID),
    ) => rpc.sessionReview({ sessionID, command }, { location });

    const stopStarted = rpc.events.on("reviewStarted", (event) => {
      const review = event.data as ReviewStarted;
      setActiveReviews((previous) => {
        const next = new Map(previous);
        next.set(review.sessionID, [
          ...(previous.get(review.sessionID) ?? []),
          review,
        ]);
        return next;
      });
    });
    const stopFinished = rpc.events.on("reviewFinished", (event) => {
      const review = event.data as ReviewEntry;
      setActiveReviews((previous) => {
        const current = previous.get(review.sessionID);
        if (!current) return previous;
        const remaining = current.filter(
          (item) => item.callID !== review.callID,
        );
        const next = new Map(previous);
        if (remaining.length) next.set(review.sessionID, remaining);
        else next.delete(review.sessionID);
        return next;
      });
      setLogRevision((revision) => revision + 1);
    });

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "approval-review.session",
          title: "Control approval review",
          group: "Session",
          palette: true,
          slash: { name: "approver", arguments: true },
          enabled: () => context.ui.router.current().type === "session",
          async run(input) {
            const route = context.ui.router.current();
            if (route.type !== "session") return;

            const command = input?.trim() || "status";
            if (command === "log") {
              if (!context.ui.panel.open(logPanelName)) {
                context.ui.toast.show({
                  message: "Open a session to view the approval review log.",
                });
              }
              return;
            }
            if (
              command !== "on" &&
              command !== "off" &&
              command !== "status"
            ) {
              context.ui.toast.show({
                message: "Usage: /approver on|off|status|log",
              });
              return;
            }

            try {
              const { status, reason, model } = await sessionReview(
                route.sessionID,
                command,
              );
              context.ui.toast.show({
                message:
                  status === "unavailable"
                    ? ((reason && unavailableMessages[reason]) ??
                      "Approval review is unavailable in this session.")
                    : ["Approval review", model, status]
                        .filter(Boolean)
                        .join(" · "),
              });
            } catch {
              context.ui.toast.show({
                message:
                  "Could not reach the approval reviewer settings for this session.",
                variant: "error",
              });
            } finally {
              setStatusRevision((revision) => revision + 1);
            }
          },
        },
      ],
    }));

    context.ui.slot({
      append: "prompt.footer.status",
      render(props) {
        const [review] = createResource(
          () =>
            props.sessionID && {
              sessionID: props.sessionID,
              location: locationFor(props.sessionID),
              revision: statusRevision(),
            },
          async ({ sessionID, location }) => {
            try {
              const status = await sessionReview(sessionID, "status", location);
              return status.showStatus ? status : undefined;
            } catch {
              return undefined;
            }
          },
        );

        return (
          <Show when={props.sessionID && !review.loading && review()}>
            {(result) => (
              <text fg={context.theme.text.muted} wrapMode="none" truncate>
                {["AI approval", result().model, result().status]
                  .filter(Boolean)
                  .join(" · ")}
              </text>
            )}
          </Show>
        );
      },
    });

    context.ui.slot({
      append: "session.panel",
      render: (panel) => (
        <Show when={panel.name === logPanelName}>
          <ReviewLogPanel
            context={context}
            panel={panel}
            activeReviews={activeReviews}
            logRevision={logRevision}
            rootFor={rootFor}
            locationFor={locationFor}
          />
        </Show>
      ),
    });

    return () => {
      stopStarted();
      stopFinished();
    };
  },
});

function ReviewLogPanel(props: {
  context: Plugin.Context;
  panel: {
    readonly sessionID: string;
    readonly close: () => void;
    readonly toggleFullscreen: () => void;
  };
  activeReviews: () => ReadonlyMap<string, readonly ReviewStarted[]>;
  logRevision: () => number;
  rootFor: (sessionID: string) => string;
  locationFor: (sessionID: string) => Plugin.Context["location"];
}) {
  const context = props.context;
  const theme = context.theme;
  const rpc = context.client.rpc(ApprovalReview);
  let scroll: { focus(): void } | undefined;
  onMount(() => scroll?.focus());
  const rootSessionID = () => props.rootFor(props.panel.sessionID);
  const active = () =>
    props.activeReviews().get(rootSessionID()) ?? [];
  const [expanded, setExpanded] = createSignal(new Set<string>());
  const toggleExpanded = (callID: string) =>
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(callID)) next.delete(callID);
      else next.add(callID);
      return next;
    });
  const [log] = createResource(
    () => ({
      sessionID: rootSessionID(),
      revision: props.logRevision(),
    }),
    async ({ sessionID }) => {
      try {
        const result = await rpc.sessionLog(
          { sessionID, limit: maxLogEntries },
          { location: props.locationFor(sessionID) },
        );
        return { entries: result.entries as ReviewEntry[], failed: false };
      } catch {
        return { entries: [] as ReviewEntry[], failed: true };
      }
    },
  );

  context.keymap.layer(() => ({
    commands: [
      {
        bind: "escape",
        title: "Close",
        group: "Approval review log",
        run: props.panel.close,
      },
      {
        bind: "f",
        title: "Toggle fullscreen",
        group: "Approval review log",
        run: props.panel.toggleFullscreen,
      },
    ],
  }));

  return (
    <box
      flexDirection="column"
      paddingX={2}
      paddingY={1}
      gap={1}
      flexGrow={1}
    >
      <box flexDirection="column" gap={1} flexShrink={0}>
        <text
          fg={theme.markdown.heading}
          wrapMode="none"
          truncate
        >
          Approval review log
        </text>
        <text fg={theme.text.muted} wrapMode="word">
          Decision and chat reviewer calls for this session. Click a command to
          expand or collapse it.
        </text>
        <box border={["bottom"]} borderColor={theme.border.base} height={1} />
      </box>
      <Show when={active().length > 0}>
        <box flexDirection="column" flexShrink={0}>
          <For each={active()}>
            {(review) => (
              <text
                fg={theme.text.action.primary.focused}
                wrapMode="none"
                truncate
              >
                {`Reviewing ${review.action} · ${review.model} (${review.reviewerType})…`}
              </text>
            )}
          </For>
        </box>
      </Show>
      <scrollbox
        ref={(node) => (scroll = node)}
        flexGrow={1}
        minHeight={0}
      >
        <Show when={!log()}>
          <text fg={theme.text.muted}>Loading reviewer calls…</text>
        </Show>
        <Show when={log()?.failed}>
          <text fg={theme.text.feedback.error.base} wrapMode="word">
            Could not load the approval review log.
          </text>
        </Show>
        <Show
          when={
            log() &&
            !log()?.failed &&
            log()?.entries.length === 0
          }
        >
          <text fg={theme.text.muted} wrapMode="word">
            No reviewer calls in this session yet.
          </text>
        </Show>
        <For each={log()?.entries}>
          {(entry) => (
            <ReviewRow
              entry={entry}
              theme={theme}
              expanded={expanded().has(entry.callID)}
              onToggle={() => toggleExpanded(entry.callID)}
            />
          )}
        </For>
      </scrollbox>
      <box
        flexDirection="row"
        justifyContent="space-between"
        alignItems="center"
        gap={2}
        border={["top"]}
        borderColor={theme.border.base}
        paddingTop={1}
        flexShrink={0}
      >
        <box flexDirection="row" gap={2}>
          <box
            flexDirection="row"
            gap={1}
            onMouseUp={() => props.panel.close()}
          >
            <text fg={theme.text.muted} wrapMode="none">
              esc
            </text>
            <text fg={theme.text.base} wrapMode="none">
              Close
            </text>
          </box>
          <box
            flexDirection="row"
            gap={1}
            onMouseUp={() => props.panel.toggleFullscreen()}
          >
            <text fg={theme.text.muted} wrapMode="none">
              f
            </text>
            <text fg={theme.text.base} wrapMode="none">
              Fullscreen
            </text>
          </box>
        </box>
        <Show when={log.loading && log()}>
          <text fg={theme.text.muted} wrapMode="none">
            Refreshing…
          </text>
        </Show>
      </box>
    </box>
  );
}

function ReviewRow(props: {
  entry: ReviewEntry;
  theme: Plugin.Context["theme"];
  expanded: boolean;
  onToggle: () => void;
}) {
  const color = () => {
    const entry = props.entry;
    const theme = props.theme;
    if (
      entry.outcome === "reviewer-error" ||
      entry.outcome === "timed-out"
    )
      return theme.text.feedback.error.base;
    if (entry.decision === "allow") return theme.text.feedback.success.base;
    if (entry.decision === "deny") return theme.text.feedback.error.base;
    return theme.text.base;
  };
  return (
    <box
      flexDirection="column"
      marginBottom={1}
      flexShrink={0}
      onMouseUp={() => props.onToggle()}
    >
      <box flexDirection="row" gap={2}>
        <text fg={props.theme.text.muted} wrapMode="none">
          {reviewTime(props.entry.at) || "--:--:--"}
        </text>
        <text fg={color()} wrapMode="none" truncate>
          {reviewSummary(props.entry)}
        </text>
      </box>
      <Show when={props.entry.detail}>
        <box flexDirection="row" paddingLeft={10} gap={1} flexShrink={0}>
          <text fg={props.theme.text.muted} wrapMode="none">
            {props.expanded ? "▾" : "▸"}
          </text>
          <box flexGrow={1} minWidth={0}>
            <text
              fg={props.theme.text.base}
              wrapMode={props.expanded ? "word" : "none"}
              truncate={!props.expanded}
            >
              {props.entry.detail}
            </text>
          </box>
        </box>
      </Show>
    </box>
  );
}
