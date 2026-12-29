import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type AnyModel, type Effort, stepDown } from "./models.ts";

const LIMIT = /throttl|too many (tokens|requests)|rate.?limit|\b429\b|quota ?exceeded|exceeds the service quota|overloaded/i;
/** A relay that bounds its own open calls answers 429 as well; that says nothing about the provider. */
const LOCAL_BOUND = /refused by the harness|open model calls/i;
const ERRORS = 3;
const WINDOW_MS = 10 * 60_000;
const QUIET_MS = 30 * 60_000;

/** Lowers a child's effort by one level after three rate limits within ten minutes, and raises it again after thirty quiet minutes. */
export function installLadder(pi: ExtensionAPI): void {
  let errors: number[] = [];
  const above: Effort[] = [];
  let lastLimit = 0;
  pi.on("message_end", (event, ctx) => {
    const message = event.message as { role: string; stopReason?: string; errorMessage?: string };
    if (message.role !== "assistant" || !ctx.model) return;
    const now = Date.now();
    const text = message.errorMessage ?? "";
    if (message.stopReason === "error" && LIMIT.test(text) && !LOCAL_BOUND.test(text)) {
      lastLimit = now;
      errors = [...errors.filter((t) => now - t < WINDOW_MS), now];
      if (errors.length < ERRORS) return;
      errors = [];
      const level = pi.getThinkingLevel() as Effort;
      const lower = stepDown(ctx.model as AnyModel, level);
      if (!lower) return;
      above.push(level);
      pi.setThinkingLevel(lower as Parameters<typeof pi.setThinkingLevel>[0]);
    } else if (message.stopReason !== "error" && above.length && now - lastLimit > QUIET_MS) {
      lastLimit = now;
      pi.setThinkingLevel(above.pop() as Parameters<typeof pi.setThinkingLevel>[0]);
    }
  });
}
