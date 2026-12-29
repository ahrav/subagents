import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Role } from "./roles.ts";

const BUILT_IN = new Set(["read", "bash", "edit", "write", "grep", "find", "ls"]);
export const AGENT_TOOLS = ["Agent", "steer_subagent", "get_subagent_result"];
export const OWN_TOOLS = [...AGENT_TOOLS, "wait_for"];

export interface ToolPlan {
  /** Values of `--tools`; undefined leaves pi's default set. */
  tools?: string[];
  /** Files of the extensions that provide the tools. */
  extensions: string[];
  env: Record<string, string>;
  /** Tools and skills the role names that this session does not have. */
  missing: string[];
  skills: string[];
}

/**
 * Finds what a role's tools and skills need in a child: which extensions to load and which names to allow.
 * `mcp:server` and `mcp:server/tool` name tools of the MCP adapter; the child registers those alone.
 */
export function planTools(role: Role, pi: Pick<ExtensionAPI, "getAllTools" | "getCommands">): ToolPlan {
  const plan: ToolPlan = { extensions: [], env: {}, missing: [], skills: [] };
  const known = new Map(pi.getAllTools().map((t) => [t.name, t.sourceInfo.path]));
  const load = (file: string | undefined): void => {
    if (file && !file.startsWith("builtin:") && !file.startsWith("<") && !plan.extensions.includes(file)) plan.extensions.push(file);
  };
  if (role.tools) {
    const names: string[] = [];
    const direct: string[] = [];
    for (const tool of role.tools) {
      if (tool.startsWith("mcp:")) {
        const [server = "", name] = tool.slice(4).split("/", 2);
        const adapter = known.get("mcp");
        if (!adapter) {
          plan.missing.push(tool);
          continue;
        }
        load(adapter);
        direct.push(name ? `${server}/${name}` : server);
        const prefix = server.replace(/-/g, "_");
        names.push(...(name ? [`${server}_${name}`, `${prefix}_${name}`, `mcp__${prefix}__${name}`] : [`${server}_*`, `${prefix}_*`, `mcp__${prefix}__*`]));
      } else if (OWN_TOOLS.includes(tool) || (BUILT_IN.has(tool) && !known.has(tool))) {
        names.push(tool);
      } else if (known.has(tool)) {
        names.push(tool);
        load(known.get(tool));
      } else {
        plan.missing.push(tool);
      }
    }
    if (direct.length) plan.env.MCP_DIRECT_TOOLS = direct.join(",");
    plan.tools = names;
  }
  if (role.skills !== "all" && role.skills.length) {
    const skills = new Map(pi.getCommands().filter((c) => c.source === "skill").map((c) => [c.name.replace(/^skill:/, ""), c.sourceInfo.path]));
    for (const skill of role.skills) {
      // A path can name any file, so only the user's own role gives one.
      const file = skill.startsWith("/") && role.ofUser ? skill : skills.get(skill);
      if (file) plan.skills.push(file);
      else plan.missing.push(`skill ${skill}`);
    }
  }
  return plan;
}
