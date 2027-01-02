/** The codes by which a provider says that its content filter or its cyber policy stopped a request. */
export const CODES: readonly string[] = ["content_filter", "content_filtered", "content_policy_violation", "cyber_policy", "guardrail_intervened", "invalid_prompt"];

/** An extension can write this line over an end of any kind. So it names a filter only beside the typed reason of the same answer, or beside a text or a code of the provider. */
export const ECHO = "Provider stopped with: content_filtered";

/** The lines of such a stop, each of them whole and as pi hands it on. Add a line as it stands, where it names a filter and no harm. A stop with a line that is missing here is a question to the sender. */
export const LINES: readonly string[] = [
  ...CODES.flatMap((code) => [`Provider stopped with: ${code}`, `Provider finish_reason: ${code}`]).filter((line) => line !== ECHO),
  "Validation error: The model returned the following errors: cyber_policy: This request has been flagged for potentially high-risk cyber activity. Learn more here: https://platform.openai.com/docs/guides/safety-checks/cybersecurity",
  "Validation error: The model returned the following errors: invalid_prompt: The model rejected this prompt.",
  "Validation error: The model returned the following errors: invalid_prompt: Your request was flagged as potentially violating our usage policy. Please try again with a different prompt.",
];

/**
 * The sentences by which Alibaba Model Studio reports a decision of its content filter under the general code `InvalidParameter`. Each matches a whole message, and the words
 * that can stand ahead of it are from a closed list. So a message with any other word is a question to the sender.
 */
export const SENTENCES: readonly RegExp[] = [
  /^(?:(?:the )?(?:(?:input|output|image|video|audio|text|prompt|content|data) )+)?does not comply with green network verification\.?$/i,
  /^lyrics content is illegal(?: and cannot be used for music generation)?\.?$/i,
];

/** The lines in which a model declines by itself. Other words beside a typed refusal can tell of a stop, so they are a question to the sender. */
export const DECLINES: readonly string[] = [
  "The model refused to complete the request", "This conversation cannot be continued", "I cannot help with this", "We are not able to help with this topic", "Your request was declined",
  "Provider stopped with: refusal", "Provider finish_reason: refusal", "it ended with the stop reason refusal",
];

/** Z.ai documents `1301`, and MiniMax documents `1026`, `1027`, `1040` and `1046`. Each code indicates a content decision. */
export const JUDGED: readonly string[] = ["1301", "1026", "1027", "1040", "1046"];

/** The codes of a rate limit or a used quota at Z.ai. The sentence of `1313` speaks of a "Fair Usage Policy", which is about the account and not about the content. */
export const LIMITS: readonly string[] = ["1302", "1303", "1305", "1308", "1310", "1313", "1316", "1317", "1318", "1319", "1320", "1321"];

/** `MARKERS` matches content-decision codes such as `moderation_blocked`. */
export const MARKERS: readonly string[] = [
  "guardrail", "moderat", "safety", "cyber", "sensitive", "infring", "risk[\\W_]?detect", "inspection[\\W_]?failed", "polic(?:y|ies)[\\W_]?violat",
  "(?:content|prompt|input|output|request|response|generation|rule|role)[\\W_]?(?:filter|flag|polic|refus|block)",
];

/** Lines of an end whose cause nobody can tell, a stop or a lost connection. */
export const UNTOLD: readonly string[] = ["Bedrock stream ended without a stop reason"];
