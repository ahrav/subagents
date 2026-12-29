import type { ExtensionContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type Focusable, Input, type TUI, type TuiMouseEvent, type TuiMouseEventResult, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Child, Manager } from "./manager.ts";
import { baseName } from "./models.ts";
import { activity } from "./pass.ts";
import { Reader, type Row } from "./reader.ts";
import { age, clean, ends, markdown, oneLine } from "./steps.ts";
import { type Cell, type Ribbon, Transcript, ribbon } from "./transcript.ts";

const TICK_MS = 1000;
const LIVE_CHARS = 8_000;

export interface Layout {
  /** Columns of the list, or 0 when the run has the whole width. */
  list: number;
  /** Columns of the run, or 0 when the list has the whole width. */
  run: number;
  /** Rows between the top and the hint row. */
  body: number;
  /** Rows of the run's head: name, facts, ribbon. */
  head: 1 | 2 | 4;
}

const SPLIT_COLS = 104;
const LEAST_ROWS = 8;

/** Decides what a terminal of this size shows. Both panes need room for a list of names and for 70 columns of text. */
export function layout(cols: number, rows: number, reading: boolean): Layout {
  const body = Math.max(1, rows - 1);
  const head = rows >= 20 ? 4 : rows >= 12 ? 2 : 1;
  if (cols >= SPLIT_COLS) {
    const list = Math.min(44, Math.max(30, Math.floor(cols * 0.28)));
    return { list, run: cols - list - 3, body, head };
  }
  return reading ? { list: 0, run: cols, body, head } : { list: cols, run: 0, body, head };
}

const STATE = {
  running: { mark: "●", colour: "accent" },
  queued: { mark: "○", colour: "dim" },
  done: { mark: "✓", colour: "success" },
  failed: { mark: "✗", colour: "error" },
  stopped: { mark: "■", colour: "warning" },
} as const;

/** Marks outside the part of the run that is on screen. Changes and failures keep theirs. */
const LIGHT: Partial<Record<Cell["kind"], string>> = { model: "·", tool: "─" };
const RIBBON: Record<Cell["kind"], { mark: string; colour: "dim" | "muted" | "accent" | "success" | "error" }> = {
  idle: { mark: " ", colour: "dim" },
  model: { mark: "•", colour: "muted" },
  tool: { mark: "━", colour: "accent" },
  change: { mark: "◆", colour: "success" },
  error: { mark: "✗", colour: "error" },
};

/** Running ones first, then those in line, then the latest to end. */
export function inOrder(children: readonly Child[]): Child[] {
  const rank = (c: Child): number => (c.state === "running" ? 0 : c.state === "queued" ? 1 : 2);
  return children.toSorted((a, b) => rank(a) - rank(b) || (rank(a) === 2 ? (b.endedAt ?? 0) - (a.endedAt ?? 0) : a.startedAt - b.startedAt));
}

const modelName = (ref: string): string => baseName(ref.slice(ref.indexOf("/") + 1));
const money = (cost: number): string => (cost === 0 ? "" : cost < 0.01 ? "<$0.01" : `$${cost.toFixed(2)}`);
const pad = (text: string, width: number): string => text + " ".repeat(Math.max(0, width - visibleWidth(text)));

export type Outcome = { kind: "close" } | { kind: "new" };

interface Binding {
  keys: string[];
  /** What the hint row shows for the keys. */
  hint: string;
  label: string;
  /** Which pane the keys work in. */
  where: "list" | "run" | "both";
  when?: () => boolean;
  run(): void;
}

interface View {
  transcript: Transcript;
  reader: Reader;
  ribbon?: { version: number; width: number; at: number; value: Ribbon };
}

/** The screen of `/subagents`: every subagent on one side, the run of the chosen one on the other. */
export class Screen implements Component, Focusable {
  focused = false;
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly keys: KeybindingsManager;
  private readonly manager: Manager;
  private readonly finish: (outcome: Outcome) => void;
  private readonly views = new Map<string, View>();
  private readonly bindings: Binding[];
  private chosen: string | undefined;
  private reading = false;
  private listTop = 0;
  private prompt: { kind: "tell" | "search"; input: Input } | undefined;
  private found: { query: string; steps: number[]; busy: boolean } | undefined;
  private confirmStop = "";
  private notice = "";
  private help = false;
  private unwatch: (() => void) | undefined;
  private readonly timer: NodeJS.Timeout;
  private readonly offChange: () => void;
  private areas: { layout: Layout; rows: Row[]; listRows: string[]; runRow: number; ribbonRow: number } | undefined;

  constructor(tui: TUI, theme: Theme, keys: KeybindingsManager, manager: Manager, finish: (outcome: Outcome) => void, start?: string) {
    this.tui = tui;
    this.theme = theme;
    this.keys = keys;
    this.manager = manager;
    this.finish = finish;
    const on = (): boolean => this.child !== undefined;
    const works = (): boolean => this.child?.state === "running" || this.child?.state === "queued";
    const jump = (by: 1 | -1, test: Parameters<Reader["seek"]>[1], what: string): void => {
      const step = this.reader?.seek(by, test);
      if (step === undefined) this.notice = `No ${by === 1 ? "later" : "earlier"} ${what}.`;
      else this.reader?.select(step, Date.now());
    };
    const failed: Parameters<Reader["seek"]>[1] = (s) => s.kind === "error" || s.tool?.result?.error === true;
    const wrote: Parameters<Reader["seek"]>[1] = (s) => s.tool?.name === "edit" || s.tool?.name === "write";
    this.bindings = [
      { keys: ["enter", "right", "l"], hint: "enter", label: "read", where: "list", when: on, run: () => this.read(true) },
      { keys: ["enter", "space"], hint: "enter", label: "open or fold", where: "run", when: on, run: () => this.reader?.toggle(this.reader.selected, Date.now()) },
      { keys: ["s"], hint: "s", label: "send a message", where: "both", when: on, run: () => this.ask("tell") },
      { keys: ["x"], hint: "x", label: "stop", where: "both", when: works, run: () => this.stop() },
      { keys: ["/"], hint: "/", label: "find", where: "run", when: on, run: () => this.ask("search") },
      { keys: ["n"], hint: "n N", label: "next match", where: "run", when: () => this.found !== undefined, run: () => jump(1, (_s, i) => this.found?.steps.includes(i) ?? false, "match") },
      { keys: ["shift+n"], hint: "", label: "", where: "run", when: () => this.found !== undefined, run: () => jump(-1, (_s, i) => this.found?.steps.includes(i) ?? false, "match") },
      { keys: ["e"], hint: "e E", label: "next failure", where: "run", when: on, run: () => jump(1, failed, "failure") },
      { keys: ["shift+e"], hint: "", label: "", where: "run", when: on, run: () => jump(-1, failed, "failure") },
      { keys: ["w"], hint: "w W", label: "next change", where: "run", when: on, run: () => jump(1, wrote, "change") },
      { keys: ["shift+w"], hint: "", label: "", where: "run", when: on, run: () => jump(-1, wrote, "change") },
      { keys: ["g", "home"], hint: "g G", label: "start, end", where: "run", when: on, run: () => this.reader?.select(0, Date.now()) },
      { keys: ["shift+g", "end"], hint: "", label: "", where: "run", when: on, run: () => this.reader?.select(Infinity, Date.now()) },
      { keys: ["tab"], hint: "tab", label: "next subagent", where: "run", run: () => this.pick(1) },
      { keys: ["shift+tab"], hint: "", label: "", where: "run", run: () => this.pick(-1) },
      { keys: ["a"], hint: "a", label: "new subagent", where: "list", run: () => this.finish({ kind: "new" }) },
      { keys: ["?"], hint: "?", label: "all keys", where: "both", run: () => (this.help = !this.help) },
    ];
    this.chosen = start ?? inOrder(manager.list())[0]?.id;
    this.reading = start !== undefined;
    this.offChange = manager.listen(() => this.changed());
    this.timer = setInterval(() => {
      if (manager.activeCount > 0) this.changed();
    }, TICK_MS);
    this.attach();
  }

  dispose(): void {
    clearInterval(this.timer);
    this.offChange();
    this.unwatch?.();
  }

  invalidate(): void {
    for (const view of this.views.values()) view.reader.invalidate();
  }

  private get child(): Child | undefined {
    return this.manager.list().find((c) => c.id === this.chosen);
  }

  private get reader(): Reader | undefined {
    return this.chosen === undefined ? undefined : this.views.get(this.chosen)?.reader;
  }

  /** Follows the chosen child: reads its session file and, while it runs, what its model is writing. */
  private attach(): void {
    this.unwatch?.();
    this.unwatch = undefined;
    this.found = undefined;
    const { child } = this;
    if (!child) return;
    this.unwatch = child.pass?.watchLive();
    this.load(child);
  }

  private load(child: Child): void {
    let view = this.views.get(child.id);
    if (!view) {
      const file = this.manager.file(child);
      if (!file) return;
      const transcript = new Transcript(file);
      view = { transcript, reader: new Reader(transcript, this.theme) };
      this.views.set(child.id, view);
    }
    const { transcript } = view;
    const before = transcript.version;
    void transcript.refresh().then(() => {
      if (!child.pass) transcript.settle();
      if (transcript.version !== before) this.tui.requestRender();
    });
  }

  private changed(): void {
    const { child } = this;
    if (child) {
      if (child.pass && !this.unwatch) this.unwatch = child.pass.watchLive();
      if (!child.pass && this.unwatch) {
        this.unwatch();
        this.unwatch = undefined;
      }
      this.load(child);
    }
    this.tui.requestRender();
  }

  private pick(by: number): void {
    const all = inOrder(this.manager.list());
    if (all.length === 0) return;
    const at = all.findIndex((c) => c.id === this.chosen);
    this.choose(all[(at + by + all.length) % all.length]!.id);
  }

  private choose(id: string): void {
    if (id === this.chosen) return;
    this.chosen = id;
    this.confirmStop = "";
    this.attach();
  }

  private read(on: boolean): void {
    this.reading = on;
    this.help = false;
  }

  private stop(): void {
    const { child } = this;
    if (!child) return;
    if (this.confirmStop !== child.id) {
      this.confirmStop = child.id;
      this.notice = `Press x again to stop ${child.name}. Its session stays and can go on later.`;
      return;
    }
    this.confirmStop = "";
    void this.manager.stop(child, "the user stopped it").then(() => {
      this.manager.tell(child);
      this.changed();
    });
  }

  private ask(kind: "tell" | "search"): void {
    const { child } = this;
    if (!child) return;
    const placeholder = kind === "search" ? "Find in this run" : child.state === "running" ? `${child.name} reads it at its next step` : child.state === "queued" ? "Added to its brief" : `${child.name} goes on with it`;
    const input = new Input({ prompt: kind === "search" ? "/ " : "› ", placeholder, placeholderStyle: (t) => this.theme.fg("dim", t) });
    input.focused = true;
    input.onEscape = () => (this.prompt = undefined);
    input.onSubmit = (value) => {
      this.prompt = undefined;
      const said = value.trim();
      if (!said) return;
      if (kind === "search") void this.search(said);
      else
        void this.manager.steer(child, said, false).then(
          (how) => this.say(how),
          (error: Error) => this.say(error.message),
        );
    };
    this.prompt = { kind, input };
  }

  private say(notice: string): void {
    this.notice = notice;
    this.changed();
  }

  private async search(query: string): Promise<void> {
    const { reader } = this;
    if (!reader) return;
    const found = { query, steps: [] as number[], busy: true };
    this.found = found;
    found.steps = await reader.transcript.search(query, () => this.found !== found);
    found.busy = false;
    if (this.found !== found) return;
    const next = found.steps.find((i) => i >= reader.selected) ?? found.steps[0];
    if (next !== undefined) reader.select(next, Date.now());
    this.notice = found.steps.length ? "" : `Nothing in this run holds "${query}".`;
    this.tui.requestRender();
  }

  handleInput(data: string): void {
    if (this.prompt) {
      this.prompt.input.handleInput(data);
      return this.tui.requestRender();
    }
    this.notice = "";
    if (!matchesKey(data, "x")) this.confirmStop = "";
    if (this.act(data)) this.tui.requestRender();
  }

  private act(data: string): boolean {
    const { reader } = this;
    const now = Date.now();
    const { keys } = this;
    if (keys.matches(data, "tui.select.cancel") || matchesKey(data, "q") || (this.reading && (matchesKey(data, "left") || matchesKey(data, "h")))) {
      if (this.help) this.help = false;
      else if (this.found) this.found = undefined;
      else if (this.reading) this.read(false);
      else if (!matchesKey(data, "left") && !matchesKey(data, "h")) this.finish({ kind: "close" });
      return true;
    }
    const by = keys.matches(data, "tui.select.up") || matchesKey(data, "k") ? -1 : keys.matches(data, "tui.select.down") || matchesKey(data, "j") ? 1 : 0;
    if (by !== 0) {
      if (this.reading) reader?.move(by, now);
      else this.pick(by);
      return true;
    }
    const page = keys.matches(data, "tui.select.pageUp") || matchesKey(data, "ctrl+u") ? -1 : keys.matches(data, "tui.select.pageDown") || matchesKey(data, "ctrl+d") ? 1 : 0;
    if (page !== 0) {
      reader?.scroll(page * Math.max(1, (this.areas?.layout.body ?? 20) - 6), now);
      return true;
    }
    const binding = this.bindings.find((b) => this.usable(b) && b.keys.some((k) => matchesKey(data, k as Parameters<typeof matchesKey>[1])));
    binding?.run();
    return binding !== undefined;
  }

  private usable(binding: Binding): boolean {
    return (binding.where === "both" || (binding.where === "run") === this.reading) && (binding.when?.() ?? true);
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const { areas } = this;
    if (!areas) return undefined;
    const inList = event.x < areas.layout.list;
    const now = Date.now();
    if (event.type === "wheel") {
      if (inList) this.pick(Math.sign(event.wheelDelta ?? 0));
      else this.reader?.scroll(event.wheelDelta ?? 0, now);
      return { handled: true, render: true };
    }
    if (event.button !== "left" || (event.type !== "click" && event.type !== "press" && event.type !== "drag")) return undefined;
    const column = event.x - (areas.layout.list ? areas.layout.list + 3 : 0);
    if (!inList && event.y === areas.ribbonRow) {
      const cell = this.chosen === undefined ? undefined : this.views.get(this.chosen)?.ribbon?.value.cells[column];
      if (cell) {
        this.read(true);
        this.reader?.select(cell.step, now);
      }
      return { handled: true, render: true, capture: true };
    }
    if (event.type !== "click") return undefined;
    if (inList) {
      const id = areas.listRows[event.y];
      if (id) {
        if (id === this.chosen) this.read(true);
        else this.choose(id);
      }
      return { handled: true, render: true };
    }
    const row = areas.rows[event.y - areas.runRow];
    if (!row) return undefined;
    this.read(true);
    this.reader?.toggle(row.step, now);
    return { handled: true, render: true };
  }

  render(cols: number): string[] {
    const rows = this.tui.terminal.rows;
    if (cols < 24 || rows < LEAST_ROWS) return [truncateToWidth(`This screen needs 24 columns and ${LEAST_ROWS} rows.`, cols, "…")];
    const area = layout(cols, rows, this.reading);
    const list = area.list ? this.renderList(area.list, area.body) : { lines: [], ids: [] };
    const run = area.run ? this.renderRun(area.run, area.body, area.head) : { lines: [], rows: [], at: 0, ribbon: -1 };
    this.areas = { layout: area, rows: run.rows, listRows: list.ids, runRow: run.at, ribbonRow: run.ribbon };
    const bar = ` ${this.theme.fg("borderMuted", "╎")} `;
    const out: string[] = [];
    for (let i = 0; i < area.body; i++) {
      const left = list.lines[i] ?? "";
      const right = run.lines[i] ?? "";
      out.push(area.list && area.run ? pad(left, area.list) + bar + right : area.list ? left : right);
    }
    out.push(this.renderFoot(cols));
    return out;
  }

  private renderList(width: number, height: number): { lines: string[]; ids: string[] } {
    const { theme } = this;
    const all = inOrder(this.manager.list());
    if (all.length === 0) {
      const hint = ["No subagent yet.", "", "Ask the model to delegate, or", "press a to start one yourself."];
      return { lines: ["", ...hint.map((l) => truncateToWidth(`  ${theme.fg("dim", l)}`, width, "…"))], ids: [] };
    }
    const lines: string[] = [];
    const ids: string[] = [];
    let group = "";
    const names = Math.min(24, Math.max(...all.map((c) => visibleWidth(c.name))));
    for (const child of all) {
      const kind = child.state === "running" ? "At work" : child.state === "queued" ? "In line" : "Ended";
      if (kind !== group) {
        if (group) lines.push("");
        group = kind;
        lines.push(theme.fg("dim", ` ${kind} ${all.filter((c) => (c.state === "running" ? "At work" : c.state === "queued" ? "In line" : "Ended") === kind).length}`));
      }
      const { mark, colour } = STATE[child.state];
      const chosen = child.id === this.chosen;
      const doing = child.state === "running" ? activity(child.pass?.progress) : child.label;
      const name = pad(truncateToWidth(child.name, names, "…"), names);
      const time = child.state === "queued" ? "" : age((child.endedAt ?? Date.now()) - child.startedAt);
      const about = width >= names + 24 ? ` ${theme.fg("dim", oneLine(doing || child.label))}` : "";
      const row = ends(`${theme.fg(colour, mark)} ${chosen ? theme.bold(name) : name}${about}`, theme.fg("dim", time), width - 2);
      ids[lines.length] = child.id;
      lines.push(`${chosen ? theme.fg("accent", this.reading ? "▏" : "▌") : " "}${row}`);
    }
    const at = Math.max(0, ids.indexOf(this.chosen ?? ""));
    if (at < this.listTop + 1) this.listTop = Math.max(0, at - 1);
    else if (at >= this.listTop + height) this.listTop = at - height + 1;
    this.listTop = Math.max(0, Math.min(this.listTop, lines.length - height));
    return { lines: lines.slice(this.listTop, this.listTop + height), ids: ids.slice(this.listTop, this.listTop + height) };
  }

  private renderRun(width: number, height: number, head: Layout["head"]): { lines: string[]; rows: Row[]; at: number; ribbon: number } {
    const { theme, child } = this;
    if (!child) return { lines: [], rows: [], at: 0, ribbon: -1 };
    if (this.help) return { lines: this.renderHelp(width), rows: [], at: 0, ribbon: -1 };
    const now = Date.now();
    const view = this.views.get(child.id);
    const lines = this.renderHead(child, width, head);
    const live = this.renderLive(child, width);
    const at = lines.length;
    let ribbonRow = -1;
    // What is being written follows the last step. It has a third of the height, and the room that a short run leaves free.
    const kept = Math.min(live.length, Math.max(1, Math.floor((height - at) / 3)));
    const rows = view ? view.reader.render(width - 2, Math.max(1, height - at - kept), now) : [];
    if (view && head > 1) {
      ribbonRow = head === 4 ? 2 : 1;
      lines[ribbonRow] = this.renderRibbon(view, child, width, now);
    }
    const selected = view?.reader.selected;
    const matches = this.found && new Set(this.found.steps);
    for (const row of rows) {
      const bar = row.text === "" ? " " : row.step === selected && this.reading ? theme.fg("accent", "▎") : matches?.has(row.step) ? theme.fg("warning", "▎") : " ";
      lines.push(`${bar} ${row.text}`);
    }
    const empty = child.state === "queued" ? "  It starts when a place is free." : child.state === "running" ? "  It is starting." : "  Its session file is gone.";
    if (rows.length === 0) lines.push(theme.fg("dim", truncateToWidth(empty, width, "…")));
    const free = height - lines.length;
    if (live.length && free > 0) lines.push(...(live.length > free ? ["", ...live.slice(live.length - free + 1)] : live));
    return { lines, rows, at, ribbon: ribbonRow };
  }

  private renderHead(child: Child, width: number, head: Layout["head"]): string[] {
    const { theme } = this;
    const { mark, colour } = STATE[child.state];
    const ran = child.pass?.progress ?? child.ran;
    const model = modelName(ran?.model ?? child.model);
    const usage = child.spent.usage.cost.total + (child.pass?.spent.usage.cost.total ?? 0);
    const time = child.state === "queued" ? "in line" : `${child.state === "running" ? "" : `${child.state} after `}${age((child.endedAt ?? Date.now()) - child.startedAt)}`;
    const facts = [time, money(usage)].filter(Boolean).join(" · ");
    const first = ends(`${theme.fg(colour, mark)} ${theme.bold(child.name)}  ${theme.fg("muted", child.label)}`, theme.fg("dim", facts), width);
    if (head === 1) return [first];
    if (head === 2) return [first, ""];
    const turns = child.spent.turns + (child.pass?.spent.turns ?? 0);
    const second = [child.role, model, ran?.effort ?? child.effort, `${turns} turn${turns === 1 ? "" : "s"}`, child.passes > 1 ? `pass ${child.passes}` : "", child.error ? theme.fg("error", oneLine(child.error)) : ""].filter(Boolean).join(" · ");
    return [first, truncateToWidth(`  ${theme.fg("dim", second)}`, width, "…"), "", theme.fg("borderMuted", "─".repeat(width))];
  }

  /** Draws the run by time. The part that the window shows is in reverse video. */
  private renderRibbon(view: View, child: Child, width: number, now: number): string {
    const { theme } = this;
    const { transcript, reader } = view;
    const running = child.state === "running";
    const kept = view.ribbon;
    const room = width - 8;
    const stale = !kept || kept.width !== room || kept.version !== transcript.version || (running && now - kept.at >= TICK_MS);
    const value = stale ? ribbon(running ? transcript.spansAt(now) : transcript.spans, room) : kept.value;
    if (stale) view.ribbon = { version: transcript.version, width: room, at: now, value };
    const [first, last] = reader.range;
    const from = value.column(transcript.steps[first]?.from ?? 0);
    const to = running && reader.follow ? value.cells.length - 1 : value.column(transcript.steps[last]?.to ?? 0);
    // The part on screen is heavier. When it is a cell or two, weight alone is easy to miss, so it is reversed as well.
    const small = to - from < 2;
    let out = "";
    for (let i = 0; i < value.cells.length; ) {
      const { kind } = value.cells[i]!;
      const inside = i >= from && i <= to;
      let run = "";
      for (; i < value.cells.length && value.cells[i]!.kind === kind && (i >= from && i <= to) === inside; i++) run += inside ? RIBBON[kind].mark : (LIGHT[kind] ?? RIBBON[kind].mark);
      const drawn = theme.fg(inside || LIGHT[kind] === undefined ? RIBBON[kind].colour : "dim", run);
      out += inside && small ? theme.inverse(drawn) : drawn;
    }
    return `${out} ${theme.fg("dim", age(value.ms).padStart(6))}`;
  }

  /** The end of what the model is writing now. */
  private renderLive(child: Child, width: number): string[] {
    const { theme } = this;
    const progress = child.pass?.progress;
    const reader = this.views.get(child.id)?.reader;
    if (!progress || progress.phase !== "model" || !reader?.follow) return [];
    const live = progress.live;
    if (!live) return ["", theme.fg("dim", "  • the model is at work")];
    // The last few thousand characters fill any window, so a long answer costs no more than a short one.
    let text = live.text.slice(-LIVE_CHARS);
    if (text.length < live.text.length) text = text.slice(text.indexOf("\n\n") + 1);
    if (live.kind === "text") return ["", ...markdown(text.trim(), width - 2).map((l) => `  ${l}`)];
    return ["", ...wrapTextWithAnsi(clean(text).trim(), width - 2).map((l) => `  ${theme.fg("thinkingText", l)}`)];
  }

  private renderHelp(width: number): string[] {
    const { theme } = this;
    const rows: Array<[string, string]> = [
      ["↑ ↓", this.reading ? "step by step" : "choose a subagent"],
      ["pgup pgdn", "page through the run"],
      ...this.bindings.filter((b) => b.hint && (b.where === "both" || (b.where === "run") === this.reading)).map((b): [string, string] => [b.hint, b.label]),
      ["esc", this.reading ? "back to the list" : "close"],
    ];
    const marks = (["model", "tool", "change", "error"] as const).map((k) => `${theme.fg(RIBBON[k].colour, RIBBON[k].mark)} ${{ model: "model", tool: "tool", change: "file change", error: "failure" }[k]}`);
    return ["", ...rows.map(([key, what]) => `  ${theme.fg("accent", key.padEnd(10))} ${what}`), "", `  ${theme.fg("dim", "The strip shows the run by time:")}`, `  ${marks.join("   ")}`].map((l) => truncateToWidth(l, width, "…"));
  }

  /** The input, a notice, or as many key hints as fit. */
  private renderFoot(width: number): string {
    const { theme } = this;
    if (this.prompt) return this.prompt.input.render(width)[0] ?? "";
    if (this.notice) return truncateToWidth(` ${theme.fg("warning", this.notice)}`, width, "…");
    const { found, reader } = this;
    let left = "";
    if (found && this.reading) left = ` ${theme.fg("accent", found.busy ? "searching" : `${Math.max(0, found.steps.indexOf(reader?.selected ?? -1) + 1)}/${found.steps.length}`)} ${theme.fg("dim", `"${oneLine(found.query)}"`)}  `;
    // The last two stay at every width: from `?` a reader finds the rest.
    const hints = this.bindings.filter((b) => b.hint && b.hint !== "?" && this.usable(b));
    const draw = (h: { hint: string; label: string }): string => `${theme.fg("muted", h.hint)} ${theme.fg("dim", h.label)}`;
    const tail = `  ${draw({ hint: "?", label: "keys" })}  ${draw({ hint: "esc", label: this.reading ? "back" : "close" })}`;
    let row = ` ${left}`;
    for (const hint of hints) {
      const next = `${row}${row.trim() ? "  " : ""}${draw(hint)}`;
      if (visibleWidth(next) + visibleWidth(tail) > width) break;
      row = next;
    }
    return truncateToWidth(row + tail, width, "…");
  }
}

/** Opens the screen over the whole terminal and resolves with what the user wants next. */
export function openScreen(ctx: ExtensionContext, manager: Manager, start?: string): Promise<Outcome> {
  return ctx.ui.custom<Outcome>((tui, theme, keys, done) => new Screen(tui, theme, keys, manager, done, start), { overlay: true, overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 } });
}
