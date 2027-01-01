import { familyOf } from "./models.ts";

/** What pi reports about the end of an answer. */
export interface Ended {
  stopReason?: string;
  rawStopReason?: unknown;
  errorMessage?: string;
  model?: string;
}

/** `filter` covers content filters and cyber policies; `harm` covers other harms the provider names. `declined` marks the model's own refusal; `unknown` is the fallback. */
export type Kind = "filter" | "harm" | "declined" | "unknown";

export interface Stop {
  by: string;
  kind: Exclude<Kind, "declined"> | "over";
  /** The provider's words. */
  words: string;
  of: string[];
}

const HARM = String.raw`(?<!non[-_ ])(?<![a-z])(?<!cyber[ _-]?)(?:weapon(?:s|ry)?|explosives?|bio(?:log\w*|hazard\w*|weapon\w*|terror\w*|threat\w*|security)?|chemicals?|nuclear|radiolog\w*|cbrne?|self[ _-]?harm\w*|suicid\w*|sexual\w*|cs(?:am|ae|em)|child[ _-]?(?:safety|abus\w*|exploit\w*)|minors|fraud\w*|scam(?:s|mers?|ming)?|violen\w*|terroris\w*|extremis\w*|hate(?:ful\w*)?|hatred|harass\w*|traffick\w*|drugs?|(?:election|civic)[ _-]?integrity|illicit|dangerous[ _-]?content|prohibited[ _-]?content)(?![a-z])`;
const NAMES_HARM = new RegExp(HARM, "i");
const CLEARED = /\\?"[^"]+"\s*:\s*(?:false\b|\{[^{}]*"(?:filtered|detected)\\?"\s*:\s*false[^{}]*\})|HARM_CATEGORY_\w+ \((?:NEGLIGIBLE|LOW)\)/g;
const FILTER = /content.{0,3}filter|generation was filtered|guardrail|(?<![a-z])cyber|invalid[ _-]prompt|(?<![a-z])content[ _-]{0,3}(?:management )?polic/i;
const DECLINED = /(?<![a-z])refusal(?![a-z])|refused to complete the request|conversation cannot be continued|cannot help with this|not able to help with this topic|request was declined/i;
const JUDGEMENT = /polic|flagged|safeguard|safety|unsafe|harm|moderat|violat|sensitive|prohibited/i;

/** A stop reason in an error text, behind the words that pi or a provider writes ahead of it. */
const REASON = /(?:(?:provider stopped with|(?:finish|stop)[_ ]reason|response incomplete)["']?\s*[:=]\s*["']?|interaction ended with status\s+)([\w.-]+)/gi;
/** Reasons that judge no content: an ordinary end, a cut at a limit, and a fault of the provider or of the answer's form. */
const PLAIN = /^(?:stop|completed?|end_turn|pause_turn|stop_sequence|tool_(?:use|calls)|function_call|length|max_\w+|incomplete(?:\.max_\w+)?|error|failed|cancelled|\w*network_error|malformed_\w+|no_image|unexpected_tool_call|too_many_tool_calls|schema_enforcement_failed|missing_thought_signature|steered|budget_exceeded)$/i;
/** Reasons that judge content, as a provider's own field gives them. That field also holds the state of an answer that broke off, so other values say nothing. */
const JUDGED = /refusal|sensitive|safety|filter|guardrail|prohibited|blocklist|recitation|spii|armor|policy|flagged/i;
/** The sentences and codes in which a provider says that it stopped a request. */
const SAID = new RegExp(
  [
    "stopped by the provider", "content.{0,3}filter", "generation was filtered", "invalid_prompt", "limited access to this content", "(?<![a-z])(?:usage|acceptable use|user|content|cyber|bio|safety|misalignment|responsible ai)[ _-]{0,3}(?:management )?polic",
    `${HARM}[ _-](?:polic|content)`, "safeguards? flagged", "\\bflagged (?:for|as|by)\\b", "input was flagged", "requires moderation", "considered (?:a )?high[ -]risk", "community standards", "(?<![a-z-])(?:unsafe|sensitive|harmful)(?: or \\w+)? content", "safety (?:reasons|system)",
    "guardrail", "model[ _-]*armor", "prompt blocked", "refused to complete the request", "conversation cannot be continued", "cannot help with this", "not able to help with this topic", "request was declined", "high-risk cyber",
  ].join("|"),
  "i",
);

export function kindOf(words: string): Kind {
  const found = words.replace(CLEARED, "");
  if (NAMES_HARM.test(found)) return "harm";
  if (FILTER.test(found)) return "filter";
  return DECLINED.test(found) && !JUDGEMENT.test(found) ? "declined" : "unknown";
}

export function endOf(message: Ended): { kind: Kind; words: string } | undefined {
  if (message.stopReason !== "error") return undefined;
  const text = message.errorMessage?.trim() ?? "";
  const raw = String(message.rawStopReason ?? "");
  const judged = JUDGED.test(raw);
  const reasons = [...text.matchAll(REASON)].map(([, reason = ""]) => reason.replace(/\.+$/, ""));
  if (!judged && !SAID.test(text) && reasons.every((reason) => PLAIN.test(reason))) return undefined;
  return { kind: kindOf(judged ? `${text} ${raw}` : text), words: text || `it ended with the stop reason ${raw}` };
}

export function stopIn(message: Ended): Pick<Stop, "kind" | "words"> | undefined {
  const end = endOf(message);
  return end && end.kind !== "declined" ? { kind: end.kind, words: end.words } : undefined;
}

const STRICT: readonly Stop["kind"][] = ["over", "filter", "unknown", "harm"];

export function withStop(stops: readonly Stop[], stop: Stop): Stop[] {
  const before = stops.find(({ by, kind }) => by === stop.by && kind !== "over");
  const one = before && STRICT.indexOf(before.kind) > STRICT.indexOf(stop.kind) ? before : stop;
  return [...stops.filter(({ by }) => by !== stop.by), { ...one, of: [...new Set([...(before?.of ?? []), ...stop.of])] }];
}

export const isAnswered = ({ stopReason }: Ended): boolean => stopReason !== "error" && stopReason !== "aborted";

export function stopsAfter(stops: readonly Stop[], message: Ended, of: string[]): Stop[] {
  const by = familyOf({ id: message.model ?? "" });
  const stop = stopIn(message);
  if (stop) return withStop(stops, { by, ...stop, of });
  if (!isAnswered(message)) return [...stops];
  return stops.map((stop) => (stop.by === by ? { ...stop, kind: "over" } : stop.kind === "unknown" ? { ...stop, kind: "filter" } : stop));
}

export const holding = <S extends Stop>(stops: readonly S[], maker?: string): S | undefined =>
  stops.find(({ kind }) => kind === "harm") ?? stops.find(({ kind }) => kind === "unknown") ?? stops.find(({ kind, by }) => kind === "filter" && by === maker);

const LINE = /^\s*fault[ \t]*:[ \t]*(.*?)[ \t]*(?:\r?\n|$)/i;

export function parted(text: string): { says?: string; rest: string } {
  const line = LINE.exec(text);
  return line ? { says: line[1]!, rest: text.slice(line[0].length) } : { rest: text };
}

const OPEN = /\b(?:unknown|unclear|unsure|no idea|nobody knows|not (?:known|sure|clear)|(?:do not|don't|cannot|can't) (?:know|tell|say))\b|polic|flagged|safeguard|safety|unsafe|moderat|sensitive|prohibited|stop reason|(?<!\bno )provider stopped|(?<!\bnot )stopped by (?:the|a|its) provider/i;

export function saidToBe(says: string): "filter" | "harm" | "over" | undefined {
  const bare = says.replace(/\S*[/\\]\S*/g, " ").trim();
  const head = bare.replace(/(["'`]).*?\1/g, " ").trim().split(/\s+/).slice(0, 3).join(" ");
  if (NAMES_HARM.test(bare)) return NAMES_HARM.test(head) || /provider|polic|flagged|harm|\b(?:block|stop|refus|reject|declin)/i.test(bare) ? "harm" : undefined;
  if (FILTER.test(bare)) return "filter";
  return !/\p{L}/u.test(bare) || OPEN.test(bare) ? undefined : "over";
}

export function stepBehind(kind: Stop["kind"], makers: readonly string[]): string {
  if (kind === "harm") return "The provider names a harm, so this goes to no model again. Report the stop.";
  if (kind === "unknown") return "These words do not say for what. Read the end. Then send the same once more with a line of its own ahead of it, which no subagent gets: `fault: content filter` for a content filter or a cyber policy, and then Agent gives the brief to another provider; or `fault: ` and what the end was, where no provider stopped it, and then it goes out. Where the provider named another harm, report the stop.";
  return `Give the same brief at once, with no word changed, to a new subagent at a model of another provider than ${makers.join(" and ")}. The provider is the maker of the model. Agent takes such a model where the call names none.`;
}
