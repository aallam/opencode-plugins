import type { Plugin } from "@opencode/plugin/tui";
import { TextAttributes } from "@opentui/core";
import { createSignal } from "solid-js";

type ConfirmationChoice = "cancel" | "confirm";

/** Asks before archiving and resolves true only when Archive is chosen. */
export function confirmArchiveSession(context: Plugin.Context): Promise<boolean> {
  return new Promise((resolve) => {
    let confirmed = false;
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    context.ui.dialog.show(
      () => (
        <ArchiveConfirmation
          context={context}
          onCancel={() => context.ui.dialog.clear()}
          onConfirm={() => {
            confirmed = true;
            context.ui.dialog.clear();
          }}
        />
      ),
      () => finish(confirmed),
    );
  });
}

function ArchiveConfirmation(props: {
  context: Plugin.Context;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { context } = props;
  const theme = context.theme;
  const [active, setActive] = createSignal<ConfirmationChoice>("cancel");
  const choose = (choice: ConfirmationChoice) => {
    if (choice === "confirm") props.onConfirm();
    else props.onCancel();
  };
  const toggle = () =>
    setActive((current) => (current === "cancel" ? "confirm" : "cancel"));

  context.keymap.layer(() => ({
    mode: "modal",
    priority: 10,
    commands: [
      {
        bind: "return",
        title: "Confirm dialog selection",
        group: "Dialog",
        run: () => choose(active()),
      },
      { bind: "left", title: "Previous dialog option", group: "Dialog", run: toggle },
      { bind: "right", title: "Next dialog option", group: "Dialog", run: toggle },
      { bind: "tab", title: "Next dialog option", group: "Dialog", run: toggle },
      { bind: "shift+tab", title: "Previous dialog option", group: "Dialog", run: toggle },
    ],
  }));

  return (
    <box paddingLeft={3} paddingRight={3} paddingBottom={1} gap={1}>
      <box flexDirection="row" justifyContent="space-between" gap={2}>
        <text attributes={TextAttributes.BOLD} fg={theme.text.base}>
          Archive session
        </text>
        <text fg={theme.text.muted} onMouseUp={props.onCancel}>
          esc
        </text>
      </box>
      <text fg={theme.text.muted} wrapMode="word">
        Archive this session and close its tab? You can restore it from /archived.
      </text>
      <box flexDirection="row" justifyContent="flex-end">
        <box
          paddingLeft={1}
          paddingRight={1}
          backgroundColor={
            active() === "cancel" ? theme.background.action.primary.focused : undefined
          }
          onMouseOver={() => setActive("cancel")}
          onMouseUp={props.onCancel}
        >
          <text
            fg={
              active() === "cancel"
                ? theme.text.action.primary.focused
                : theme.text.muted
            }
          >
            Cancel
          </text>
        </box>
        <box
          paddingLeft={1}
          paddingRight={1}
          backgroundColor={
            active() === "confirm" ? theme.background.action.primary.focused : undefined
          }
          onMouseOver={() => setActive("confirm")}
          onMouseUp={props.onConfirm}
        >
          <text
            fg={
              active() === "confirm"
                ? theme.text.action.primary.focused
                : theme.text.muted
            }
          >
            Archive
          </text>
        </box>
      </box>
    </box>
  );
}
