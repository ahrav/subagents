import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";

export type AnyModel = Model<Api>;
export type Effort = ModelThinkingLevel;

export const EFFORTS: readonly Effort[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export function isEffort(value: string): value is Effort {
  return (EFFORTS as readonly string[]).includes(value);
}

export function refOf(model: AnyModel): string {
  return `${model.provider}/${model.id}`;
}

/** The prefix of an id that says where its requests may go. */
const ROUTE = /^(global|us|eu|apac|jp|au)\./;

/** Drops the routing prefix and the vendor segment: `global.openai.gpt-6.2-astra` becomes `gpt-6.2-astra`. */
export function baseName(id: string): string {
  return id
    .toLowerCase()
    .replace(ROUTE, "")
    .replace(/^@?[a-z0-9-]*\//, "")
    .replace(/^(anthropic|openai|amazon|google|xai|x-ai|zai|z-ai|moonshotai|moonshot|deepseek|qwen|mistral|meta)[./]/, "");
}

const FAMILIES: ReadonlyArray<[RegExp, string]> = [
  [/claude/, "anthropic"],
  [/^(gpt|o\d|codex)/, "openai"],
  [/gemini|gemma/, "google"],
  [/grok/, "xai"],
  [/glm/, "zai"],
  [/kimi/, "moonshot"],
  [/ergo|nova/, "amazon"],
  [/deepseek/, "deepseek"],
  [/qwen/, "qwen"],
  [/mistral|codestral|devstral/, "mistral"],
  [/llama/, "meta"],
];

const ALIASES: Readonly<Record<string, string>> = { "x-ai": "xai", "z-ai": "zai", moonshotai: "moonshot", mistralai: "mistral", "meta-llama": "meta" };

/** Models trained by one lab share a family. A maker that the id names goes ahead of the model's name, and an unrecognized model without one is a family of its own. */
export function familyOf(model: Pick<AnyModel, "id">): string {
  const name = baseName(model.id);
  const id = model.id.toLowerCase().replace(ROUTE, "");
  const makers = id.split(/[/.]/).slice(0, -1).map((part) => ALIASES[part] ?? part);
  const named = makers.find((maker) => FAMILIES.some(([, family]) => family === maker));
  return named ?? FAMILIES.find(([pattern]) => pattern.test(name))?.[1] ?? /^@?([a-z0-9-]+)(?:\/|\.(?=[a-z]))/.exec(id)?.[1] ?? name;
}

/** What a host writes ahead of an id and what names no maker: the account at Fireworks, and the sign of OpenRouter for a newest version. */
const HOST = /^(?:accounts\/[^/]+\/(?:models|routers)\/|~)/;
/** Makers that `familyOf` does not tell by the name of a model. */
const MAKERS: ReadonlyArray<[RegExp, string]> = [
  [/minimax/, "minimax"],
  [/^nvidia[/.]|nemotron/, "nvidia"],
  [/magistral|ministral|voxtral/, "mistral"],
];

/** Who made a model, for the question whether a check runs at its author's maker. Records name a provider by `familyOf`, so those names stay as they are. */
export function makerOf(model: Pick<AnyModel, "id">): string {
  const id = model.id.toLowerCase().replace(HOST, "");
  return MAKERS.find(([pattern]) => pattern.test(id))?.[1] ?? familyOf({ id });
}

/** The names by which a check stays outside of a model: its family, and its maker behind a word and a space. No id has a space, so neither can pass for the other. */
export const namesOf = (model: Pick<AnyModel, "id">): string[] => [familyOf(model), `maker ${makerOf(model)}`];

export const isOf = (model: Pick<AnyModel, "id">, names: ReadonlySet<string>): boolean => namesOf(model).some((name) => names.has(name));

export const isRouter = ({ api }: { api?: string }): boolean => api === "pi-virtual";

/**
 * The order in which the extensions of a child may change its model, without the families in `apart`. `order` is the session's own, as words
 * `provider/id`. An order that is not known gives an empty one, which names no other model: without the variable an extension would take its own order,
 * with every family in it.
 */
export function orderApart(order: string | undefined, apart: readonly string[]): string {
  return (order ?? "")
    .split(/\s+/)
    .filter((ref) => ref && !isOf({ id: ref.slice(ref.indexOf("/") + 1) }, new Set(apart)))
    .join(" ");
}

/** The providers under which the user's extensions look for a model that their list names by its id alone, in their order. */
const LADDER_PROVIDERS = ["amazon-bedrock", "amazon-bedrock-runtime"];

/**
 * The words `provider/id` for the list of ids in model-ladder.json. Each id gets the first provider that `has` it, so no model stands in the order twice.
 * Undefined for a list that the extensions would read in another way than this.
 */
export function ladderOrder(ids: unknown, has: (provider: string, id: string) => boolean): string | undefined {
  if (!Array.isArray(ids) || !ids.length || !ids.every((id) => typeof id === "string" && /^[^\s,]+$/.test(id))) return undefined;
  return (ids as string[])
    .flatMap((id) => {
      const provider = LADDER_PROVIDERS.find((name) => has(name, id));
      return provider ? [`${provider}/${id}`] : [];
    })
    .join(" ");
}

export interface ModelRequest {
  text: string;
  effort?: Effort;
}

/** Splits `model:level`. A colon followed by anything else stays part of the model name. */
export function parseModelRequest(text: string): ModelRequest {
  const trimmed = text.trim();
  const colon = trimmed.lastIndexOf(":");
  const suffix = colon === -1 ? "" : trimmed.slice(colon + 1);
  return isEffort(suffix) ? { text: trimmed.slice(0, colon), effort: suffix } : { text: trimmed };
}

const loose = (text: string): string => text.toLowerCase().replace(/[\s._]+/g, "-");

/** Puts the caller's provider first, then `global.` routes, then the given order. */
function preferred(models: AnyModel[], provider: string | undefined): AnyModel {
  const rank = (m: AnyModel): number => (m.provider === provider ? 0 : 2) + (m.id.startsWith("global.") ? 0 : 1);
  return models.reduce((best, m) => (rank(m) < rank(best) ? m : best));
}

/**
 * Finds the one model `text` names among `usable`: by `provider/id`, by id, by base name, then by a part of the base name.
 * Two routes to the same model count as one. A text that fits several models throws with their names. A name ahead of the first slash is the provider,
 * and the brief goes to no other one. A route in the id, such as `us.` or `azure/`, holds in the same way. A text without a slash names no provider: with `near` it
 * can only be a model of `provider`.
 */
export function findModel(usable: readonly AnyModel[], text: string, provider?: string, near = false): AnyModel {
  const whole = usable.find((m) => refOf(m) === text);
  if (whole) return whole;
  const slash = text.indexOf("/");
  const place = slash === -1 ? undefined : text.slice(0, slash).toLowerCase();
  const open = usable.filter((m) => (place === undefined ? !near || m.provider === provider : m.provider.toLowerCase() === place));
  const exact = open.filter((m) => m.id === text);
  if (exact.length) return preferred(exact, provider);
  const id = text.slice(slash + 1).toLowerCase();
  const wanted = ROUTE.test(id) || id.includes("/") ? "" : loose(baseName(id));
  const named = open.filter((m) => loose(m.id) === loose(id) || loose(baseName(m.id)) === wanted);
  if (named.length) return preferred(named, provider);
  const partial = wanted ? open.filter((m) => loose(baseName(m.id)).includes(wanted)) : [];
  const names = [...new Map(partial.map((m) => [loose(baseName(m.id)), baseName(m.id)])).values()];
  if (names.length === 1) return preferred(partial, provider);
  if (names.length > 1) throw new Error(`Model "${text}" fits several: ${names.join(", ")}. Name one.`);
  const all = [...new Set(usable.map((m) => (place === undefined && !near ? baseName(m.id) : refOf(m))))].sort();
  throw new Error(`Model "${text}" is unavailable here. Available: ${all.join(", ") || "none"}.`);
}

/** The first of `names` that is usable and whose family is outside `avoid`. */
export function firstModel(usable: readonly AnyModel[], names: readonly string[], provider?: string, avoid: ReadonlySet<string> = new Set(), near = false): (ModelRequest & { model: AnyModel }) | undefined {
  for (const name of names) {
    const request = parseModelRequest(name);
    let model: AnyModel;
    try {
      model = findModel(usable, request.text, provider, near);
    } catch {
      continue;
    }
    if (!isOf(model, avoid)) return { ...request, model };
  }
  return undefined;
}

export interface EffortChoice {
  level: Effort;
  /** Set when the model lacks the level that was asked for. */
  asked?: Effort;
}

export function chooseEffort(model: AnyModel, asked: Effort): EffortChoice {
  const level = clampThinkingLevel(model, asked);
  return level === asked ? { level } : { level, asked };
}

/** One level down at a rate limit, and no lower than `high`; a run asked for at `high` or below keeps its level. */
export function stepDown(model: AnyModel, level: Effort): Effort | undefined {
  const floor = EFFORTS.indexOf("high");
  const levels = getSupportedThinkingLevels(model).filter((l) => EFFORTS.indexOf(l) >= floor);
  const below = levels.filter((l) => EFFORTS.indexOf(l) < EFFORTS.indexOf(level));
  return below.at(-1);
}
