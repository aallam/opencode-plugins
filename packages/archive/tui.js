import { Plugin } from "@opencode/plugin/tui";
import { previewArchivedSession } from "./transcript.tsx";

export default Plugin.define({
  id: "local-session-archive",
  setup(context) {
    let changingArchive = false;
    let browsing = false;

    const changeArchive = async (archived) => {
      const route = context.ui.router.current();
      if (route.type !== "session" || changingArchive) return;

      changingArchive = true;
      try {
        if (archived) {
          const confirmed = await context.ui.dialog.confirm({
            title: "Archive session",
            message:
              "Archive this session and close its tab? You can restore it from /archived.",
            label: { confirm: "Archive", cancel: "Cancel" },
          });
          if (!confirmed) return;
        }

        try {
          await context.client.session.update({
            sessionID: route.sessionID,
            archived,
          });
        } catch (error) {
          const fallback = archived
            ? "Could not archive session"
            : "Could not unarchive session";
          context.ui.toast.show({
            message: error instanceof Error ? error.message : fallback,
            variant: "error",
          });
          return;
        }

        if (archived) {
          const current = context.ui.router.current();
          const closed = context.ui.tabs.close(route.sessionID);
          if (
            !closed &&
            current.type === "session" &&
            current.sessionID === route.sessionID
          ) {
            context.ui.router.navigate({ type: "home" });
          }
        }
        context.ui.toast.show({
          message: archived ? "Session archived" : "Session unarchived",
          variant: "success",
        });
      } finally {
        changingArchive = false;
      }
    };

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
          run: () => changeArchive(true),
        },
        {
          id: "local.session.unarchive",
          title: "Unarchive current session",
          group: "Session",
          palette: true,
          slash: { name: "unarchive" },
          enabled: () => context.ui.router.current().type === "session",
          run: () => changeArchive(false),
        },
        {
          id: "local.session.archived",
          title: "Browse archived sessions",
          group: "Session",
          palette: true,
          slash: { name: "archived" },
          async run() {
            if (browsing) return;
            browsing = true;
            try {
              await browseArchived(context);
            } catch (error) {
              context.ui.toast.show({
                message:
                  error instanceof Error
                    ? error.message
                    : "Could not browse archived sessions",
                variant: "error",
              });
            } finally {
              browsing = false;
            }
          },
        },
      ],
    }));
  },
});

async function browseArchived(context) {
  const pageSize = 50;
  const loadMore = Symbol("load more");
  const sessions = new Map();
  let cursor;
  let fetchPage = true;
  let current;

  // OpenCode restores the previous focus target on a 1 ms timer after a dialog
  // closes. Let that run before opening another dialog so it captures the
  // original composer instead of the dialog being replaced.
  const waitForDialogFocusRestore = () =>
    new Promise((resolve) => setTimeout(resolve, 5));

  for (;;) {
    if (fetchPage) {
      const page = await context.client.session.list(
        cursor
          ? { cursor, limit: pageSize }
          : { archived: true, parentID: null, order: "desc", limit: pageSize },
      );
      for (const session of page.data) {
        sessions.set(session.id, {
          title: session.title || session.id,
          description: session.location.directory,
          value: session.id,
        });
      }
      cursor = page.data.length === pageSize ? page.cursor?.next : undefined;
    }

    if (sessions.size === 0) {
      context.ui.toast.show({ message: "No archived sessions" });
      return;
    }

    const options = [...sessions.values()];
    if (cursor) {
      options.push({ title: "Load more archived sessions", value: loadMore });
    }

    const selected = await context.ui.dialog.select({
      title: "Archived sessions",
      placeholder: "Search loaded sessions",
      current,
      options,
      search(query, candidates) {
        const search = query.trim().toLowerCase();
        return candidates.filter(
          (option) =>
            option.value === loadMore ||
            [option.title, option.description, option.value].some((value) =>
              value?.toLowerCase().includes(search),
            ),
        );
      },
    });

    if (selected === loadMore) {
      fetchPage = true;
      await waitForDialogFocusRestore();
      continue;
    }
    if (!selected) return;

    current = selected;
    await waitForDialogFocusRestore();
    const restored = await previewArchivedSession(context, sessions.get(selected));
    if (restored) {
      await waitForDialogFocusRestore();
      if (!context.ui.tabs.focus(selected)) {
        context.ui.router.navigate({ type: "session", sessionID: selected });
      }
      return;
    }
    fetchPage = false;
    await waitForDialogFocusRestore();
  }
}
