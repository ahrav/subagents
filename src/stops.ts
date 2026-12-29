/** What pi reports about the end of an answer. */
export interface Ended {
  stopReason?: string;
  rawStopReason?: unknown;
  errorMessage?: string;
}

/** A stop reason in an error text, behind the words that pi or a provider writes ahead of it. */
const REASON = /(?:(?:provider stopped with|(?:finish|stop)[_ ]reason|response incomplete)["']?\s*[:=]\s*["']?|interaction ended with status\s+)([\w.-]+)/gi;
/** Reasons that judge no content: an ordinary end, a cut at a limit, and a fault of the provider or of the answer's form. */
const PLAIN = /^(?:stop|completed?|end_turn|pause_turn|stop_sequence|tool_(?:use|calls)|function_call|length|max_\w+|incomplete(?:\.max_\w+)?|error|failed|cancelled|\w*network_error|malformed_\w+|no_image|unexpected_tool_call|too_many_tool_calls|schema_enforcement_failed|missing_thought_signature|steered|budget_exceeded)$/i;
/** Reasons that judge content, as a provider's own field gives them. That field also holds the state of an answer that broke off, so other values say nothing. */
const JUDGED = /refusal|sensitive|safety|filter|guardrail|prohibited|blocklist|recitation|spii|armor|policy|flagged/i;
/** The sentences in which a provider says that it stopped a request. */
const SAID = new RegExp(
  [
    "stopped by the provider", "content.{0,3}filter", "\\b(?:usage|content|cyber|bio|safety|misalignment|responsible ai)[ _-]{0,3}(?:management )?polic", "safeguards? flagged",
    "\\bflagged (?:for|as|by)\\b", "guardrail", "model[ _-]*armor", "prompt blocked", "refused to complete the request", "high-risk cyber",
  ].join("|"),
  "i",
);

/**
 * The provider's words where it stopped a request for its content, and undefined for every other end. A stop reason that nobody knows counts as such a
 * stop, since a request that a provider stopped does not go out again.
 */
export function stopWords(message: Ended): string | undefined {
  if (message.stopReason !== "error") return undefined;
  const text = message.errorMessage?.trim() ?? "";
  const raw = String(message.rawStopReason ?? "");
  const reasons = [...text.matchAll(REASON)].map(([, reason = ""]) => reason.replace(/\.+$/, ""));
  if (!JUDGED.test(raw) && !SAID.test(text) && reasons.every((reason) => PLAIN.test(reason))) return undefined;
  return text || `it ended with the stop reason ${raw}`;
}

/** The stop that stands behind `message`, where `before` stood ahead of it. A fault and an abort answer nothing, so a stop outlasts them. */
export function standingStop(message: Ended, before: string | undefined): string | undefined {
  return stopWords(message) ?? (message.stopReason === "error" || message.stopReason === "aborted" ? before : undefined);
}
