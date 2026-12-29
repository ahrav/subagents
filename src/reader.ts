import type { Paint } from "./steps.ts";
import { stepLines } from "./steps.ts";
import type { Step, Transcript } from "./transcript.ts";

const KEPT = 3_000;

export interface Row {
  text: string;
  step: number;
}

/**
 * A window onto a transcript. It draws the steps it shows and no others: the window is held by a step and a line in it, and grows from there until it is full.
 * So a frame costs the same at the end of a long run as at the start of a short one.
 */
export class Reader {
  selected = 0;
  /** True while the window stays at the end as steps arrive. */
  follow = true;
  private top = { step: 0, line: 0 };
  private readonly open = new Set<number>();
  private readonly cache = new Map<number, { width: number; open: boolean; done: boolean; lines: string[] }>();
  private shown: Row[] = [];
  private width = 80;
  private height = 20;
  readonly transcript: Transcript;
  private readonly paint: Paint;

  constructor(transcript: Transcript, paint: Paint) {
    this.transcript = transcript;
    this.paint = paint;
  }

  get steps(): readonly Step[] {
    return this.transcript.steps;
  }

  /** First and last step in the window. */
  get range(): [number, number] {
    return [this.shown[0]?.step ?? 0, this.shown.at(-1)?.step ?? 0];
  }

  render(width: number, height: number, now: number): Row[] {
    if (width !== this.width) this.cache.clear();
    this.width = width;
    this.height = height;
    this.selected = Math.max(0, Math.min(this.selected, this.steps.length - 1));
    if (this.follow) {
      this.selected = Math.max(0, this.steps.length - 1);
      this.toEnd(now);
    }
    let rows = this.fill(now);
    // A window that runs past the end is moved back, so the last step stands at the bottom.
    if (rows.length < height && (this.top.step > 0 || this.top.line > 0)) {
      this.toEnd(now);
      rows = this.fill(now);
    }
    this.shown = rows;
    return rows;
  }

  /** Forgets drawn lines, for a new theme. */
  invalidate(): void {
    this.cache.clear();
  }

  /** Moves the window by lines. The selection stays in it. */
  scroll(lines: number, now: number): void {
    if (this.steps.length === 0) return;
    this.follow = false;
    let { step, line } = this.top;
    line += lines;
    while (line < 0 && step > 0) line += this.lines(--step, now).length;
    while (step < this.steps.length - 1 && line >= this.lines(step, now).length) line -= this.lines(step++, now).length;
    this.top = { step, line: Math.max(0, line) };
    const rows = this.render(this.width, this.height, now);
    const [first, last] = [rows[0]?.step ?? 0, rows.at(-1)?.step ?? 0];
    this.selected = Math.max(first, Math.min(last, this.selected));
    if (lines > 0 && last === this.steps.length - 1 && this.atEnd(now)) this.follow = true;
  }

  select(step: number, now: number): void {
    if (this.steps.length === 0) return;
    this.selected = Math.max(0, Math.min(this.steps.length - 1, step));
    this.follow = this.selected === this.steps.length - 1 && step >= this.steps.length - 1;
    if (this.follow) return;
    this.reveal(now);
  }

  /** Goes to the next or previous step. A step taller than the window is read through first. */
  move(by: 1 | -1, now: number): void {
    const shown = this.shown.filter((r) => r.step === this.selected).length;
    const whole = this.steps.length ? this.lines(this.selected, now).length : 0;
    if (shown > 0 && shown < whole && whole > this.height) {
      const edge = by === 1 ? this.shown.at(-1) : this.shown[0];
      const before = this.top.step === this.selected ? this.top.line : 0;
      if (edge?.step === this.selected && (by === 1 ? before + shown < whole : before > 0)) {
        const left = by === 1 ? whole - before - shown : before;
        const { selected } = this;
        this.scroll(by * Math.min(left, Math.max(1, this.height >> 1)), now);
        this.selected = selected;
        return;
      }
    }
    this.select(this.selected + by, now);
  }

  /** The next step after the selection that `test` accepts, in the direction of `by`. */
  seek(by: 1 | -1, test: (step: Step, index: number) => boolean): number | undefined {
    for (let i = this.selected + by; i >= 0 && i < this.steps.length; i += by) if (test(this.steps[i]!, i)) return i;
    return undefined;
  }

  toggle(step: number, now: number): void {
    if (this.open.has(step)) this.open.delete(step);
    else this.open.add(step);
    this.selected = step;
    this.follow = false;
    this.reveal(now);
  }

  isOpen(step: number): boolean {
    return this.open.has(step);
  }

  /** Brings the start of the selection into the window, and as much of the rest as fits. */
  private reveal(now: number): void {
    const { selected } = this;
    if (selected < this.top.step || (selected === this.top.step && this.top.line > 0)) {
      this.top = { step: selected, line: 0 };
      return;
    }
    let below = this.lines(selected, now).length;
    let step = selected;
    const room = this.height;
    if (below >= room) {
      this.top = { step: selected, line: 0 };
      return;
    }
    while (step > this.top.step && below < room) below += this.lines(--step, now).length;
    if (step === this.top.step && below - this.top.line <= room) return;
    this.top = { step, line: Math.max(0, below - room) };
  }

  private toEnd(now: number): void {
    let step = this.steps.length;
    let lines = 0;
    while (step > 0 && lines < this.height) lines += this.lines(--step, now).length;
    this.top = { step, line: Math.max(0, lines - this.height) };
  }

  private atEnd(now: number): boolean {
    const last = this.steps.length - 1;
    const count = this.lines(last, now).length;
    return this.shown.filter((r) => r.step === last).length >= Math.min(count, this.height);
  }

  private fill(now: number): Row[] {
    const rows: Row[] = [];
    let { line } = this.top;
    for (let step = this.top.step; step < this.steps.length && rows.length < this.height; step++, line = 0) {
      const lines = this.lines(step, now);
      for (; line < lines.length && rows.length < this.height; line++) rows.push({ text: lines[line]!, step });
    }
    return rows;
  }

  private lines(index: number, now: number): string[] {
    const step = this.steps[index]!;
    const open = this.open.has(index);
    const done = step.kind !== "tool" || step.tool?.result !== undefined || step.tool?.lost === true;
    const kept = this.cache.get(index);
    if (kept && done && kept.done && kept.open === open && kept.width === this.width) return kept.lines;
    let lines = stepLines(step, open, this.width, this.paint, this.transcript, now);
    // Two messages in a row share one empty row.
    const before = this.steps[index - 1]?.kind;
    if (lines[0] === "" && (index === 0 || before === "text" || before === "brief" || before === "note")) lines = lines.slice(1);
    if (this.cache.size > KEPT) this.cache.clear();
    this.cache.set(index, { width: this.width, open, done, lines });
    return lines;
  }
}
