import type { ExtensionAPI, ExtensionContext, MessageRenderOptions, Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type TUI, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { NOTICE } from "./inbox.ts";
import type { Child, Manager } from "./manager.ts";
import { baseName } from "./models.ts";
import { openScreen } from "./screen.ts";
import { age, ends, oneLine } from "./steps.ts";
import type { Waits } from "./waits.ts";

const WIDGET = "subagents";
const PREVIEW_LINES = 6;

const modelName = (ref: string): string => baseName(ref.slice(ref.indexOf("/") + 1));

/** One line about a child, for the list tool and the command. */
export function describe(child: Child): string {
  const doing = child.pass?.progress.doing;
  const ran = child.ran ?? child;
  return `${child.name}: ${child.state}, ${age((child.endedAt ?? Date.now()) - child.startedAt)}, ${child.role}, ${modelName(ran.model)} ${ran.effort}. ${child.label}${doing ? `. Now: ${doing}` : ""}`;
}

/** How many rows the strip may take: a small terminal keeps its rows for the conversation. */
export const stripRows = (rows: number): number => (rows < 16 ? 1 : rows < 30 ? 3 : 6);

/**
 * The strip above the prompt: one row for each child at work, with what it does and for how long. Names share a column, and the time stands at the right edge.
 * When there are more than fit, the last row counts the rest. With a single row it is a summary. `key` is named until the user has opened the screen once.
 */
export function strip(children: readonly Child[], waits: readonly string[], width: number, rows: number, theme: Pick<Theme, "fg">, key: string): string[] {
  const running = children.filter((c) => c.state === "running");
  const queued = children.filter((c) => c.state === "queued").length;
  const total = running.length + queued + waits.length;
  if (total === 0) return [];
  const hint = key && theme.fg("dim", `${key} opens`);
  const count = (n: number, what: string): string => (n ? `${n} ${what}` : "");
  if (rows === 1 && total > 1) return [ends(`${theme.fg("accent", "●")} ${[count(running.length, "at work"), count(queued, "in line"), count(waits.length, waits.length === 1 ? "wait" : "waits")].filter(Boolean).join(", ")}`, hint, width)];
  const names = Math.min(24, Math.floor(width / 3), Math.max(0, ...running.map((c) => visibleWidth(c.name))));
  const lines = running.map((c) => {
    const { phase, doing } = c.pass?.progress ?? { phase: "starting", doing: "" };
    const now = phase === "waiting" ? "waiting" : phase === "starting" ? "starting" : doing || "thinking";
    const name = truncateToWidth(c.name, names, "…");
    return ends(`${theme.fg("accent", "●")} ${name}${" ".repeat(names - visibleWidth(name))}  ${theme.fg("dim", oneLine(now))}`, theme.fg("dim", age(Date.now() - c.startedAt)), width);
  });
  lines.push(...waits.map((w) => truncateToWidth(theme.fg("dim", `◷ ${oneLine(w)}`), width, "…")));
  const shown = lines.length + (queued ? 1 : 0) > rows ? lines.slice(0, rows - 1) : lines;
  const rest = [count(lines.length - shown.length, "more"), count(queued, "in line")].filter(Boolean).join(", ");
  if (rest) return [...shown, ends(theme.fg("dim", `○ ${rest}`), hint, width)];
  return hint && shown.length < rows ? [...shown, ends("", hint, width)] : shown;
}

/** Holds the strip in place and redraws it once a second while there is something to show. No timer runs otherwise. */
export class Strip {
  private timer: NodeJS.Timeout | undefined;
  private tui: TUI | undefined;
  private readonly rows: (width: number, height: number, theme: Theme) => string[];
  private readonly busy: () => boolean;

  constructor(ui: ExtensionContext["ui"], busy: () => boolean, rows: (width: number, height: number, theme: Theme) => string[]) {
    this.busy = busy;
    this.rows = rows;
    ui.setWidget(WIDGET, (tui, theme) => {
      this.tui = tui;
      return { render: (width) => this.rows(width, tui.terminal.rows, theme), invalidate: () => {} };
    });
  }

  update(): void {
    this.tui?.requestRender();
    if (!this.busy()) this.close();
    else this.timer ??= setInterval(() => this.update(), 1000).unref();
  }

  close(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }
}

/** A result as the user sees it: the head line and the first lines, or all of it when expanded. */
export function noticeText(content: string, options: Pick<MessageRenderOptions, "expanded" | "keyHint">, theme: Pick<Theme, "fg">): string {
  const lines = content.split("\n").filter((l) => !/^<\/(subagent|wait)>$/.test(l));
  const styled = lines.map((line) => {
    const head = /^<(subagent|wait) (?:name|id)="([^"]*)"(?: state="([^"]*)")?(?:.*minutes="([^"]*)")?(?:.*label="([^"]*)")?/.exec(line);
    if (!head) return line;
    const [, , name = "", state = "", minutes, label] = head;
    const colour = state === "failed" ? "error" : state === "stopped" ? "warning" : "success";
    return `${theme.fg(colour, "●")} ${name}${label ? ` ${label}` : ""} ${theme.fg("dim", [state, minutes && `${minutes} min`].filter(Boolean).join(", "))}`.trimEnd();
  });
  if (options.expanded || styled.length <= PREVIEW_LINES) return styled.join("\n");
  return [...styled.slice(0, PREVIEW_LINES), theme.fg("dim", `${styled.length - PREVIEW_LINES} more lines, ${options.keyHint("app.tools.expand", "to expand")}`)].join("\n");
}

interface Drawn {
  args: Record<string, unknown>;
  expanded: boolean;
  isError: boolean;
}

/** A call as the user sees it: who is meant and what for. The brief or the command follows when expanded. */
export function callText(tool: string, context: Pick<Drawn, "args" | "expanded">, theme: Pick<Theme, "fg" | "bold">): string {
  const { args } = context;
  const word = (key: string): string => (typeof args[key] === "string" ? oneLine(args[key] as string) : "");
  const line = (title: string, ...facts: string[]): string => [theme.fg("toolTitle", theme.bold(title)), ...facts.filter(Boolean)].join(" ");
  const dim = (value: string): string => value && theme.fg("dim", value);
  const more = (key: string): string => (context.expanded && typeof args[key] === "string" ? `\n${theme.fg("toolOutput", args[key] as string)}` : "");
  if (tool === "Agent") {
    const how = args.resume ? "goes on" : args.pair ? "on two model families" : args.against ? `checks ${word("against")}` : "";
    return line(word("name") || word("resume") || word("subagent_type") || "worker", word("description"), dim(how)) + more("prompt");
  }
  if (tool === "steer_subagent") return line(args.mode === "stop" ? "stop" : "tell", theme.fg("accent", word("agent_id")), context.expanded ? "" : word("message")) + more("message");
  if (tool === "get_subagent_result") return line(args.wait ? "wait for" : "look at", theme.fg("accent", word("agent_id") || "all subagents"));
  if (args.cancel) return line("cancel", theme.fg("accent", word("cancel")));
  return line("wait for", word("label") || word("command") || "nothing new", dim(typeof args.every === "number" ? `every ${age(args.every * 1000)}` : "")) + more("command");
}

/** What came back. The sentences that only tell the model what happens next are left out. */
export function resultText(content: string, context: Pick<Drawn, "expanded" | "isError"> & Pick<MessageRenderOptions, "keyHint">, theme: Pick<Theme, "fg">): string {
  if (context.isError) return theme.fg("error", content);
  const kept = content.split("\n").filter((l) => !/^(The result will arrive as a message\.|.* You will be woken\.)$/.test(l)).join("\n").trim();
  return /^<(subagent|wait) /m.test(kept) ? noticeText(kept, context, theme) : theme.fg("dim", noticeText(kept, context, { fg: (_colour, value) => value }));
}

/** How pi draws a tool of this package. */
export function drawn(tool: string): Pick<ToolDefinition<any, any, any>, "renderCall" | "renderResult"> {
  return {
    renderCall: (args, theme, context) => new Text(callText(tool, { args: (args ?? {}) as Record<string, unknown>, expanded: context.expanded }, theme), 0, 0),
    renderResult: (result, options, theme, context) => {
      const content = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
      return new Text(resultText(content, { expanded: options.expanded, isError: context.isError, keyHint: context.keyHint.bind(context) }, theme), 0, 0);
    },
  };
}

const USAGE = "/subagents opens the screen. Also: /subagents <name>, tell <name> <message>, stop <name>, run <role> <brief>, roles";

/** Asks for a role and a brief, and starts a child on it. */
async function start(ctx: ExtensionContext, manager: Manager): Promise<string | undefined> {
  const { roles } = manager.roles();
  const choice = await ctx.ui.select("Role", [...roles.values()].map((r) => `${r.name}: ${r.description}`));
  if (choice === undefined) return undefined;
  const role = choice.slice(0, choice.indexOf(":"));
  const prompt = (await ctx.ui.editor(`Brief for the ${role}. It sees this text alone.`))?.trim();
  if (!prompt) return undefined;
  return run(manager, role, prompt);
}

function run(manager: Manager, role: string, prompt: string): string | undefined {
  return manager.launch({ role, prompt, label: oneLine(prompt).slice(0, 60) }).children[0]?.id;
}

async function show(ctx: ExtensionContext, manager: Manager, first?: string): Promise<void> {
  manager.screenSeen = true;
  for (let id = first; ; ) {
    const outcome = await openScreen(ctx, manager, id);
    if (outcome.kind === "close") return;
    try {
      id = await start(ctx, manager);
    } catch (error) {
      ctx.ui.notify((error as Error).message, "error");
    }
  }
}

export function registerView(pi: ExtensionAPI, manager: Manager, waits: Waits, key: string): void {
  pi.registerMessageRenderer(NOTICE, (message, options, theme) => new Text(noticeText(typeof message.content === "string" ? message.content : "", options, theme), options.outputPad, 0));
  if (key) pi.registerShortcut(key as Parameters<typeof pi.registerShortcut>[0], { description: "Open the subagents screen", handler: (ctx) => (ctx.mode === "tui" ? show(ctx, manager) : undefined) });
  pi.registerCommand("subagents", {
    description: "Watch, read, message, stop and start subagents",
    getArgumentCompletions: (prefix) => {
      const names = manager.list().map((c) => c.name);
      const working = manager.list().filter((c) => c.state === "running" || c.state === "queued").map((c) => c.name);
      const all = [...names, ...names.map((n) => `tell ${n} `), ...working.map((n) => `stop ${n}`), ...[...manager.roles().roles.keys()].map((r) => `run ${r} `), "roles"];
      return all.filter((v) => v.startsWith(prefix)).map((value) => ({ value, label: value.trim() }));
    },
    handler: async (args, ctx) => {
      const [verb = "", name = "", ...rest] = args.trim().split(/\s+/);
      const text = args.trim().slice(verb.length).trim().slice(name.length).trim();
      const list = (): void => ctx.ui.notify([...manager.list().slice(-30).map((c) => `${describe(c)}\n  ${manager.file(c) ?? "no session yet"}`), ...waits.list()].join("\n") || "No subagent has been started.", "info");
      try {
        if (verb === "stop") {
          const child = manager.find(name);
          await manager.stop(child, "the user stopped it");
          manager.tell(child);
          ctx.ui.notify(`${child.name} is ${child.state}.`, "info");
        } else if (verb === "tell") {
          if (!text) throw new Error(USAGE);
          ctx.ui.notify(await manager.steer(manager.find(name), text, false), "info");
        } else if (verb === "run") {
          if (rest.length === 0) throw new Error(USAGE);
          run(manager, name, text);
        } else if (verb === "roles") {
          const { roles, problems } = manager.roles();
          ctx.ui.notify([...[...roles.values()].map((r) => `${r.name}: ${r.models.join(", ") || "session model"} ${r.thinking ?? ""} (${r.file})`), ...problems].join("\n"), "info");
        } else if (verb === "help") ctx.ui.notify(USAGE, "info");
        else if (ctx.mode === "tui") await show(ctx, manager, verb ? manager.find(verb).id : undefined);
        else list();
      } catch (error) {
        ctx.ui.notify((error as Error).message, "error");
      }
    },
  });
}
