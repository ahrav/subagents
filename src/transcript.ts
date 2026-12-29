import * as fs from "node:fs";
import * as os from "node:os";

const HOME = os.homedir();

/** One thing that happened in a child's session, in the order it happened. */
export interface Step {
  kind: "brief" | "text" | "thinking" | "tool" | "error" | "note";
  /** Message text, or what a tool was called with in one line. */
  text: string;
  /** Milliseconds since the epoch. */
  from: number;
  to: number;
  tool?: ToolStep;
}

export interface ToolStep {
  name: string;
  args: Record<string, unknown>;
  /** Missing while the tool runs. */
  result?: { offset: number; length: number; error: boolean };
  /** True when the run went on, or ended, without a result. */
  lost?: boolean;
}

export interface ToolOutput {
  text: string;
  /** Lines of a change, each with its sign in the first column. */
  diff?: string;
}

/** A stretch of a run that one kind of work filled. */
export interface Span {
  from: number;
  to: number;
  kind: "model" | "tool" | "change" | "error";
  step: number;
}

const NEWLINE = 10;
const CHUNK = 1 << 20;
const SLICE_MS = 6;
/** Longer silence than this between two steps is time nobody worked, such as the wait for a resume. */
const IDLE_MS = 60_000;
const CHANGES = new Set(["edit", "write"]);

const HEAD = /^\{"type":"([a-z_]+)"/;
const RESULT_HEAD = /"message":\{"role":"toolResult","toolCallId":"([^"]+)"/;
const RESULT_TAIL = /"isError":(true|false)(?:,"durationMs":(\d+))?,"timestamp":(\d+)\}\}$/;

interface Part {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}

interface Message {
  role: string;
  content?: string | Part[];
  timestamp?: number;
  durationMs?: number;
  stopReason?: string;
  errorMessage?: string;
  isError?: boolean;
  toolCallId?: string;
  details?: { diff?: unknown };
}

const partsOf = (message: Message): Part[] => (typeof message.content === "string" ? [{ type: "text", text: message.content }] : (message.content ?? []));
const textOf = (message: Message): string =>
  partsOf(message)
    .filter((p) => p.type === "text")
    .map((p) => p.text ?? "")
    .join("\n");

/** Says in one line what a tool was asked to do. */
export function summarize(name: string, args: Record<string, unknown>, cwd = ""): string {
  const word = (key: string): string => {
    const value = typeof args[key] === "string" ? (args[key] as string) : "";
    if (key !== "path") return value;
    if (cwd && value.startsWith(`${cwd}/`)) return value.slice(cwd.length + 1);
    return value.startsWith(`${HOME}/`) ? `~${value.slice(HOME.length)}` : value;
  };
  if (name === "bash") return word("command");
  if (name === "Agent") return [word("name") || word("resume") || word("subagent_type"), word("description")].filter(Boolean).join("  ");
  if (name === "steer_subagent") return `${word("agent_id")}  ${word("message")}`;
  if (name === "wait_for") return word("label") || word("command") || word("cancel");
  if (name === "read") {
    const from = Number(args.offset) || 0;
    const lines = Number(args.limit) || 0;
    return word("path") + (from || lines ? `:${from || 1}${lines ? `-${(from || 1) + lines - 1}` : ""}` : "");
  }
  if (name === "edit" || name === "write") return word("path");
  return Object.values(args)
    .filter((v) => typeof v === "string" || typeof v === "number")
    .join(" ");
}

/**
 * Follows a session file. `refresh` reads what was added since the last call and yields to the event loop every few milliseconds.
 * Tool results stay on disk: a step keeps the place of its result, and `output` reads it when it is wanted. Memory grows with what the model wrote,
 * and what its tools printed costs nothing until it is opened.
 */
export class Transcript {
  readonly steps: Step[] = [];
  readonly spans: Span[] = [];
  /** Grows with every change of `steps`. */
  version = 0;
  readonly file: string;
  private offset = 0;
  /** Where the child works. Paths below it are shown from there. */
  private cwd = "";
  private readonly calls = new Map<string, number>();
  private reading: Promise<void> | undefined;

  constructor(file: string) {
    this.file = file;
  }

  refresh(): Promise<void> {
    this.reading ??= this.read().finally(() => (this.reading = undefined));
    return this.reading;
  }

  output(step: Step): ToolOutput | undefined {
    const place = step.tool?.result;
    if (!place) return undefined;
    const fd = fs.openSync(this.file, "r");
    try {
      const { message } = JSON.parse(this.bytes(fd, place.offset, place.length).toString("utf8")) as { message: Message };
      const { diff } = message.details ?? {};
      return { text: textOf(message), ...(typeof diff === "string" ? { diff } : {}) };
    } finally {
      fs.closeSync(fd);
    }
  }

  /** The spans with the work that goes on now: the tools without a result, or else the model. */
  spansAt(now: number): Span[] {
    const open = [...this.calls.values()].map((index): Span => ({ from: this.steps[index]!.from, to: now, kind: "tool", step: index }));
    const end = Math.max(0, ...this.spans.slice(-8).map((s) => s.to));
    return [...this.spans, ...(open.length ? open : end ? [{ from: end, to: now, kind: "model" as const, step: this.steps.length - 1 }] : [])];
  }

  /** Finds the steps that hold `query`, in order. Case counts when the query has an upper-case letter. Returns early once `stale` says so. */
  async search(query: string, stale: () => boolean = () => false): Promise<number[]> {
    const exact = query !== query.toLowerCase();
    const fold = (text: string): string => (exact ? text : text.toLowerCase());
    // Results are compared in their JSON form, which spares a parse of each.
    const raw = fold(JSON.stringify(query).slice(1, -1));
    const found: number[] = [];
    const fd = fs.openSync(this.file, "r");
    try {
      let since = performance.now();
      for (const [index, step] of this.steps.entries()) {
        const place = step.tool?.result;
        if (fold(step.text).includes(query) || (place && fold(this.bytes(fd, place.offset, place.length).toString("utf8")).includes(raw))) found.push(index);
        if (performance.now() - since > SLICE_MS) {
          await new Promise((resolve) => setImmediate(resolve));
          if (stale()) return found;
          since = performance.now();
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    return found;
  }

  private bytes(fd: number, offset: number, length: number): Buffer {
    const buffer = Buffer.allocUnsafe(length);
    return buffer.subarray(0, fs.readSync(fd, buffer, 0, length, offset));
  }

  private async read(): Promise<void> {
    let fd: number;
    try {
      fd = fs.openSync(this.file, "r");
    } catch {
      return;
    }
    try {
      let size = CHUNK;
      let since = performance.now();
      for (;;) {
        const chunk = this.bytes(fd, this.offset, size);
        let start = 0;
        for (let end = chunk.indexOf(NEWLINE); end !== -1; end = chunk.indexOf(NEWLINE, start)) {
          if (end > start) this.take(chunk.subarray(start, end), this.offset + start);
          start = end + 1;
          if (performance.now() - since > SLICE_MS) {
            await new Promise((resolve) => setImmediate(resolve));
            since = performance.now();
          }
        }
        this.offset += start;
        if (chunk.length < size) return;
        // A line longer than the chunk needs a larger one.
        size = start === 0 ? size * 2 : CHUNK;
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  private take(line: Buffer, offset: number): void {
    const head = line.toString("latin1", 0, 300);
    const type = HEAD.exec(head)?.[1];
    if (type === "message") {
      if (head.includes('"message":{"role":"system"')) return;
      const id = RESULT_HEAD.exec(head)?.[1];
      if (id !== undefined) return this.result(id, line, offset);
      const { message } = JSON.parse(line.toString("utf8")) as { message: Message };
      if (message.role === "assistant") this.answer(message);
      else if (message.role === "user") this.add({ kind: "brief", text: textOf(message), from: message.timestamp ?? 0, to: message.timestamp ?? 0 });
    } else if (type === "session") {
      this.cwd = (JSON.parse(line.toString("utf8")) as { cwd?: string }).cwd ?? "";
    } else if (type === "custom_message" || type === "compaction") {
      const entry = JSON.parse(line.toString("utf8")) as { timestamp: string; content?: string | Part[]; summary?: string };
      const at = Date.parse(entry.timestamp);
      const text = type === "compaction" ? `The context was summarized.\n\n${entry.summary ?? ""}` : textOf({ role: "custom", ...(entry.content === undefined ? {} : { content: entry.content }) });
      this.add({ kind: "note", text, from: at, to: at });
    }
  }

  /** Gives up on calls that will get no result: the model or the user has spoken since, or the child has ended. */
  settle(): void {
    for (const index of this.calls.values()) this.steps[index]!.tool!.lost = true;
    if (this.calls.size) this.version += 1;
    this.calls.clear();
  }

  private answer(message: Message): void {
    this.settle();
    const from = message.timestamp ?? 0;
    const to = from + (message.durationMs ?? 0);
    const first = this.steps.length;
    for (const part of partsOf(message)) {
      if (part.type === "text" && part.text?.trim()) this.add({ kind: "text", text: part.text.trim(), from, to });
      else if (part.type === "thinking" && part.thinking?.trim()) this.add({ kind: "thinking", text: part.thinking.trim(), from, to });
      else if (part.type === "toolCall") {
        const name = part.name ?? "tool";
        const args = part.arguments ?? {};
        this.calls.set(part.id ?? "", this.steps.length);
        this.add({ kind: "tool", text: summarize(name, args, this.cwd), from: to, to, tool: { name, args } });
      }
    }
    if (message.stopReason === "error" || message.stopReason === "aborted" || message.stopReason === "length") {
      const why = message.stopReason === "length" ? "The answer was cut off at the output limit." : (message.errorMessage ?? "The step was cut short.");
      this.add({ kind: "error", text: why, from, to });
    }
    this.spans.push({ from, to, kind: message.stopReason === "error" ? "error" : "model", step: Math.min(first, this.steps.length - 1) });
  }

  private result(id: string, line: Buffer, offset: number): void {
    const index = this.calls.get(id);
    const step = index === undefined ? undefined : this.steps[index];
    if (index === undefined || !step?.tool) return;
    this.calls.delete(id);
    const tail = RESULT_TAIL.exec(line.toString("latin1", Math.max(0, line.length - 200)));
    let error = tail?.[1] === "true";
    let took = Number(tail?.[2] ?? 0);
    let to = Number(tail?.[3]);
    if (!tail) {
      const { message } = JSON.parse(line.toString("utf8")) as { message: Message };
      error = message.isError === true;
      took = message.durationMs ?? 0;
      to = message.timestamp ?? step.from;
    }
    step.tool.result = { offset, length: line.length, error };
    step.to = to;
    step.from = Math.max(step.from, to - took);
    this.spans.push({ from: step.from, to, kind: error ? "error" : CHANGES.has(step.tool.name) ? "change" : "tool", step: index });
    this.version += 1;
  }

  private add(step: Step): void {
    this.steps.push(step);
    this.version += 1;
  }
}

/** What fills one column of a ribbon, and the step to show for it. */
export interface Cell {
  kind: Span["kind"] | "idle";
  step: number;
}

export interface Ribbon {
  cells: Cell[];
  /** Working time the ribbon covers, without idle stretches. */
  ms: number;
  /** Column of a moment. */
  column(at: number): number;
}

/** Up to this many steps in one column, a single error or change marks the column. Above it, they need their share of the steps. */
const FEW = 3;
const SHARE = { error: 0.4, change: 0.25 };

/**
 * Lays a run out over `width` columns by time. A change or an error marks its column however short it was, because those are what a reader looks for.
 * In a long run, where one column holds many steps, they mark it when they make up a good part of it. Otherwise the longer of model and tool time takes the column.
 */
export function ribbon(spans: readonly Span[], width: number): Ribbon {
  const sorted = spans.toSorted((a, b) => a.from - b.from);
  const blocks: Array<{ from: number; to: number; at: number }> = [];
  for (const span of sorted) {
    const last = blocks.at(-1);
    if (last && span.from - last.to <= IDLE_MS) last.to = Math.max(last.to, span.to);
    else blocks.push({ from: span.from, to: span.to, at: last ? last.at + last.to - last.from : 0 });
  }
  const final = blocks.at(-1);
  const ms = final ? final.at + final.to - final.from : 0;
  const place = (time: number): number => {
    let low = 0;
    for (let high = blocks.length - 1; low < high; ) {
      const middle = (low + high + 1) >> 1;
      if (blocks[middle]!.from <= time) low = middle;
      else high = middle - 1;
    }
    const block = blocks[low];
    return block ? block.at + Math.min(Math.max(0, time - block.from), block.to - block.from) : 0;
  };
  const scale = ms === 0 ? 0 : width / ms;
  const last = width - 1;
  const sums = Array.from({ length: width }, () => ({ model: 0, tool: 0, steps: 0, errors: 0, changes: 0, step: -1, error: -1, change: -1 }));
  for (const span of sorted) {
    const a = place(span.from) * scale;
    const b = place(span.to) * scale;
    for (let c = Math.min(last, Math.floor(a)); c <= Math.min(last, Math.floor(b)); c++) {
      const sum = sums[c]!;
      sum.steps += 1;
      if (sum.step === -1) sum.step = span.step;
      sum[span.kind === "model" ? "model" : "tool"] += Math.min(b, c + 1) - Math.max(a, c);
      if (span.kind === "error") {
        sum.errors += 1;
        if (sum.error === -1) sum.error = span.step;
      } else if (span.kind === "change") {
        sum.changes += 1;
        if (sum.change === -1) sum.change = span.step;
      }
    }
  }
  const marks = (count: number, steps: number, share: number): boolean => count > 0 && (steps <= FEW || count / steps >= share);
  let step = 0;
  const cells = sums.map((sum): Cell => {
    if (sum.steps === 0) return { kind: "idle", step };
    const kind = marks(sum.errors, sum.steps, SHARE.error) ? "error" : marks(sum.changes, sum.steps, SHARE.change) ? "change" : sum.tool >= sum.model && sum.tool > 0 ? "tool" : "model";
    step = kind === "error" ? sum.error : kind === "change" ? sum.change : sum.step;
    return { kind, step };
  });
  return { cells, ms, column: (time) => Math.min(last, Math.floor(place(time) * scale)) };
}
