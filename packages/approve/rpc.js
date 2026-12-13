import { Rpc } from "@opencode/plugin/rpc";

/** Controls review for a session in the plugin's current OpenCode location. */
export const ApprovalReview = Rpc.define({
  id: "opencode-approve",
  methods: {
    sessionReview: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string", minLength: 1 },
          command: { enum: ["on", "off", "status"] },
        },
        required: ["sessionID", "command"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          status: { enum: ["on", "off", "unavailable"] },
          reason: {
            enum: [
              "missing-config",
              "globally-disabled",
              "project-not-opted-in",
              "unsupported-session",
            ],
          },
          model: { type: "string", minLength: 1 },
          approvalMode: { enum: ["allowlist", "reviewer"] },
          showStatus: { type: "boolean" },
        },
        required: ["status"],
        additionalProperties: false,
      },
    },
  },
  events: {},
});
