import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ChildRef, Details } from "./protocol.ts";

export const NOTICE = "subagents-notice";

export interface Notice {
  id: string;
  /** Renders the notice in at most about `chars` characters. */
  render(chars: number): string;
  /** The child whose result it is. A wait has none. */
  about?(): ChildRef;
}

const BATCH_MS = 100;
const ITEM_CHARS = 10_000;
const LEAST_CHARS = 1_000;

/** Splits a quarter of the free context, at most ten thousand characters each, among `count` notices. */
export function shareOf(count: number, usage: { tokens: number | null; contextWindow: number } | undefined): number {
  const free = usage && usage.tokens !== null ? Math.max(0, usage.contextWindow - usage.tokens) : 100_000;
  return Math.max(LEAST_CHARS, Math.min(ITEM_CHARS, Math.floor(free / count)));
}

/**
 * Holds finished work until the session can take it: at the end of a tool step, before the session settles, or at once when it is idle.
 * A notice stays here until that moment, so work read in another way is withdrawn. After an abort, notices wait for the user's next message.
 */
export class Inbox {
  private readonly notices = new Map<string, Notice>();
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private held = false;
  private pi: ExtensionAPI | undefined;
  private ctx: ExtensionContext | undefined;

  bind(pi: ExtensionAPI, ctx: ExtensionContext): void {
    this.pi = pi;
    this.ctx = ctx;
    this.running = !ctx.isIdle();
    this.schedule();
  }

  unbind(): void {
    this.pi = undefined;
    this.ctx = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  get size(): number {
    return this.notices.size;
  }

  /** What the session does: it runs, it is idle and a notice will wake it, or it is idle after an abort and notices wait for the user. */
  get session(): "running" | "idle" | "held" {
    return this.running ? "running" : this.held ? "held" : "idle";
  }

  add(notice: Notice): void {
    this.notices.set(notice.id, notice);
    this.schedule();
  }

  /** True where the notice was still here. */
  withdraw(id: string): boolean {
    return this.notices.delete(id);
  }

  /** Keeps notices until the user's next message. */
  hold(): void {
    this.held = true;
  }

  started(): void {
    this.running = true;
  }

  settled(aborted: boolean): void {
    this.running = false;
    this.held = aborted;
    this.schedule();
  }

  userSpoke(): void {
    this.held = false;
  }

  /** Removes and returns everything held, as one message. */
  take(): { customType: string; content: string; display: true; details: Details } | undefined {
    if (this.notices.size === 0 || this.held) return undefined;
    const notices = [...this.notices.values()];
    this.notices.clear();
    const share = shareOf(notices.length, this.ctx?.getContextUsage());
    return { customType: NOTICE, content: notices.map((n) => n.render(share)).join("\n\n"), display: true, details: { children: notices.flatMap((n) => n.about?.() ?? []) } };
  }

  private schedule(): void {
    if (this.timer || this.notices.size === 0 || this.running || this.held) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.running || !this.pi || !this.ctx) return;
      // A run that is starting takes the notices through `before_agent_start` or its first step.
      if (!this.ctx.isIdle()) return this.schedule();
      const message = this.take();
      if (message) this.pi.sendMessage(message, { triggerTurn: true });
    }, BATCH_MS);
  }
}
