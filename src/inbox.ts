import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ChildRef, Details } from "./protocol.ts";

export const NOTICE = "subagents-notice";

export interface Notice {
  id: string;
  /** Renders the notice in at most about `chars` characters. */
  render(chars: number): string;
  /** The child whose result it is. A wait has none. */
  about?(): ChildRef;
  /** True where a call of the session that waits for children has to give way, since nothing here reaches the session before its step ends. */
  urgent?: boolean;
}

const BATCH_MS = 100;
const ITEM_CHARS = 10_000;
/** The least that a notice gets, however many come together. */
export const LEAST_CHARS = 1_000;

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
  /** Urgent notices that a result of this step tells. The session reads that result when the step ends, so until then they press as before. */
  private readonly told = new Map<string, Notice>();
  /** What each call that waits for children does when an urgent notice comes, with the ids of those children. */
  private readonly waiting = new Map<() => void, string[]>();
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

  /**
   * Takes over the notices of `former`, the inbox of another version of this package, and whether they wait for the user. An urgent one tells of a child at
   * work, which ends with that version.
   */
  inherit(former: Inbox): void {
    // Another version can keep its notices in another form.
    if (!(former.notices instanceof Map)) return;
    for (const [id, notice] of former.notices) if (!notice.urgent) this.notices.set(id, notice);
    this.held = former.held === true;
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
    if (notice.urgent) this.press();
    this.schedule();
  }

  /** True where the notice was still here. */
  withdraw(id: string): boolean {
    return this.notices.delete(id);
  }

  /** What an urgent notice told of is over, so no call has to give way for it. */
  settle(id: string): void {
    this.told.delete(id);
    this.notices.delete(id);
  }

  /** Takes out a notice whose words stand in the result of a call. */
  tell(id: string): void {
    const notice = this.notices.get(id);
    if (notice) this.told.set(id, notice);
    this.notices.delete(id);
  }

  stepEnded(): void {
    this.told.clear();
  }

  /**
   * Calls `giveWay` once a call that waits for `children` has to end for an urgent notice, until the returned function is called. Where the notice came
   * earlier, that takes a second, so a script that waits again and again does not spin.
   */
  whenUrgent(children: string[], giveWay: () => void): () => void {
    this.waiting.set(giveWay, children);
    const timer = this.presses(children) ? setTimeout(() => this.presses(children) && giveWay(), 1000) : undefined;
    return () => {
      clearTimeout(timer);
      this.waiting.delete(giveWay);
    };
  }

  private press(): void {
    for (const [giveWay, children] of this.waiting) if (this.presses(children)) giveWay();
  }

  /** The end of a step brings an urgent notice to the session. While notices are held it brings none, so then only a call on the same child gives way: it reads of it itself. */
  private presses(children: string[]): boolean {
    return [...this.notices.values(), ...this.told.values()].some((notice) => notice.urgent && (!this.held || children.includes(notice.about?.().id ?? "")));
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
    this.press();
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
