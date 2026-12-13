import { Plugin } from "@opencode/plugin/tui";
import { ApprovalReview } from "./rpc.js";

export default Plugin.define({
  id: "opencode-approve-tui",
  setup(context) {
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
            if (!["on", "off", "status"].includes(command)) {
              context.ui.toast.show({
                message: "Usage: /approve on|off|status",
              });
              return;
            }

            const { sessionID } = route;
            const location =
              context.data.session.get(sessionID)?.location ?? context.location;
            try {
              const { status } = await context.client
                .rpc(ApprovalReview)
                .sessionReview({ sessionID, command }, { location });
              context.ui.toast.show({
                message:
                  status === "unavailable"
                    ? "Approval review is unavailable in this session. Check your reviewer config and project opt-in."
                    : `Approval review is ${status} for this session.`,
              });
            } catch {
              context.ui.toast.show({
                message:
                  "Could not reach the approval reviewer settings for this session.",
                variant: "error",
              });
            }
          },
        },
      ],
    }));
  },
});
