import { Rpc } from "@opencode/plugin/rpc";

const actionSchema = { enum: ["read", "edit", "shell"] };
const reviewerTypeSchema = { enum: ["systemone", "chat-completions"] };
const effectSchema = { enum: ["allow", "ask", "deny"] };
const outcomeSchema = {
  enum: [
    "reviewed",
    "session-paused",
    "invocation-changed",
    "timed-out",
    "reviewer-error",
  ],
};

const reviewStartedSchema = {
  type: "object",
  properties: {
    at: { type: "string", minLength: 1 },
    sessionID: { type: "string", minLength: 1 },
    callID: { type: "string", minLength: 1 },
    action: actionSchema,
    detail: { type: "string", minLength: 1, maxLength: 2048 },
    reviewerType: reviewerTypeSchema,
    model: { type: "string", minLength: 1 },
  },
  required: [
    "at",
    "sessionID",
    "callID",
    "action",
    "detail",
    "reviewerType",
    "model",
  ],
  additionalProperties: false,
};

const reviewFinishedSchema = {
  type: "object",
  properties: {
    ...reviewStartedSchema.properties,
    decision: effectSchema,
    effect: effectSchema,
    outcome: outcomeSchema,
    durationMs: { type: "integer", minimum: 0 },
  },
  required: [
    ...reviewStartedSchema.required,
    "effect",
    "outcome",
    "durationMs",
  ],
  additionalProperties: false,
};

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
          showStatus: { type: "boolean" },
        },
        required: ["status"],
        additionalProperties: false,
      },
    },
    sessionLog: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string", minLength: 1 },
          limit: { type: "integer", minimum: 1, maximum: 50 },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          entries: {
            type: "array",
            maxItems: 50,
            items: reviewFinishedSchema,
          },
        },
        required: ["entries"],
        additionalProperties: false,
      },
    },
  },
  events: {
    reviewStarted: { schema: reviewStartedSchema },
    reviewFinished: { schema: reviewFinishedSchema },
  },
});
