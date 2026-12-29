import assert from "node:assert/strict";
import { test } from "node:test";
import { createReviewLog, reviewSummary, reviewTime } from "../activity.js";

const entry = (sessionID, callID, extra = {}) => ({
  at: "2026-01-02T03:04:05.000Z",
  sessionID,
  callID,
  action: "shell",
  detail: "git status --short",
  reviewerType: "systemone",
  model: "d3",
  outcome: "reviewed",
  decision: "allow",
  effect: "allow",
  durationMs: 420,
  ...extra,
});

test("keeps a bounded newest-first log per session", () => {
  const log = createReviewLog(3);
  for (const callID of ["one", "two", "three", "four"]) {
    log.add(entry("session", callID));
  }
  assert.deepEqual(
    log.list("session").map((item) => item.callID),
    ["four", "three", "two"],
  );
  assert.deepEqual(
    log.list("session", 2).map((item) => item.callID),
    ["four", "three"],
  );
  log.add(entry("other", "outside"));
  assert.deepEqual(log.list("other").map((item) => item.callID), ["outside"]);
  assert.deepEqual(
    log.list("session").map((item) => item.callID),
    ["four", "three"],
  );
  assert.deepEqual(log.list("missing"), []);
});

test("formats reviewer calls and outcomes without request content", () => {
  assert.equal(
    reviewSummary(entry("session", "call")),
    "shell · allow · d3 (decision) · 420 ms",
  );
  assert.equal(
    reviewSummary(
      entry("session", "call", {
        reviewerType: "chat-completions",
        model: "fixture-chat",
        outcome: "session-paused",
        durationMs: 1250,
      }),
    ),
    "shell · allow (session paused) · fixture-chat (chat) · 1.3 s",
  );
  assert.equal(
    reviewSummary(
      entry("session", "call", {
        outcome: "reviewer-error",
        decision: undefined,
        effect: "ask",
        durationMs: 20,
      }),
    ),
    "shell · reviewer error · effect ask · d3 (decision) · 20 ms",
  );
  assert.equal(reviewTime("not a date"), "");
  assert.match(reviewTime("2026-01-02T03:04:05.000Z"), /^\d{2}:\d{2}:\d{2}$/);
});
