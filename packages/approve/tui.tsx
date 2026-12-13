import { Plugin } from "@opencode/plugin/tui";
import { createResource, createSignal, Show } from "solid-js";
import { ApprovalReview } from "./rpc.js";

const unavailableMessages = {
  "missing-config":
    "Create an approval-review.json reviewer configuration and restart OpenCode.",
  "globally-disabled":
    "Approval review is disabled globally. Set mode to enforce in approval-review.json and restart OpenCode.",
  "project-not-opted-in":
    "This project is outside the approval scope. Add its directory to projects in approval-review.json and restart OpenCode.",
  "unsupported-session":
    "Approval review is available only in top-level local sessions.",
};

export default Plugin.define({
  id: "opencode-approve-tui",
  setup(context) {
    const [statusRevision, setStatusRevision] = createSignal(0);
    const locationFor = (sessionID: string) =>
      context.data.session.get(sessionID)?.location ?? context.location;
    const sessionReview = (
      sessionID: string,
      command: "on" | "off" | "status",
      location = locationFor(sessionID),
    ) =>
      context.client
        .rpc(ApprovalReview)
        .sessionReview({ sessionID, command }, { location });

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "approval-review.session",
          title: "Show approval review status",
          group: "Session",
          palette: true,
          slash: { name: "approve", arguments: true },
          enabled: () => context.ui.router.current().type === "session",
          async run(input) {
            const route = context.ui.router.current();
            if (route.type !== "session") return;

            const command = input?.trim() || "status";
            if (command !== "on" && command !== "off" && command !== "status") {
              context.ui.toast.show({
                message: "Usage: /approve on|off|status",
              });
              return;
            }

            try {
              const { status, reason, model, approvalMode } = await sessionReview(
                route.sessionID,
                command,
              );
              context.ui.toast.show({
                message:
                  status === "unavailable"
                    ? ((reason && unavailableMessages[reason]) ??
                      "Approval review is unavailable in this session.")
                    : ["Approval review", model, approvalMode, status]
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
  },
});
