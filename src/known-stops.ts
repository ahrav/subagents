/** The codes by which a provider says that its content filter or its cyber policy stopped a request. */
export const CODES: readonly string[] = ["content_filter", "content_filtered", "content_policy_violation", "cyber_policy", "guardrail_intervened", "invalid_prompt"];

/** An extension can write this line over an end of any kind. So it names a filter only beside the typed reason of the same answer, or beside a text or a code of the provider. */
export const ECHO = "Provider stopped with: content_filtered";

/**
 * The lines of such a stop, each of them whole and as pi hands it on. Add a line as it stands, where it names a filter and no harm. An id, a time and a
 * number in it count as any other. A stop with a line that is missing here is a question to the sender.
 */
export const LINES: readonly string[] = [
  ...CODES.flatMap((code) => [`Provider stopped with: ${code}`, `Provider finish_reason: ${code}`]).filter((line) => line !== ECHO),
  "Validation error: The model returned the following errors: cyber_policy: This request has been flagged for potentially high-risk cyber activity. Learn more here: https://platform.openai.com/docs/guides/safety-checks/cybersecurity",
  "Validation error: The model returned the following errors: invalid_prompt: The model rejected this prompt.",
  "Validation error: The model returned the following errors: invalid_prompt: Your request was flagged as potentially violating our usage policy. Please try again with a different prompt.",
];
