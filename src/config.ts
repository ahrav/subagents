import * as fs from "node:fs";
import * as path from "node:path";

export interface Config {
  /** Children running at once; launches above it wait in line. */
  maxConcurrent: number;
  /** How many levels of children may exist below the main session. */
  maxDepth: number;
  /** Extensions each child loads: every one the parent would load, or the listed files and directories. */
  extensions: "all" | string[];
  /** A child whose model sends no byte for this long is stopped. Tool runs and announced retry delays do not count. */
  stallMinutes: number;
  /** The session hears once of a child's command that takes longer than this. The command goes on. */
  commandMinutes: number;
  /** Models tried in this order for a role that names none, and for a second family. */
  models: string[];
  /** Key that opens the screen from the prompt. An empty text binds none. */
  key: string;
  /** Per-role defaults that take the place of the role file's. */
  roles: Record<string, { model?: string; thinking?: string }>;
}

export const DEFAULTS: Config = {
  maxConcurrent: 16,
  maxDepth: 2,
  extensions: "all",
  stallMinutes: 20,
  commandMinutes: 30,
  models: [],
  key: "alt+w",
  roles: {},
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((v) => typeof v === "string");
const isTime = (value: unknown): value is number => typeof value === "number" && value > 0;
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 1;

const CHECKS: { [K in keyof Config]: [(value: unknown) => value is Config[K], string] } = {
  maxConcurrent: [isCount, "a whole number from 1"],
  maxDepth: [isCount, "a whole number from 1"],
  extensions: [(v): v is "all" | string[] => v === "all" || isStrings(v), '"all" or a list of paths'],
  stallMinutes: [isTime, "a positive number"],
  commandMinutes: [isTime, "a positive number"],
  models: [isStrings, "a list of model names"],
  key: [(v): v is string => typeof v === "string", "a key such as alt+w, or an empty text"],
  roles: [
    (v): v is Config["roles"] => isObject(v) && Object.values(v).every((r) => isObject(r) && Object.entries(r).every(([k, x]) => (k === "model" || k === "thinking") && typeof x === "string")),
    "an object of { model?, thinking? } by role name",
  ],
};

/** `blocked` says why no child may start: the settings are there, and which extensions they allow in a child is not known. */
export interface Loaded {
  config: Config;
  problems: string[];
  blocked?: string;
}

/** Reads `subagents.json`. A key that is unknown or malformed keeps its default and is named in `problems`; a malformed `extensions` blocks too. */
export function parseConfig(text: string, file: string): Loaded {
  const problems: string[] = [];
  const config: Config = { ...DEFAULTS };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return blocked(`${file}: ${(error as Error).message}`);
  }
  if (!isObject(raw)) return blocked(`${file}: expected an object`);
  const take = <K extends keyof Config>(key: K, value: unknown): void => {
    const [check, expected] = CHECKS[key];
    if (check(value)) config[key] = value;
    else problems.push(`${file}: "${key}" must be ${expected}`);
  };
  for (const [key, value] of Object.entries(raw)) {
    if (Object.hasOwn(CHECKS, key)) take(key as keyof Config, value);
    else problems.push(`${file}: unknown key "${key}"`);
  }
  const unknown = Object.hasOwn(raw, "extensions") && !CHECKS.extensions[0](raw.extensions);
  return { config, problems, ...(unknown ? { blocked: `${file}: "extensions" must be ${CHECKS.extensions[1]}` } : {}) };
}

const blocked = (why: string): Loaded => ({ config: { ...DEFAULTS }, problems: [why], blocked: why });

export function loadConfig(agentDir: string): Loaded {
  const file = path.join(agentDir, "subagents.json");
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    return code === "ENOENT" ? { config: { ...DEFAULTS }, problems: [] } : blocked(`${file} cannot be read: ${message}`);
  }
  const loaded = parseConfig(text, file);
  if (loaded.config.extensions !== "all") {
    const home = process.env.HOME ?? "";
    loaded.config.extensions = loaded.config.extensions.map((entry) => path.resolve(agentDir, entry.replace(/^~(?=\/)/, home)));
    for (const entry of loaded.config.extensions) if (!fs.existsSync(entry)) loaded.problems.push(`${file}: extension ${entry} does not exist`);
  }
  return loaded;
}
