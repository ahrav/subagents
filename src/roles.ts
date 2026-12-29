import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR_NAME, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { type Effort, isEffort } from "./models.ts";

export interface Role {
  name: string;
  description: string;
  /** Model names in order of preference; the first usable one runs. */
  models: string[];
  thinking?: Effort;
  /** `other` picks a model outside the family of the work's author. */
  family?: "other";
  /** Tool names, or undefined for pi's own default set. */
  tools?: string[];
  /** Skill files or directories the child loads. `"all"` turns discovery on. */
  skills: "all" | string[];
  projectContext: boolean;
  /** `replace` makes the role text the whole system prompt; `append` adds it to pi's. */
  promptMode: "replace" | "append";
  /** False keeps the `Agent` tools out of the child, so it does its work itself. */
  delegates: boolean;
  prompt: string;
  file: string;
  /** True where the file lists extensions, which has no effect here. */
  lists: boolean;
  /** True for a file of the user's own directory. Only the user chooses a provider, so the models of another file name none. */
  ofUser: boolean;
}

/** Keys by which role files of other packages bound a role, each with the way to do that here. A role never runs without its bound. */
const BOUNDS: ReadonlyArray<readonly [key: string, way: string]> = [
  ["disallowed_tools", "Name the tools that it may use under tools."],
  ["disallowedTools", "Name the tools that it may use under tools."],
  ["excludeTools", "Name the tools that it may use under tools."],
  ["isolated", "Give it a short tools list."],
  ["extensions", "Give it a short tools list."],
  ["exclude_extensions", "Give it a short tools list."],
  ["permission", "Give it a short tools list."],
  ["max_turns", "Put the limit into its text."],
  ["toolBudget", "Put the limit into its text."],
];

/** An empty value, `none`, `false` and 0 set no bound. `extensions` is a bound where it turns every extension off. */
function binds(key: string, value: unknown): boolean {
  const word = String(value ?? "").trim();
  return key === "extensions" ? ["none", "false"].includes(word) || (Array.isArray(value) && !value.length) : !["", "none", "false", "0"].includes(word);
}

/** Thrown for a role that must not run. Its name is then taken from the roles of the earlier places too, since one of those can do more than this file allows. */
class Refused extends Error {
  readonly role: string;
  constructor(role: string, message: string) {
    super(message);
    this.role = role;
  }
}

export const PACKAGED = fileURLToPath(new URL("../agents", import.meta.url));

const list = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : typeof value === "string" ? value.split(",") : []).map((v) => v.trim()).filter(Boolean);

/** Reads one role file. Throws when it does not read, has no description or names an unknown effort level. */
export function parseRole(text: string, file: string): Role {
  const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(text);
  const name = typeof frontmatter.name === "string" && frontmatter.name ? frontmatter.name : path.basename(file, ".md");
  if (frontmatter.enabled === false || frontmatter.enabled === "false") throw new Refused(name, `${file}: the role "${name}" is turned off by enabled: false.`);
  const bound = BOUNDS.find(([key]) => binds(key, frontmatter[key]));
  if (bound) throw new Refused(name, `${file}: the role "${name}" does not run, since ${bound[0]} has no effect here. ${bound[1]}`);
  if (typeof frontmatter.description !== "string" || !frontmatter.description) throw new Refused(name, `${file}: a role needs a description`);
  const role: Role = {
    name,
    description: frontmatter.description.replace(/\s+/g, " ").trim(),
    models: list(frontmatter.model),
    skills: frontmatter.skills === true || frontmatter.skills === "all" ? "all" : list(frontmatter.skills),
    projectContext: frontmatter.inheritProjectContext !== false,
    promptMode: frontmatter.prompt_mode === "replace" ? "replace" : "append",
    delegates: frontmatter.delegates !== false,
    prompt: body.trim(),
    file,
    lists: !["", "true", "all"].includes(String(frontmatter.extensions ?? "")),
    ofUser: false,
  };
  const thinking = frontmatter.thinking;
  if (typeof thinking === "string" && thinking && thinking !== "inherit") {
    if (!isEffort(thinking)) throw new Refused(name, `${file}: thinking "${thinking}" is not a level`);
    role.thinking = thinking;
  }
  if (frontmatter.family === "other") role.family = "other";
  if (frontmatter.tools === "none") role.tools = [];
  else if (frontmatter.tools !== undefined && frontmatter.tools !== "*" && frontmatter.tools !== "all") role.tools = list(frontmatter.tools);
  return role;
}

/** The roles by name, those that must not run by name with the reason, and a line for each file or folder that gives none. */
export interface Roles {
  roles: Map<string, Role>;
  refused: Map<string, string>;
  problems: string[];
}

function readDir(dir: string, { roles, refused, problems }: Roles, ofUser = false): void {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".md")).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") problems.push(`${dir} does not read: ${(error as Error).message}`);
    return;
  }
  for (const name of names) {
    const file = path.join(dir, name);
    let text = "";
    try {
      text = fs.readFileSync(file, "utf8");
      const role = parseRole(text, file);
      roles.set(role.name, { ...role, ofUser });
      refused.delete(role.name);
    } catch (error) {
      const refusal = error instanceof Refused ? error : undefined;
      const message = refusal?.message ?? `${file} does not read: ${(error as Error).message}`;
      problems.push(message);
      // A file that does not parse can still have a line with its name ahead of its text.
      const head = /^---\r?\n([^]*?)\r?\n---/.exec(text)?.[1] ?? "";
      const declared = /^name:[ \t]*["']?([^"'\r\n]+?)["']?[ \t]*$/m.exec(head)?.[1];
      for (const role of refusal ? [refusal.role] : new Set([path.basename(name, ".md"), ...(declared ? [declared] : [])])) {
        roles.delete(role);
        refused.set(role, message);
      }
    }
  }
}

/**
 * A project role replaces a user role of the same name. A user role replaces one that another package brings, and that one replaces a role of this package.
 * A project keeps roles in `.agents/agents`, which other agent tools read too, and in pi's own directory, which wins.
 */
export function loadRoles(agentDir: string, cwd: string, trusted: boolean, fromPackages: readonly string[] = []): Roles {
  const into: Roles = { roles: new Map(), refused: new Map(), problems: [] };
  for (const dir of [PACKAGED, ...fromPackages]) readDir(dir, into);
  readDir(path.join(agentDir, "agents"), into, true);
  if (trusted) for (const dir of [".agents", CONFIG_DIR_NAME]) readDir(path.join(cwd, dir, "agents"), into);
  return into;
}
