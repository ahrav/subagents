import type { ExtensionAPI, ExtensionContext, MessageRenderOptions, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { NOTICE } from "./inbox.ts";
import type { Child, Manager } from "./manager.ts";
import { baseName } from "./models.ts";
import type { Waits } from "./waits.ts";

const WIDGET = "subagents";
const ROWS = 8;
const PREVIEW_LINES = 6;

const modelName = (ref: string): string => baseName(ref.slice(ref.indexOf("/") + 1));

function age(from: number, to = Date.now()): string {
  const seconds = Math.max(0, Math.round((to - from) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

/** One line about a child, for the list tool and the command. */
export function describe(child: Child): string {
  const doing = child.pass?.progress.doing;
  const ran = child.ran ?? child;
  return `${child.name}: ${child.state}, ${age(child.startedAt, child.endedAt)}, ${child.role}, ${modelName(ran.model)} ${ran.effort}. ${child.label}${doing ? `. Now: ${doing}` : ""}`;
}

/** The rows of the widget: running children first, then those in line, then waits. */
export function widgetRows(children: readonly Child[], waits: readonly string[], theme: Pick<Theme, "fg">): string[] {
  const rows = [
    ...children
      .filter((c) => c.state === "running")
      .map((c) => {
        const doing = c.pass?.progress.phase === "waiting" ? "waiting" : (c.pass?.progress.doing ?? "");
        return `${theme.fg("accent", "●")} ${c.name} ${theme.fg("dim", `${age(c.startedAt)} ${modelName(c.model)} ${doing || c.label}`)}`;
      }),
    ...children.filter((c) => c.state === "queued").map((c) => `${theme.fg("dim", `○ ${c.name} in line`)}`),
    ...waits.map((w) => theme.fg("dim", `◷ ${w}`)),
  ];
  return rows.length > ROWS ? [...rows.slice(0, ROWS - 1), theme.fg("dim", `and ${rows.length - ROWS + 1} more, /subagents lists them`)] : rows;
}

/** Draws the widget once a second while there is something to show. No timer runs otherwise. */
export class Widget {
  private timer: NodeJS.Timeout | undefined;
  private readonly rows: (theme: Theme) => string[];
  private readonly ui: ExtensionContext["ui"];

  constructor(ui: ExtensionContext["ui"], rows: (theme: Theme) => string[]) {
    this.ui = ui;
    this.rows = rows;
  }

  update(): void {
    const rows = this.rows(this.ui.theme);
    this.ui.setWidget(WIDGET, rows.length ? rows : undefined);
    if (rows.length) {
      this.timer ??= setInterval(() => this.update(), 1000).unref();
    } else {
      this.close();
    }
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

export function registerView(pi: ExtensionAPI, manager: Manager, waits: Waits): void {
  pi.registerMessageRenderer(NOTICE, (message, options, theme) => new Text(noticeText(typeof message.content === "string" ? message.content : "", options, theme), options.outputPad, 0));
  pi.registerCommand("subagents", {
    description: "List subagents and waits. /subagents stop <name> ends one; /subagents roles lists the roles",
    getArgumentCompletions: (prefix) => {
      const all = ["roles", ...manager.list().filter((c) => c.state === "running" || c.state === "queued").map((c) => `stop ${c.name}`)];
      return all.filter((v) => v.startsWith(prefix)).map((value) => ({ value, label: value }));
    },
    handler: async (args, ctx) => {
      const [verb, ...rest] = args.trim().split(/\s+/);
      try {
        if (verb === "stop") {
          const child = manager.find(rest.join(" "));
          await manager.stop(child, "the user stopped it");
          manager.tell(child);
          return ctx.ui.notify(`${child.name} is ${child.state}.`, "info");
        }
        if (verb === "roles") {
          const { roles, problems } = manager.roles();
          return ctx.ui.notify([...[...roles.values()].map((r) => `${r.name}: ${r.models.join(", ") || "session model"} ${r.thinking ?? ""} (${r.file})`), ...problems].join("\n"), "info");
        }
        ctx.ui.notify([...manager.list().slice(-30).map((c) => `${describe(c)}\n  ${manager.file(c) ?? "no session yet"}`), ...waits.list()].join("\n") || "No subagent has been started.", "info");
      } catch (error) {
        ctx.ui.notify((error as Error).message, "error");
      }
    },
  });
}
