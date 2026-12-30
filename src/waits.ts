import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { Inbox } from "./inbox.ts";
import { shorten } from "./manager.ts";
import { tag } from "./tags.ts";

export interface WaitRequest {
  command: string;
  label: string;
  every?: number;
  until?: "success" | "change";
  minutes?: number;
}

interface Wait {
  id: string;
  request: WaitRequest;
  startedAt: number;
  runs: number;
  last: string;
  stop: AbortController;
}

const OUTPUT_CHARS = 4_000;
const LEAST_EVERY_S = 5;
/** Node runs a longer timer at once. */
const LONGEST_MS = 2 ** 31 - 1;

const pause = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
  });

/** Runs commands without a model and puts a notice in the inbox when one has something to say. */
export class Waits {
  private readonly waits = new Map<string, Wait>();
  private readonly inbox: Inbox;
  private readonly onChange: () => void;
  private sequence = 0;

  constructor(inbox: Inbox, onChange: () => void) {
    this.inbox = inbox;
    this.onChange = onChange;
  }

  get size(): number {
    return this.waits.size;
  }

  list(): string[] {
    return [...this.waits.values()].map((w) => `${w.id}: ${w.request.label} (${Math.round((Date.now() - w.startedAt) / 1000)}s${w.request.every === undefined ? "" : `, ${w.runs} run(s)`})`);
  }

  start(request: WaitRequest, ctx: ExtensionToolContext): string {
    if (Math.max((request.every ?? 0) * 1000, (request.minutes ?? 0) * 60_000) > LONGEST_MS) throw new Error("every and minutes reach 24 days at most.");
    const wait: Wait = { id: `wait-${++this.sequence}`, request, startedAt: Date.now(), runs: 0, last: "", stop: new AbortController() };
    this.waits.set(wait.id, wait);
    void this.run(wait, ctx).then((news) => {
      if (!this.waits.delete(wait.id)) return;
      const body = (chars: number): string => `${news}\n${shorten(wait.last, Math.min(chars, OUTPUT_CHARS), "run the command again for all of it")}`.replace(/\n{2,}/g, "\n").trimEnd();
      if (news) this.inbox.add({ id: wait.id, render: (chars) => tag("wait", { id: wait.id, label: request.label }, body(chars)) });
      this.onChange();
    });
    this.onChange();
    return wait.id;
  }

  cancel(id: string): boolean {
    const wait = this.waits.get(id);
    if (!wait) return false;
    this.waits.delete(id);
    wait.stop.abort();
    this.onChange();
    return true;
  }

  /** Stops every wait. Each leaves a notice that it has to be started again, when `why` is given. */
  close(why?: string): void {
    for (const wait of [...this.waits.values()]) {
      this.cancel(wait.id);
      if (why) this.inbox.add({ id: wait.id, render: () => tag("wait", { id: wait.id, label: wait.request.label }, `Stopped: ${why}. Start it again if it still matters: ${wait.request.command}`) });
    }
  }

  /** Resolves with what happened, or undefined when the wait was cancelled. */
  private async run(wait: Wait, ctx: ExtensionToolContext): Promise<string | undefined> {
    const { command, every, until = "success", minutes } = wait.request;
    const { signal } = wait.stop;
    const deadline = minutes === undefined ? Infinity : wait.startedAt + minutes * 60_000;
    const limit = new AbortController();
    const timer = Number.isFinite(deadline) ? setTimeout(() => limit.abort(), deadline - Date.now()) : undefined;
    const either = AbortSignal.any([signal, limit.signal]);
    let first: string | undefined;
    try {
      for (;;) {
        const outcome = await ctx.executeTool("bash", { command }, { signal: either });
        wait.runs += 1;
        if (signal.aborted) return undefined;
        // Its output so far counts too where the limit cut it.
        const text = (outcome.result.content as Array<{ type: string; text?: string }>).map((p) => p.text ?? "").join("\n").trim();
        wait.last = text;
        if (limit.signal.aborted) return `The time limit of ${minutes} minute(s) passed first, in run ${wait.runs}, and the command was ended. Its output:`;
        // A guard that blocks the command blocks it at each run.
        if (outcome.isError && outcome.durationMs === undefined) return "The command did not run:";
        if (every === undefined) return outcome.isError ? "The command failed:" : "The command ended:";
        if (until === "success" && !outcome.isError) return `The command succeeded at run ${wait.runs}:`;
        if (until === "change" && first !== undefined && text !== first) return `The output changed at run ${wait.runs}:`;
        first ??= text;
        await pause(Math.max(LEAST_EVERY_S, every) * 1000, either);
        if (signal.aborted) return undefined;
        if (limit.signal.aborted) return `The time limit of ${minutes} minute(s) passed first, after ${wait.runs} run(s). Last output:`;
      }
    } catch (error) {
      return `The wait broke: ${(error as Error).message}`;
    } finally {
      clearTimeout(timer);
    }
  }
}
