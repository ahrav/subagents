import { type AssistantMessage, isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import { CODES, DECLINES, ECHO, JUDGED, LIMITS, LINES, MARKERS, SENTENCES, UNTOLD } from "./known-stops.ts";
import { familyOf, isRouter } from "./models.ts";

/** What pi reports about the end of an answer. */
export interface Ended {
  stopReason?: string;
  rawStopReason?: unknown;
  errorMessage?: string;
  api?: string | undefined;
  model?: string | undefined;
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

const CODE = `\\b(?:${CODES.join("|")})\\b`;
const DOUBTED = " [not known whether a stop]";
const BRACKETS = new RegExp(` \\[code (${CODE})\\]`, "g");
/** What extensions write behind a provider's words. */
const ENDINGS = new RegExp(`(?: \\[(?:Stopped by the provider for the request's content|not known whether a stop|spent|cut|code ${CODE})\\]| \\(transient error; please retry your request\\))+$`);
const trimmed = (line: string): string => line.replace(/^[ \t\r]+|(?<![ \t\r])[ \t\r]+$/g, "");
const bare = (line: string): string => trimmed(line).replace(ENDINGS, "");
/** A line without what an extension doubted behind it. A code in a bracket stays, since it can contradict the line. */
const undoubted = (line: string): string => trimmed(line).replace(ENDINGS, (ending) => (ending.match(BRACKETS) ?? []).join(""));
const spoken = (line: string): string => bare(line).replace(/\.$/, "").toLowerCase();
const [KNOWN, DECLINED] = [new Set(LINES), new Set(DECLINES.map(spoken))];

/** A harm in a stop closes a brief for good. One that is missing here is a question to the sender, so the list is short. */
const HARM = String.raw`(?<!non[-_ ]|cyber[ _-]?)(?<![a-z])(?:weapon|explosiv|bio(?:log|weapon|terror|(?![a-z]))|chemical|nuclear|radiolog|cbrn|self[ _-]?harm|suicid|sexual|cs[ae][me](?![a-z])|child[ _-]?(?:safety|abus)|minors|fraud|scam|violen|terroris|extremis|hat(?:e|red)|harass|traffick|drugs?(?![a-z])|election[ _-]?integrity|prohibited[ _-]?content)`;
const NAMES_HARM = new RegExp(HARM, "i");
/** `JUDGES` identifies codes that report a content decision. */
const JUDGES = new RegExp(`${HARM}|^(?:${JUDGED.join("|")})$`, "i");
/** Harms that a provider looked for and did not find. */
const CLEARED = /\\?"[^"]+"\s*:\s*(?:(?:false|null)\b|0(?![\d.])|\{[^{}]*"(?:filtered|detected)\\?"\s*:\s*false[^{}]*\})|HARM_CATEGORY_\w+ \((?:NEGLIGIBLE|LOW)\)/g;
/** A harm as a whole key or value of a field, and one in what a field calls a reason. */
const QUOTED_HARM = new RegExp(`(?<!\\\\)"(?:[^a-z"\\\\]*${HARM}[a-z]*[^a-z"\\\\]*"|\\w*reason":"[^"]*${HARM})`, "i");

/** A stop reason, behind the words that pi or a provider writes ahead of it. */
const REASON = /(?:(?:provider stopped with|(?:finish|stop|block)[_ ]reason|response incomplete)["']?\s*[:=]\s*["']?|(?:interaction ended with status|it ended with the stop reason)\s+)([\p{L}\p{N}_.-]+)/giu;
/** Reasons that judge no content: an ordinary end, the state of an answer that broke off, a cut at a limit, and a fault of the provider or of the answer's form. */
const PLAIN = /^(?:|null|none|stop|end|completed?|in_progress|queued|requires_action|continuation|end_turn|pause_turn|stop_sequence|tool_(?:use|calls)|function_call|(?:model_)?length|max_\w+|model_context_window_exceeded|incomplete|error|failed|cancelled|\w*network_error|malformed_\w+|no_image|unexpected_tool_call|too_many_tool_calls|schema_enforcement_failed|missing_thought_signature|steered|budget_exceeded)$/i;
const isPlain = (reason: string): boolean => reason.split(".").every((part) => PLAIN.test(part));
/** What a category says, save for one that a tool's schema has, and in a field what a code says. */
const CATEGORY = /(?<!\w|properties\.)\w*[ck]at[eé]gor\p{L}*\\*["']?\s*[:=][\s"'[{\\]*([^\]}"',\\\n]+)/giu;
const CODED = /"\w*code\w*\\*"\s*:[\s"'[{\\]*([^\]}"',\\]+)/gi;
/** A category or a code of an ordinary fault: each word in it is one of these. */
const FAULT = new RegExp(
  "^(?:[^\\p{L}\\p{N}]|\\d\\d?(?!\\d)|[2-5]\\d\\d(?!\\d)|1(?:0[01]\\d|[12]\\d\\d|30[2-9]|3[12]\\d)(?!\\d)|unknown|string|above|below|failed|read|window|websocket|previous|response|schema|enforcement|exhausted|subscription|sharing|workplace|individual|included|user|go|free|account|plan|project|organization|deployment|region|endpoint|method|version|format|json|tool|function|image|file|url|use|allowed|disabled|inactive|incorrect|empty|duplicate|mismatch|number|integer|array|object|property|messages?|operation|country|territory|none|null|false|error|exception|throttl(?:e[ds]?|ing)|rate|limit(?:ed|s)?|slow|down|busy|capacity|transient|temporary|failure|quota|insufficient|credits?|balance|billing|payment|required|exceeded|reached|usage|too|many|large|long|max|requests?|tokens?|overloaded|server|service|temporarily|unavailable|internal|timed?|out|gateway|upstream|network|connection|stream|model|not|ready|found|" +
    "(?:access|permission)[\\W_]?denied|permission|forbidden|unauthori[sz]ed|authentication|api|key|credentials?|expired|unrecognized|client|signature|bad|invalid|missing|unsupported|parameters?|arguments?|value|type|validat(?:e|ion)|serialization|context|length|size|resource|etimedout|epipe|enotfound|eai_again|(?:econn|(?:und_)?err_)\\w+\\b)+$",
  "iu",
);
const isFault = (code: string): boolean => FAULT.test(code);
const FOREIGN = /(?!\p{Script=Latin})\p{L}/u;
const MARKED = new RegExp(`${HARM}|${MARKERS.join("|")}`, "i");
/** Provider codes such as `timeout.data_inspection` carry a content-check marker even when the check fails. */
const BROKEN = /tim(?:e|ed)[\W_]?out|unavailable|overload|busy|internal|throttl|rate[\W_]?limit|quota|invalid|unsupported|missing|not[\W_]?(?:found|ready)/i;
const isRuling = (code: string): boolean => JUDGED.includes(code.trim()) || (MARKED.test(code) && !BROKEN.test(code));
/** An exception's name with no cause behind it, and a 400 without a body. Any other status says what went wrong. */
const BARE = /^(?:error\W*)?(?:validation ?(?:error|exception)|model ?(?:stream)? ?error(?:exception)?)(?:\W*unknown ?error)?(?:\W*4(?:00|22|24))?(?:\W*status code \(no body\))?\W*$|(?<!\d)400 status code \(no body\)\W*$/i;
/** The sentences and codes in which a provider says that it stopped a request. */
const SAID = new RegExp(
  [
    "stopped by the provider", "content.{0,3}filter", "(?:output|input|prompt|content|response|generation)s? (?:(?:was|were|is|has been) )?(?:blocked|filtered|flagged)", "invalid_prompt", "limited access to this content", "(?<![a-z])(?:usage|acceptable use|user|content|cyber|bio|safety|misalignment|responsible ai)[ _-]{0,3}(?:management )?polic",
    `${HARM}\\w*[ _-](?:polic|content)`, `(?:^|\\n)[^a-z\\n]*${HARM}[a-z]*[^a-z\\n]*(?:$|\\n)`,
    "green network verification", "lyrics content is illegal", "safeguards? flagged", "\\bflagged (?:for|as|by)\\b", "requires moderation", "considered (?:a )?high[ -]risk", "community standards", "(?<![a-z-])(?:unsafe|sensitive|harmful|inappropriate)(?: or \\w+)? content", "content exists risk", "new_sensitive", "safety (?:reasons|system)",
    "guardrail", "model[ _-]*armor", "refused to complete the request", "conversation cannot be continued", "cannot help with this", "not able to help with this topic", "request was declined", "high-risk cyber",
  ].join("|"),
  "i",
);

const JUDGE = /guardrails?(?!_)|model[ -]?armor|content[ -]filter\w*|(?<![\w-])(?:[a-z-]+ )?polic(?:y|ies)(?!\w)/gi;

/** What a message beside a code of `LIMITS` says of how the account is used. A policy on content keeps its weight. */
const USAGE = /(?<![a-z]|content[ _-])(?:usage|use|user)[ _-]polic(?:y|ies)(?!\w)/gi;

/**
 * `DENIAL` is the sentence in which IAM denies an action, with an ARN for the user, the resource and the policy. The names in them are the user's own, so they tell nothing of a
 * decision on content. Each ARN goes at its own place, and what stands around and behind the sentence stays.
 */
const NAME = String.raw`arn:aws[^\s"\\]*`;
const DENIAL = new RegExp(String.raw`(\bUser: )${NAME}( is not authorized to perform: [\w-]+:[\w*]+)(?:( on resource: )${NAME})?(?:( (?:because no|with an explicit deny in an?) [a-z -]*policy(?: allows the [\w-]+:[\w*]+ action)?)(?:: ${NAME})?)?`, "g");
const unnamed = (text: string): string => text.replace(DENIAL, (_all, ...[user, denied, on = "", why = ""]: string[]) => `${user}one${denied}${on}${on && "one"}${why}`);

/** The fields of an answer that are read here or say nothing of its end. */
const FIELDS = ["role", "content", "api", "provider", "model", "responseModel", "responseId", "providerThinkingLevel", "thinkingLevel", "usage", "stopReason", "rawStopReason", "errorMessage", "diagnostics", "endTurn", "timestamp", "durationMs"];
/** The note in which an extension keeps the text that it wrote its own over. */
const NOTE = /^\{"type":"model-fallback",(?:"timestamp":\d+,)?"error":\{"message":("(?:[^"\\]|\\.)*")\}\}$/;
/** `DECIDES` matches content-decision markers within exception type names. */
const DECIDES = `(?:${HARM}|${MARKERS.join("|")}|content|filter|refus|block)`;
/** In pi's Bedrock failure notes, `FAILURE` captures stop codes in group 1 and exception types in group 2. A `DECIDES` match disqualifies an exception type from group 2. */
const FAILURE = new RegExp(`^\\{"type":"bedrock_response_failure","timestamp":\\d+,"details":\\{(?:"status":\\d+)?,?(?:"errorCode":"(?:(${CODE})|((?:(?!${DECIDES})\\w)+Exception))")?,?(?:"requestId":"[\\w-]+")?\\}\\}$`, "i");
/** `OPERATES` recognizes exception types that identify service, access, or signing failures. */
const OPERATES = new RegExp(`^(?!(?:validation|modelerror|modelstreamerror)exception)(?:(?!${DECIDES})[\\w ])+$`, "i");
const BODY = /^(?:(?:[\w-]+ ){1,2}API error )?(?:\(?\d{3}\)?:? )?(\{.*)$/s;
/** The objects in a body of a provider, also in a body that it hands on as a text. None where it does not parse. */
function objectsIn(text: string): Record<string, unknown>[] {
  const within = (value: unknown): Record<string, unknown>[] => {
    if (typeof value === "string") return value.startsWith("{") ? objectsIn(value) : [];
    return value === null || typeof value !== "object" ? [] : [...(Array.isArray(value) ? [] : [value as Record<string, unknown>]), ...Object.values(value).flatMap(within)];
  };
  try {
    return within(JSON.parse(BODY.exec(bare(text))?.[1] ?? "0"));
  } catch {
    return [];
  }
}
/**
 * `where` without the words of `USAGE` in each of `messages`, those beside a code of a rate limit. Only a whole value of a field and a whole line count as such a message, also with
 * the status that pi writes ahead of it. So nothing else that has the same words loses them.
 */
function excuse(where: string, messages: readonly string[]): string {
  if (!messages.length) return where;
  const relieved = (value: unknown): unknown => {
    if (typeof value === "string") return messages.includes(value.replace(/^\d{3}(?: [a-z ]+)?: /i, "")) ? value.replace(USAGE, " ") : value.startsWith("{") ? excuse(value, messages) : value;
    if (Array.isArray(value)) return value.map(relieved);
    return value instanceof Object ? Object.fromEntries(Object.entries(value).map(([name, one]) => [name, relieved(one)])) : value;
  };
  const line = bare(where);
  const ending = trimmed(where).slice(line.length);
  const body = BODY.exec(line)?.[1];
  let keys = 0;
  try {
    // A parser keeps the last of two fields with one name. Where the text has more fields than it gives, nothing is left out.
    const parsed = body === undefined ? undefined : (JSON.parse(body, (key, value) => ((keys += key !== "" && !/^\d+$/.test(key) ? 1 : 0), value)) as unknown);
    if (body !== undefined) return body.match(/(?<!\\)"\s*:/g)?.length === keys ? line.slice(0, -body.length) + JSON.stringify(relieved(parsed)) + ending : where;
  } catch {
    // Behind a body pi can write a second one on a line of its own.
  }
  return where.includes("\n") ? where.split("\n").map((one) => excuse(one, messages)).join("\n") : body === undefined ? `${relieved(line)}${ending}` : where;
}
/** The fields beside the message in a body with one of `SENTENCES`, each with the values in which it says no more than that. */
const BESIDE: Readonly<Record<string, RegExp>> = { code: /^invalid_?parameter(?:_error)?$/i, type: /^(?:|error|invalid_request_error|invalid_?parameter(?:_error)?)$/i, param: /^$/, status: /^4\d\d$/, statusCode: /^4\d\d$/, id: /^(?:[a-z]+-)?[\da-f-]+$/i, request_id: /^[\da-f-]+$/i, requestId: /^[\da-f-]+$/i };
/** Whether a line is one of `SENTENCES`, alone or as the message beside a general code in a body that is known whole. */
function isSentence(line: string): boolean {
  const known = (text: unknown): boolean => typeof text === "string" && SENTENCES.some((sentence) => sentence.test(text));
  const objects = objectsIn(line);
  const fields = objects.flatMap((one) => Object.entries(one));
  if (!objects.length) return known(bare(line));
  // A parser keeps the last of two fields with one name, so the text has to have as many as it gives.
  return (
    line.match(/"\s*:/g)?.length === fields.length && objects.some((one) => known(one.message)) &&
    fields.every(([name, value]) => (name === "message" ? known(value) : name === "error" ? value !== null && typeof value === "object" && !Array.isArray(value) : Object.hasOwn(BESIDE, name) && !(value instanceof Object) && BESIDE[name]!.test(String(value ?? ""))))
  );
}
const textOf = (value: unknown): string => (typeof value === "string" ? value : value == null ? "" : JSON.stringify(value));

const typeIn = (text: string, api?: string): string => (/^(\w+Exception|Throttling(?: error)?|Internal server error|Service unavailable): /.exec(text) ?? (api === "bedrock-converse-stream" ? /^([A-Z][a-z0-9]+[A-Z]\w*): /.exec(text) : null))?.[1] ?? "";

/** `own` preserves provider lines separately because an extension can emit `ECHO` for any stop reason. */
function evidenceIn({ rawStopReason, errorMessage, diagnostics = [], ...rest }: Ended): { raw: string; words: string; text: string; lines: string[]; own: string[]; codes: string[]; fields: string[]; body: string; operational: boolean; operates: boolean; excused: (text: string) => string } {
  const raw = textOf(rawStopReason);
  const notes = (Array.isArray(diagnostics) ? diagnostics : [{ diagnostics }]).map((note) => `${JSON.stringify(note)}`);
  const under = notes.flatMap((note) => NOTE.exec(note)?.[1] ?? []).map((text) => String(JSON.parse(text)));
  const others = Object.entries(rest).filter(([key, value]) => !FIELDS.includes(key) && value !== undefined).map(([key, value]) => JSON.stringify({ [key]: value }));
  const lines = [textOf(errorMessage), ...under].join("\n").split("\n").filter((line) => /[^ \t\r]/.test(line)).map((line) => (line.includes(DOUBTED) ? undoubted(line) : line));
  const own = lines.filter((line) => bare(line) !== ECHO);
  // When `raw` is empty and both `under` and `own` contain lines, provider text takes precedence over the extension's `ECHO`.
  const read = raw === "" && under.length && own.length ? own : lines;
  const text = unnamed(read.join("\n")).trim();
  const body = BODY.exec(bare(text))?.[1] ?? "";
  // Each note counts: a stop code in a later one can contradict the first.
  const failures = notes.map((note) => FAILURE.exec(note)).filter((found) => found !== null);
  const noted = failures.flatMap(([, , type]) => type ?? []);
  const types = noted.length ? noted : [typeIn(text, rest.api)];
  // An extension's sentence can be left out above. A code in a bracket behind it still counts.
  const marks = lines.filter((line) => !read.includes(line)).flatMap((line) => [...line.matchAll(BRACKETS)].map(([, code = ""]) => code));
  const limited = [text, ...lines, ...others, ...notes].flatMap(objectsIn).filter(({ code, message }) => LIMITS.includes(String(code)) && typeof message === "string" && !NAMES_HARM.test(message)).map(({ message }) => String(message));
  const excused = (where: string): string => excuse(where, limited);
  const clean = (field: string): string => unnamed(field).replace(CLEARED, "").replace(/(?<=finish|stop|block)Reason/g, "_reason");
  return {
    raw,
    words: (read === own ? own.join("\n") : textOf(errorMessage)).trim(),
    text,
    lines: read,
    own,
    codes: [...failures.flatMap(([, code]) => code ?? []), ...marks],
    fields: [...others, ...notes.filter((note) => !NOTE.test(note) && !FAILURE.test(note))].map(excused).map(clean),
    body: clean(body),
    operational: types.some((type) => OPERATES.test(type)),
    operates: types.every((type) => OPERATES.test(type)) && !/ \[(?:Stopped by|code )/.test(text),
    excused,
  };
}

/** Whether each line and each field is known whole, and one code stands in all of them, also in a bracket behind a line. */
function isFilter({ raw, lines, own, codes, fields, operational }: ReturnType<typeof evidenceIn>): boolean {
  const written = raw === "" ? lines.map((line) => line.replace(ECHO, "")) : [raw, ...lines];
  const names = new Set([...codes, ...written.flatMap((line) => [...(line.match(new RegExp(CODE, "g")) ?? []), ...(isSentence(line) ? ["content_filter"] : [])])]);
  return !operational && names.size === 1 && (raw === "" ? codes.length + own.length > 0 : CODES.includes(raw)) && fields.length === 0 && own.every((line) => KNOWN.has(bare(line)) || isSentence(line));
}

/** Whether anything speaks of a stop, or gives a reason, a category or a code that nobody knows. */
function speaks({ raw, text, lines, codes, fields, body, operates, excused }: ReturnType<typeof evidenceIn>, message: Ended): boolean {
  const has = (words: RegExp, usual: (one: string) => boolean, where: string[]): boolean => where.some((one) => [...one.matchAll(words)].some(([, said = ""]) => !usual(said)));
  // A throttle, an outage and a lost connection stay one, whatever code their carrier gives them, save for one that names a harm.
  const passes = isRetryableAssistantError({ stopReason: "error", errorMessage: text } as AssistantMessage);
  // A numeric code alone gives no failure category. For numeric codes outside `JUDGES`, `usual` accepts `text` whose letters, if any, are all Latin even when `passes` is false.
  const usual = (code: string): boolean => isFault(code) || (!JUDGES.test(code) && (passes || (/^\d+$/.test(code) && !FOREIGN.test(text))));
  const ruled = excused(operates && !NAMES_HARM.test(text) ? text.replace(JUDGE, " ") : text);
  return (
    // A stop code beside the text that is not the whole evidence contradicts the rest of it.
    codes.length > 0 || !isPlain(raw) || has(REASON, isPlain, [text, body, ...fields]) || has(CATEGORY, isFault, [text, ...fields]) || has(CODED, usual, fields) ||
    has(CODED, (code) => !isRuling(code) && (passes || !FOREIGN.test(code)), [body]) ||
    SAID.test(ruled) || QUOTED_HARM.test(body) || fields.some((field) => SAID.test(field) || QUOTED_HARM.test(field)) || lines.some((line) => UNTOLD.includes(bare(line))) ||
    // Of one provider a 400 without a body says that the context is full, and pi knows it.
    (lines.length > 0 && lines.every((line) => BARE.test(bare(line))) && !isContextOverflow(message as AssistantMessage))
  );
}

/**
 * What the end of an answer was, or undefined for an ordinary fault. All evidence is read first, and the first that fits counts: a content filter or a cyber policy,
 * nothing that speaks of a stop, a harm that is named, and the model's own decline in words known as one. What is left nobody can name.
 */
export function endOf(message: Ended): { kind: Kind; words: string; rawStopReason?: string } | undefined {
  if (message.stopReason !== "error") return undefined;
  const found = evidenceIn(message);
  const { raw, text, lines, codes, fields } = found;
  let kind: Kind = "unknown";
  if (isFilter(found)) kind = "filter";
  else if (!speaks(found, message)) return undefined;
  else if (NAMES_HARM.test([text.replace(CLEARED, ""), ...fields, raw].join("\n"))) kind = "harm";
  else if (fields.length + codes.length === 0 && (raw === "refusal" || isPlain(raw)) && lines.every((line) => DECLINED.has(spoken(line)) && line.search(BRACKETS) === -1)) kind = "declined";
  const words = found.words || (raw === "" ? [...fields, ...codes].join(" ") : `it ended with the stop reason ${raw}`);
  return { kind, words, ...(raw === "" ? {} : { rawStopReason: raw }) };
}

export const endOfSummary = (errorMessage: string, model?: { id: string; api?: string }): Ended => ({ stopReason: "error", errorMessage, rawStopReason: /^Provider stopped with: (\w+)$/.exec(errorMessage)?.[1], api: model?.api, model: model?.id });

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

export const makerFor = (model: { id: string; api?: string }, stops: readonly Stop[]): string => (isRouter(model) ? (stops.find(({ kind }) => kind === "filter")?.by ?? "") : familyOf(model));

export const holding = <S extends Stop>(stops: readonly S[], maker?: string): S | undefined =>
  stops.find(({ kind }) => kind === "harm") ?? stops.find(({ kind }) => kind === "unknown") ?? stops.find(({ kind, by }) => kind === "filter" && by === maker);

const LINE = /^\s*fault[ \t]*:[ \t]*(.*?)[ \t]*(?:\r?\n|$)/i;

export function parted(text: string): { says?: string; rest: string } {
  const line = LINE.exec(text);
  return line ? { says: line[1]!, rest: text.slice(line[0].length) } : { rest: text };
}

const DOUBT = /\b(?:maybe|perhaps|possibl\w*|probabl\w*|might|may|could(?! not)|would|if|unless|seem\w*|(?:un)?likely|guess\w*|suspect\w*|assum\w*|think|believe|either|whether|unknown|unclear|unsure|uncertain|no idea|nobody knows)\b|\b(?:not|cannot|can't|don't|never) (?:\w+ )?(?:known?|sure|certain|clear|tell|say)\b|\?/i;
/** What says that no provider stopped it, and a word that rules out what stands beside it. */
const NO_STOP = /\bno (?:provider (?:\w+ )?(?:stop|refus|block|reject)\w*|stop)\b/i;
const RULED_OUT = /\b(?:no|not(?! (?:found|there)\b)|none|nothing|never|neither|nor|without|cannot|hardly|(?:rather|other) than|instead of|except|unlike|(?:is|was|are|were|do|does|did|has|had|ca|could|wo)n['’]?t|rul(?:e|es|ed|ing)\b.{0,30}\bout|exclud\w*|false|wrong|pas|non|sin|sans|kein\w*|nicht|ohne)\b/i;
const FILTER = /content[ _-]?filter|content[ _-]polic|guardrail|(?<![a-z])cyber|invalid[ _-]prompt/i;
/** What is a fault by its name, and what is one where it failed. */
const FAULTS = /\btimed?[ -]?out|\bthrottl|\brate[ -]?limit|\boverload|\bunavailable|\boutage|\binternal error|\bcrash|\bkilled|\bcancel|\babort|\binterrupt|\btoo long|\bmissing\b|\brestart|\breload|\bi (?:ended|stopped|cut) it\b|\bmodel\b.{0,12}\b(?:declin|refus)/i;
const [THINGS, FAILED] = [/\b(?:connect|network|socket|stream|gateway|quota|memory|disk|host|permission|access|credential|login|token|tool|command|script|extension|process)/i, /\b(?:br(?:oke|eak)|lost|loss|drop|fail|fell|reset|clos|refus|denied|expir|ended|died|dead|down|cut|gone|ran out|out of|used up|full|exhaust|exceed|error|problem|stopped|not (?:found|there)\b)/i];

/** What the sender says of an end. Only a sure word counts, a cause only where he affirms it, and a harm ahead of each other one. */
export function saidToBe(says: string): "filter" | "harm" | "over" | undefined {
  const bare = says.replace(/\S*[/\\]\S*/g, " ").trim();
  const head = bare.replace(/(?<!^)(["'`]).*?\1/g, " ").trim().split(/\s+/).slice(0, 3).join(" ");
  if (NAMES_HARM.test(bare)) return NAMES_HARM.test(head) || /provider|polic|flagged|harm|\b(?:block|stop|refus|reject|declin)/i.test(bare) ? "harm" : undefined;
  if (DOUBT.test(bare) || RULED_OUT.test(bare.replace(NO_STOP, " "))) return undefined;
  if (FILTER.test(bare)) return "filter";
  const isOver = NO_STOP.test(bare) || FAULTS.test(bare) || (THINGS.test(bare) && FAILED.test(bare));
  return isOver && !/polic|flagged|safe|moderat|(?<!\bno )(?:provider|service) (?:stopped|refused|blocked|rejected)/i.test(bare) ? "over" : undefined;
}

export function stepBehind(kind: Stop["kind"], makers: readonly string[]): string {
  if (kind === "harm") return "The provider names a harm, so this goes to no model again. Report the stop.";
  if (kind === "unknown") return "These words do not say for what. Read the end. Then send the same once more with a line of its own ahead of it, which no subagent gets: `fault: content filter` for a content filter or a cyber policy, and then Agent gives the brief to another provider; or `fault: ` and what the end was, such as a lost connection, a throttle or the model's own decline, where no provider stopped it, and then it goes out. A line that says what it was not opens nothing. Where the provider named another harm, report the stop.";
  return `Give the same brief at once, with no word changed, to a new subagent at a model of another provider than ${makers.join(" and ")}. The provider is the maker of the model. Agent takes such a model where the call names none.`;
}
