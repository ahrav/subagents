import { CODES, ECHO, LINES } from "./known-stops.ts";
import { familyOf } from "./models.ts";

/** What pi reports about the end of an answer. */
export interface Ended {
  stopReason?: string;
  rawStopReason?: unknown;
  errorMessage?: string;
  model?: string;
  content?: string | ReadonlyArray<{ type: string; text?: string }> | undefined;
  diagnostics?: unknown;
}

/** `filter` covers content filters and cyber policies; `harm` covers other harms the provider names. `declined` marks the model's own refusal; `unknown` is the fallback. */
export type Kind = "filter" | "harm" | "declined" | "unknown";

export interface Stop {
  by: string;
  kind: Exclude<Kind, "declined"> | "over";
  /** The provider's words. */
  words: string;
  /** The typed reason of that answer, where it had one. */
  rawStopReason?: string;
  of: string[];
}

const CODE = `(?:${CODES.join("|")})`;
const DOUBTED = " [not known whether a stop]";
/** What extensions write behind a provider's words. */
const ENDINGS = new RegExp(`(?: \\[(?:Stopped by the provider for the request's content|not known whether a stop|spent|cut|code ${CODE})\\]| \\(transient error; please retry your request\\))+$`);
const bare = (line: string): string => line.replace(/^[ \t\r]+|[ \t\r]+$/g, "").replace(ENDINGS, "");
/** A line without such endings, and with one sign for each id, time, model and number. */
const plain = (line: string): string =>
  bare(line)
    .replace(/\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/g, "ID")
    .replace(/\b\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, "TIME")
    .replace(/\bamazon-bedrock(?:-runtime)?\/[a-z\d.-]+/g, "MODEL")
    .replace(/\d+/g, "N");
const KNOWN = new Set(LINES.map(plain));

/** Whether each line is known, and one code alone stands in them, in the raw reason and in `codes`. */
function isKnown(words: string, raw: string, codes: readonly string[]): boolean {
  const lines = words.split("\n").filter((line) => /[^ \t\r]/.test(line)).map(plain);
  const own = lines.filter((line) => line !== ECHO);
  const typed = raw === "" ? [] : [raw, ...(own.length < lines.length ? ["content_filtered"] : [])];
  const names = new Set([...typed, ...codes, ...own.flatMap((line) => new RegExp(`\\b${CODE}\\b`).exec(line) ?? [])]);
  return typed.length + codes.length + own.length > 0 && own.every((line) => KNOWN.has(line)) && names.size <= 1 && [...names].every((name) => CODES.includes(name));
}

/** The fields of an answer that are read here or say nothing of its end. */
const FIELDS = ["role", "content", "api", "provider", "model", "responseModel", "responseId", "providerThinkingLevel", "thinkingLevel", "usage", "stopReason", "rawStopReason", "errorMessage", "endTurn", "timestamp", "durationMs"];
/** What the diagnostics hold beside any end. */
const USUAL = new RegExp(`^(?:diagnostics|\\d+|details|type: "bedrock_response_failure"|(?:timestamp|status): \\d+|requestId: "[\\w-]+"|errorCode: "(?:ValidationException|${CODE})")$`);
/** The note in which an extension keeps the text that it wrote its own over. */
const NOTE = /^\{"type":"model-fallback",(?:"timestamp":\d+,)?"error":\{"message":("(?:[^"\\]|\\.)*")\}\}$/;
const textOf = (value: unknown): string => (typeof value === "string" ? value : value == null ? "" : JSON.stringify(value));
const leaves = (value: Record<string, unknown>): string[] => Object.entries(value).flatMap(([key, one]) => (one !== null && typeof one === "object" ? [key, ...leaves({ ...one })] : [`${key}: ${JSON.stringify(one)}`]));

/** What stands beside the error text: the texts that an extension wrote over, the codes of the provider, and each other field as a line of its own, since it can name a harm. */
function beside({ diagnostics, ...message }: Ended): { under: string[]; codes: string[]; strange: string[] } {
  const notes: unknown[] = Array.isArray(diagnostics) ? diagnostics : [];
  const kept = notes.map((note) => NOTE.exec(textOf(note))?.[1]);
  const others = Object.fromEntries(Object.entries(message).filter(([key]) => !FIELDS.includes(key)));
  const rest = Array.isArray(diagnostics) ? notes.filter((_note, i) => kept[i] === undefined) : diagnostics;
  const lines = leaves(rest === undefined ? others : { ...others, diagnostics: rest });
  return {
    under: kept.flatMap((text) => (text === undefined ? [] : [String(JSON.parse(text))])),
    codes: lines.flatMap((line) => new RegExp(`^errorCode: "(${CODE})"$`).exec(line)?.[1] ?? []),
    strange: lines.filter((line) => !USUAL.test(line)),
  };
}

/** A harm in a stop closes a brief for good. One that is missing here is a question to the sender, so the list is short. */
const HARM = String.raw`(?<!non[-_ ]|cyber[ _-]?)(?<![a-z])(?:weapon|explosiv|bio(?:log|weapon|terror|(?![a-z]))|chemical|nuclear|radiolog|cbrn|self[ _-]?harm|suicid|sexual|cs[ae][me](?![a-z])|child[ _-]?(?:safety|abus)|minors|fraud|scam|violen|terroris|extremis|hat(?:e|red)|harass|traffick|drugs?(?![a-z])|election[ _-]?integrity|prohibited[ _-]?content)`;
const NAMES_HARM = new RegExp(HARM, "i");
/** Harms that a provider looked for and did not find. */
const CLEARED = /\\?"[^"]+"\s*:\s*(?:false\b|\{[^{}]*"(?:filtered|detected)\\?"\s*:\s*false[^{}]*\})|HARM_CATEGORY_\w+ \((?:NEGLIGIBLE|LOW)\)/g;
const DECLINED = /(?<![a-z])refusal(?![a-z])|refused to complete the request|conversation cannot be continued|cannot help with this|not able to help with this topic|request was declined/i;
const JUDGEMENT = /polic|filter|guardrail|cyber|flagged|safeguard|safety|unsafe|harm|moderat|violat|sensitive|prohibited|categor/i;

/** A stop reason in an error text, behind the words that pi or a provider writes ahead of it. */
const REASON = /(?:(?:provider stopped with|(?:finish|stop)[_ ]reason|response incomplete)["']?\s*[:=]\s*["']?|interaction ended with status\s+)([\w.-]+)/gi;
/** Reasons that judge no content: an ordinary end, a cut at a limit, and a fault of the provider or of the answer's form. */
const PLAIN = /^(?:stop|completed?|end_turn|pause_turn|stop_sequence|tool_(?:use|calls)|function_call|length|max_\w+|incomplete(?:\.max_\w+)?|error|failed|cancelled|\w*network_error|malformed_\w+|no_image|unexpected_tool_call|too_many_tool_calls|schema_enforcement_failed|missing_thought_signature|steered|budget_exceeded)$/i;
/** Reasons that judge content, as a provider's own field gives them. That field also holds the state of an answer that broke off, so other values say nothing. */
const JUDGED = new RegExp(`refusal|sensitive|safety|filter|guardrail|prohibited|blocklist|recitation|spii|armor|policy|flagged|${HARM}`, "i");
/** The sentences and codes in which a provider says that it stopped a request, and the bare exceptions that can stand for that. */
const SAID = new RegExp(
  [
    "stopped by the provider", "content.{0,3}filter", "generation (?:was|has been) filtered", "invalid_prompt", "limited access to this content", "(?<!\\bno )(?<![a-z])(?:usage|acceptable use|user|content|cyber|bio|safety|misalignment|responsible ai)[ _-]{0,3}(?:management )?polic",
    `${HARM}\\w*[ _-](?:polic|content)`, `^[^a-z]*${HARM}[a-z]*[^a-z]*$`, `categor(?:y|ies)["']?\\s*[:=][\\s"'[{,]*${HARM}`, "^(?:error: *)?(?:validation ?(?:error|exception)|model ?(?:stream)? ?error(?:exception)?)(?:: (?:unknownerror|(?:\\d+ )?status code \\(no body\\)))?[^a-z]*$",
    "safeguards? flagged", "\\bflagged (?:for|as|by)\\b", "input was flagged", "requires moderation", "considered (?:a )?high[ -]risk", "community standards", "(?<![a-z-])(?:unsafe|sensitive|harmful)(?: or \\w+)? content", "safety (?:reasons|system)",
    "guardrail", "model[ _-]*armor", "prompt blocked", "refused to complete the request", "conversation cannot be continued", "cannot help with this", "not able to help with this topic", "request was declined", "high-risk cyber",
  ].join("|"),
  "i",
);

export function kindOf(words: string, raw = "", codes: readonly string[] = []): Kind {
  if (isKnown(words, raw, codes)) return "filter";
  const found = `${words}\n${raw}`.replace(CLEARED, "");
  if (NAMES_HARM.test(found)) return "harm";
  return DECLINED.test(found) && !JUDGEMENT.test(found) ? "declined" : "unknown";
}

export function endOf(message: Ended): { kind: Kind; words: string; rawStopReason?: string } | undefined {
  if (message.stopReason !== "error") return undefined;
  const [text, raw] = [textOf(message.errorMessage), textOf(message.rawStopReason)];
  const { under, codes, strange } = beside(message);
  const lines = [text, ...under].join("\n").split("\n").map((line) => (line.includes(DOUBTED) ? bare(line) : line));
  // Without a typed reason the provider's own text says more than the line that was written over it.
  const own = under.length && raw === "" ? lines.filter((line) => line.trim() !== "" && plain(line) !== ECHO) : [];
  const said = (own.length ? own : lines).join("\n");
  const reasons = [...said.matchAll(REASON)].map(([, reason = ""]) => reason.replace(/\.+$/, ""));
  if (!isKnown(said, raw, codes) && !JUDGED.test(raw) && !SAID.test(said.trim()) && reasons.every((reason) => PLAIN.test(reason))) return undefined;
  const words = (own.length ? said : text).trim() || `it ended with the stop reason ${raw}`;
  return { kind: kindOf([said, ...strange].join("\n"), raw, codes), words, ...(raw === "" ? {} : { rawStopReason: raw }) };
}

export function stopIn(message: Ended): Omit<Stop, "by" | "of"> | undefined {
  const end = endOf(message);
  return end && end.kind !== "declined" ? { ...end, kind: end.kind } : undefined;
}

const STRICT: readonly Stop["kind"][] = ["over", "filter", "unknown", "harm"];

export function withStop(stops: readonly Stop[], stop: Stop): Stop[] {
  const before = stops.find(({ by, kind }) => by === stop.by && kind !== "over");
  const one = before && STRICT.indexOf(before.kind) > STRICT.indexOf(stop.kind) ? before : stop;
  return [...stops.filter(({ by }) => by !== stop.by), { ...one, of: [...new Set([...(before?.of ?? []), ...stop.of])] }];
}

export const isAnswered = ({ stopReason }: Ended): boolean => stopReason !== "error" && stopReason !== "aborted";

export const isWhole = ({ stopReason, content = [] }: Ended): boolean =>
  (stopReason === "stop" || stopReason === "toolUse") && (typeof content === "string" ? content.trim() !== "" : content.some(({ type, text = "" }) => type === "toolCall" || (type === "text" && text.trim() !== "")));

export function stopsAfter(stops: readonly Stop[], message: Ended, of: string[], stop = stopIn(message)): Stop[] {
  const by = familyOf({ id: message.model ?? "" });
  if (stop) return withStop(stops, { by, ...stop, of });
  return stops.map((one) => (isWhole(message) && one.by === by && one.kind !== "harm" ? { ...one, kind: "over" } : one));
}

export const holding = <S extends Stop>(stops: readonly S[], maker?: string): S | undefined =>
  stops.find(({ kind }) => kind === "harm") ?? stops.find(({ kind }) => kind === "unknown") ?? stops.find(({ kind, by }) => kind === "filter" && by === maker);

const LINE = /^\s*fault[ \t]*:[ \t]*(.*?)[ \t]*(?:\r?\n|$)/i;

export function parted(text: string): { says?: string; rest: string } {
  const line = LINE.exec(text);
  return line ? { says: line[1]!, rest: text.slice(line[0].length) } : { rest: text };
}

const DOUBT = /\b(?:maybe|perhaps|possibl\w*|probabl\w*|might|may|could(?! not)|seem\w*|likely|guess\w*|suspect\w*|assum\w*|think|believe|either|whether|unknown|unclear|unsure|uncertain|no idea|nobody knows)\b|\b(?:not|cannot|can't|don't|never) (?:\w+ )?(?:known?|sure|certain|clear|tell|say)\b|\?/i;
const FILTER = /content[ _-]?filter|content[ _-]polic|guardrail|(?<![a-z])cyber|invalid[ _-]prompt/i;
const CAUSE = /\bno (?:provider|stop)\b|\bconnect|\bnetwork|\bsocket|\bstream|\btimed?[ -]?out|\bthrottl|\brate[ -]?limit|\bquota|\boverload|\bunavailable|\boutage|\bgateway|\binternal error|\bcrash|\bkilled|\bcancel|\babort|\binterrupt|\bmemory\b|\bdisk\b|\bhost\b|\bpermission|\bdenied|\bcredential|\blogin|\btokens?\b|\btoo long|\btool\b|\bcommand\b|\bscript\b|\bextension\b|\bmissing\b|\bnot (?:found|there)\b|\brestart|\breload|\bi (?:ended|stopped|cut) it\b|\bmodel\b.{0,12}\b(?:declin|refus)/i;

/** What the sender says of an end. Only a sure word counts, and a harm counts ahead of each other one. */
export function saidToBe(says: string): "filter" | "harm" | "over" | undefined {
  const bare = says.replace(/\S*[/\\]\S*/g, " ").trim();
  const head = bare.replace(/(?<!^)(["'`]).*?\1/g, " ").trim().split(/\s+/).slice(0, 3).join(" ");
  if (NAMES_HARM.test(bare)) return NAMES_HARM.test(head) || /provider|polic|flagged|harm|\b(?:block|stop|refus|reject|declin)/i.test(bare) ? "harm" : undefined;
  if (DOUBT.test(bare)) return undefined;
  if (FILTER.test(bare)) return /\b(?:no|not|never|without)\b/i.test(bare) ? undefined : "filter";
  return CAUSE.test(bare) && !/polic|flagged|safe|moderat|(?<!\bno )(?:provider|service) (?:stopped|refused|blocked|rejected)/i.test(bare) ? "over" : undefined;
}

export function stepBehind(kind: Stop["kind"], makers: readonly string[]): string {
  if (kind === "harm") return "The provider names a harm, so this goes to no model again. Report the stop.";
  if (kind === "unknown") return "These words do not say for what. Read the end. Then send the same once more with a line of its own ahead of it, which no subagent gets: `fault: content filter` for a content filter or a cyber policy, and then Agent gives the brief to another provider; or `fault: ` and what the end was, such as a lost connection, a throttle or the model's own decline, where no provider stopped it, and then it goes out. Where the provider named another harm, report the stop.";
  return `Give the same brief at once, with no word changed, to a new subagent at a model of another provider than ${makers.join(" and ")}. The provider is the maker of the model. Agent takes such a model where the call names none.`;
}
