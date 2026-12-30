import type { ExtensionAPI, ExtensionContext, MessageRenderOptions, Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type TUI, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { type Inbox, NOTICE } from "./inbox.ts";
import type { Child, Manager } from "./manager.ts";
import { baseName } from "./models.ts";
import { activity } from "./pass.ts";
import { age, ends, oneLine } from "./steps.ts";
import { unquoted } from "./tags.ts";
import type { Waits } from "./waits.ts";

const WIDGET = "subagents";
const PREVIEW_LINES = 6;

const modelName = (ref: string): string => baseName(ref.slice(ref.indexOf("/") + 1));

/** One line about a child, for the list tool and the command. */
export function describe(child: Child): string {
  const ran = child.ran ?? child;
  return `${child.name}: ${child.state}, ${age((child.endedAt ?? Date.now()) - child.startedAt)}, ${child.role}, ${modelName(ran.model)} ${ran.effort}. ${child.label}${child.pass ? `. Now: ${activity(child.pass.progress)}` : ""}`;
}

/** How many rows the strip may take: a small terminal keeps its rows for the conversation. */
export const stripRows = (rows: number): number => (rows < 16 ? 1 : rows < 30 ? 4 : 7);

const FRAMES = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const FRAME_MS = 120;
/** A step this long shows its own time, so that a long command reads as one. */
const LONG_STEP_MS = 5_000;

export interface StripState {
  children: readonly Child[];
  /** Commands of `wait_for`. */
  waits: readonly string[];
  /** Finished work that the session has not taken yet. */
  ready: number;
  session: Inbox["session"];
  /** Children that a tool call of the session is waiting for right now. */
  awaited: readonly Child[];
  /** Opens the screen. It is named until the user has opened the screen once. */
  key: string;
  now: number;
}

const several = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;
const and = (parts: string[]): string => parts.filter(Boolean).join(" and ");

/** The first row: who is at work, whether the session waits for them, and what happens when they are done. */
function headline(state: StripState, active: readonly Child[]): { text: string; more: string } {
  const { waits, ready, session, awaited } = state;
  const names = (children: readonly Child[]): string => (children.length === 0 ? "" : children.length === 1 ? children[0]!.name : several(children.length, "subagent"));
  const all = and([names(active), waits.length ? several(waits.length, "command") : ""]);
  const one = active.length + waits.length === 1;
  if (session === "held") {
    if (!all) return { text: `${several(ready, "result")} ready`, more: "Your next message brings them in." };
    return { text: `${all} still at work`, more: `You stopped this session. ${ready ? `${several(ready, "result")} and what follows` : "Results"} will come with your next message.` };
  }
  if (session === "idle") return { text: `Waiting for ${all}`, more: `This session goes on by itself when ${one ? "it is" : "one is"} done.` };
  if (awaited.length) return { text: `Waiting for ${names(awaited)}`, more: "" };
  return { text: `${all} at work`, more: "" };
}

/**
 * The strip above the prompt. Its first row says whether the session waits, with a mark that turns. A row for each child at work follows, with what it does,
 * for how long, and how far it is. When there are more than fit, the last row counts the rest. With a single row the first one stands alone.
 */
export function strip(state: StripState, width: number, rows: number, theme: Pick<Theme, "fg" | "bold">): string[] {
  const { children, waits, now } = state;
  const running = children.filter((c) => c.state === "running");
  const queued = children.filter((c) => c.state === "queued");
  const active = [...running, ...queued];
  const held = state.session === "held";
  if (active.length + waits.length === 0 && !(held && state.ready)) return [];
  const spin = theme.fg("accent", FRAMES[Math.floor(now / FRAME_MS) % FRAMES.length]!);
  const { text, more } = headline(state, active);
  const mark = active.length + waits.length ? spin : theme.fg("warning", "●");
  const head = `${mark} ${theme.fg(held ? "warning" : "accent", theme.bold(text))}`;
  const hint = state.key && theme.fg("dim", `${state.key} opens`);
  const full = more && visibleWidth(head) + visibleWidth(more) + visibleWidth(hint) + 5 <= width ? `${head}  ${theme.fg("muted", more)}` : head;
  const lines = [ends(full, hint, width)];
  if (rows === 1) return lines;
  const names = Math.min(24, Math.floor(width / 3), Math.max(0, ...running.map((c) => visibleWidth(c.name))));
  const body = running.map((c) => {
    const progress = c.pass?.progress;
    const step = progress ? now - progress.since : 0;
    const name = truncateToWidth(c.name, names, "…");
    const turns = c.pass?.spent.turns ?? 0;
    const time = theme.fg("dim", [turns && width >= 60 ? several(turns, "turn") : "", age(now - c.startedAt)].filter(Boolean).join(" · "));
    const long = step >= LONG_STEP_MS ? ` · ${age(step)}` : "";
    const does = truncateToWidth(oneLine(activity(progress)), Math.max(4, width - names - 6 - visibleWidth(time) - visibleWidth(long)), "…");
    return ends(`  ${name}${" ".repeat(names - visibleWidth(name))}  ${theme.fg("dim", does + long)}`, time, width);
  });
  body.push(...waits.map((w) => truncateToWidth(theme.fg("dim", `  ◷ ${oneLine(w)}`), width, "…")));
  const room = rows - 1;
  const shown = body.length + (queued.length ? 1 : 0) > room ? body.slice(0, room - 1) : body;
  const rest = [body.length > shown.length ? `${body.length - shown.length} more` : "", queued.length ? `${queued.length} in line` : ""].filter(Boolean).join(", ");
  return [...lines, ...shown, ...(rest ? [truncateToWidth(theme.fg("dim", `  ○ ${rest}`), width, "…")] : [])];
}

/**
 * Holds the strip in place. While the session waits, its mark turns at the pace of pi's own. While the session runs, pi draws often enough by itself, and one
 * redraw a second keeps the times right. With nothing at work no timer runs.
 */
export class Strip {
  private timer: NodeJS.Timeout | undefined;
  private pace = 0;
  private tui: TUI | undefined;
  private readonly state: () => StripState;

  constructor(ui: ExtensionContext["ui"], state: () => StripState) {
    this.state = state;
    ui.setWidget(WIDGET, (tui, theme) => {
      this.tui = tui;
      return { render: (width) => strip(this.state(), width, stripRows(tui.terminal.rows), theme), invalidate: () => {} };
    });
  }

  update(): void {
    this.tui?.requestRender();
    const { children, waits, session } = this.state();
    const busy = waits.length > 0 || children.some((c) => c.state === "running" || c.state === "queued");
    const pace = busy ? (session === "running" ? 1000 : FRAME_MS) : 0;
    if (pace === this.pace) return;
    this.close();
    this.pace = pace;
    if (pace) this.timer = setInterval(() => this.tui?.requestRender(), pace).unref();
  }

  close(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.pace = 0;
  }
}

/** A result as the user sees it: the head line and the first lines, or all of it when expanded. */
export function noticeText(content: string, options: Pick<MessageRenderOptions, "expanded" | "keyHint">, theme: Pick<Theme, "fg">): string {
  const lines = content.split("\n").filter((l) => !/^<(?:\/(?:subagent|wait)|\/?receipt)>$/.test(l));
  const styled = lines.map((line) => {
    const head = /^<(subagent|wait) (?:name|id)="([^"]*)"(?: state="([^"]*)")?(?:.*minutes="([^"]*)")?(?:.*(?:label|task)="([^"]*)")?/.exec(line);
    if (!head) return line;
    const [, , name = "", state = "", minutes, label = ""] = head;
    const colour = state === "failed" ? "error" : state === "stopped" ? "warning" : "success";
    return `${theme.fg(colour, "●")} ${unquoted(name)}${label && ` ${unquoted(label)}`} ${theme.fg("dim", [state, minutes && `${minutes} min`].filter(Boolean).join(", "))}`.trimEnd();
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

async function show(screen: Promise<typeof import("./screen.ts")>, ctx: ExtensionContext, manager: Manager, first?: string): Promise<void> {
  const { openScreen } = await screen;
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
  // A child has no screen, so it starts without it. The main session loads it now, since the files can be of another version by the time that it opens.
  const screen = import("./screen.ts");
  screen.catch(() => {});
  pi.registerMessageRenderer(NOTICE, (message, options, theme) => new Text(noticeText(typeof message.content === "string" ? message.content : "", options, theme), options.outputPad, 0));
  if (key) pi.registerShortcut(key as Parameters<typeof pi.registerShortcut>[0], { description: "Open the subagents screen", handler: (ctx) => (ctx.mode === "tui" ? show(screen, ctx, manager) : undefined) });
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
        else if (ctx.mode === "tui") await show(screen, ctx, manager, verb ? manager.find(verb).id : undefined);
        else list();
      } catch (error) {
        ctx.ui.notify((error as Error).message, "error");
      }
    },
  });
}
