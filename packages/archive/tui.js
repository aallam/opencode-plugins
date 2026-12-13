import { Plugin } from "@opencode/plugin/tui";

export default Plugin.define({
  id: "local-session-archive",
  setup(context) {
    let archiving = false;

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "local.session.archive",
          title: "Archive current session",
          group: "Session",
          palette: true,
          slash: { name: "archive" },
          enabled: () => context.ui.router.current().type === "session",
          async run() {
            const route = context.ui.router.current();
            if (route.type !== "session" || archiving) return;

            archiving = true;
            try {
              await context.client.session.update({
                sessionID: route.sessionID,
                archived: true,
              });
            } catch (error) {
              context.ui.toast.show({
                message:
                  error instanceof Error
                    ? error.message
                    : "Could not archive session",
                variant: "error",
              });
              return;
            } finally {
              archiving = false;
            }

            const current = context.ui.router.current();
            const closed = context.ui.tabs.close(route.sessionID);
            if (
              !closed &&
              current.type === "session" &&
              current.sessionID === route.sessionID
            ) {
              context.ui.router.navigate({ type: "home" });
            }
            context.ui.toast.show({
              message: "Session archived",
              variant: "success",
            });
          },
        },
      ],
    }));
  },
});
