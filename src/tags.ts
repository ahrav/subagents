/** Matches `word` also with signs between its letters that nobody sees. */
const spread = (word: string): string => [...word].join("\\p{Cf}*");

/** The first sign of a tag that a result, a receipt or a wait begins or ends with. A model reads it as one also in capitals, with blanks or with signs that nobody sees. In `n <wait()` the name goes on, so that is code. */
const IMITATION = new RegExp(`<(?=[\\s\\p{Cf}/\\\\]*(?:${["subagent", "receipt", "wait"].map(spread).join("|")})(?:[\\s\\p{Cf}/\\\\>]|$))`, "giu");

/** Text that a child, a provider or a command wrote, with nothing in it that reads as the start or the end of a result. */
export const inert = (text: string): string => text.replace(IMITATION, "&lt;");

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };

const quoted = (value: string): string =>
  value
    .replace(/[\s\p{Cc}\p{Cf}]+/gu, " ")
    .trim()
    .replace(/[&<>"]/g, (sign) => ENTITIES[sign]!);

/** A fact in the head of a tag, as it was before `tag` wrote it. */
export const unquoted = (value: string): string => Object.entries(ENTITIES).reduceRight((text, [sign, entity]) => text.replaceAll(entity, sign), value);

/** Puts `body` into a tag with `facts` in its head. The tag ends where this one ends it, whatever the body and the facts hold. `inner` is a tag that this function wrote, and stands behind the body. */
export function tag(name: "subagent" | "receipt" | "wait", facts: Record<string, string>, body: string, inner = ""): string {
  const head = Object.entries(facts).map(([key, value]) => ` ${key}="${quoted(value)}"`);
  return `<${name}${head.join("")}>\n${inert(body)}\n${inner && `${inner}\n`}</${name}>`;
}
