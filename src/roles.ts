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
  prompt: string;
  file: string;
}

export const PACKAGED = fileURLToPath(new URL("../agents", import.meta.url));

const list = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : typeof value === "string" ? value.split(",") : []).map((v) => v.trim()).filter(Boolean);

/** Reads one role file. Throws when it has no description or names an unknown effort level. */
export function parseRole(text: string, file: string): Role {
  const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(text);
  const name = typeof frontmatter.name === "string" && frontmatter.name ? frontmatter.name : path.basename(file, ".md");
  if (typeof frontmatter.description !== "string" || !frontmatter.description) throw new Error(`${file}: a role needs a description`);
  const role: Role = {
    name,
    description: frontmatter.description.replace(/\s+/g, " ").trim(),
    models: list(frontmatter.model),
    skills: frontmatter.skills === true || frontmatter.skills === "all" ? "all" : list(frontmatter.skills),
    projectContext: frontmatter.inheritProjectContext !== false,
    promptMode: frontmatter.prompt_mode === "replace" ? "replace" : "append",
    prompt: body.trim(),
    file,
  };
  const thinking = frontmatter.thinking;
  if (typeof thinking === "string" && thinking && thinking !== "inherit") {
    if (!isEffort(thinking)) throw new Error(`${file}: thinking "${thinking}" is not a level`);
    role.thinking = thinking;
  }
  if (frontmatter.family === "other") role.family = "other";
  if (frontmatter.tools === "none") role.tools = [];
  else if (frontmatter.tools !== undefined && frontmatter.tools !== "*" && frontmatter.tools !== "all") role.tools = list(frontmatter.tools);
  return role;
}

function readDir(dir: string, into: Map<string, Role>, problems: string[]): void {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".md")).sort();
  } catch {
    return;
  }
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const role = parseRole(fs.readFileSync(file, "utf8"), file);
      into.set(role.name, role);
    } catch (error) {
      problems.push((error as Error).message);
    }
  }
}

/**
 * A project role replaces a user role of the same name. A user role replaces one that another package brings, and that one replaces a role of this package.
 * A project keeps roles in `.agents/agents`, which other agent tools read too, and in pi's own directory, which wins.
 */
export function loadRoles(agentDir: string, cwd: string, trusted: boolean, fromPackages: readonly string[] = []): { roles: Map<string, Role>; problems: string[] } {
  const roles = new Map<string, Role>();
  const problems: string[] = [];
  for (const dir of [PACKAGED, ...fromPackages]) readDir(dir, roles, problems);
  readDir(path.join(agentDir, "agents"), roles, problems);
  if (trusted) for (const dir of [".agents", CONFIG_DIR_NAME]) readDir(path.join(cwd, dir, "agents"), roles, problems);
  return { roles, problems };
}
