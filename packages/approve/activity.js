const maxLoggedEntries = 100;
const maxReturnedEntries = 50;
const defaultReturnedEntries = 20;
const outcomeLabels = {
  reviewed: undefined,
  "session-paused": "session paused",
  "invocation-changed": "invocation changed",
  "timed-out": "timed out",
  "reviewer-error": "reviewer error",
};
const reviewerLabels = {
  systemone: "decision",
  "chat-completions": "chat",
};

/** Creates a bounded in-memory log of reviewer calls for one plugin location. */
export function createReviewLog(limit = maxLoggedEntries) {
  const entries = [];
  return {
    /** Appends an entry and drops the oldest entries beyond the configured limit. */
    add(entry) {
      entries.push(entry);
      if (entries.length > limit) entries.splice(0, entries.length - limit);
    },
    /** Returns matching entries newest first. Count is clamped to 1..50. */
    list(sessionID, count = defaultReturnedEntries) {
      const bounded = Math.min(
        Math.max(Math.trunc(Number(count)) || defaultReturnedEntries, 1),
        maxReturnedEntries,
      );
      return entries
        .filter((entry) => entry.sessionID === sessionID)
        .slice(-bounded)
        .reverse();
    },
  };
}

/** Formats a review entry without exposing request content. */
export function reviewSummary(entry) {
  const verdict = entry.decision ?? outcomeLabels[entry.outcome] ?? entry.outcome;
  const outcome = entry.decision ? outcomeLabels[entry.outcome] : undefined;
  const result = outcome ? `${verdict} (${outcome})` : verdict;
  const reviewer = `${entry.model} (${
    reviewerLabels[entry.reviewerType] ?? entry.reviewerType
  })`;
  return [
    entry.action,
    result,
    entry.effect !== entry.decision ? `effect ${entry.effect}` : undefined,
    reviewer,
    formatDuration(entry.durationMs),
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Formats an ISO timestamp as local `HH:MM:SS`, or an empty string when invalid. */
export function reviewTime(at) {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function formatDuration(durationMs) {
  if (!Number.isFinite(durationMs) || durationMs < 0) return "";
  if (durationMs < 1000) return `${Math.round(durationMs)} ms`;
  return `${(durationMs / 1000).toFixed(1)} s`;
}
