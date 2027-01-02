// The provider `scripted` answers from a script inside the conversation. The last user or custom message that holds
// `SCRIPT:<json>` sets the steps, and the count of assistant messages after it picks the step. Past the last step it says "DONE".
// A step is { text?, tools?: [{ name, arguments }], delayMs?, until?, error?, raw?, fields?, tokens?, summary?, at?, times?, stop?, hang? }. `times` limits `error` to the first requests of the
// process, and `at` to models whose id has that text. `raw` is the typed reason beside `error`, and `fields` are further fields of that answer. `tokens` is the usage of a whole answer. `summary` in the first step is the step for a request that summarizes the conversation. `until` names a file that the answer waits for.
// Each request is appended to SCRIPT_LOG, with what the conversation so far has of failed calls (`errors`), of calls without a result (`missing`) and of
// lines on a child's extensions and process (`faults`). One whose signal was aborted ahead of it never goes out and has `cut`. SCRIPT_LOG.nested has the failed calls that tools made. With SCRIPT_SECOND a provider `second` answers in the same way.
import * as fs from "node:fs";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

const zero = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
export const FAULT = /^(An extension of its session failed .*|Its answer is whole, and its process then ended .*)$/gm;
const textOf = (m: any): string => (typeof m.content === "string" ? m.content : (m.content ?? []).map((p: any) => p.text ?? "").join("\n"));

function troubles(messages: any[]) {
  const results = messages.filter((m) => m.role === "toolResult");
  const asked = messages.flatMap((m) => (m.role === "assistant" && Array.isArray(m.content) ? m.content.filter((p: any) => p.type === "toolCall").map((p: any) => p.id) : []));
  const answered = new Set(results.map((m) => m.toolCallId));
  return {
    errors: results.filter((m) => m.isError).map((m) => [m.toolCallId, textOf(m).slice(0, 200)]),
    missing: asked.filter((id) => !answered.has(id)),
    faults: messages.filter((m) => m.role !== "assistant").flatMap((m) => textOf(m).match(FAULT) ?? []),
  };
}

function scriptIn(text: string): any[] | undefined {
  const at = text.indexOf("SCRIPT:");
  if (at === -1) return undefined;
  const line = text.slice(at + 7).split("\n")[0]!;
  return JSON.parse(line);
}

export default function (pi: any) {
  let failures = 0;
  // A call that a tool makes stands in no conversation.
  pi.on("tool_execution_end", (e: any) => {
    if (e.isError && e.parentToolCallId && process.env.SCRIPT_LOG) fs.appendFileSync(`${process.env.SCRIPT_LOG}.nested`, `${JSON.stringify([e.toolCallId, textOf(e.result).slice(0, 200)])}\n`);
  });
  const model = (id: string, reasoning = true) => ({ id, name: id, reasoning, input: ["text"], cost: zero(), contextWindow: 200_000, maxTokens: 8000, thinkingLevelMap: { xhigh: "xhigh" } });
  const provider = (name: string, models: any[]) => pi.registerProvider(name, {
    name,
    apiKey: "x",
    baseUrl: "http://127.0.0.1:9",
    api: "scripted",
    models,
    streamSimple(m: any, context: any, options: any) {
      const stream = createAssistantMessageEventStream();
      let steps: any[] = [];
      let index = 0;
      for (const message of context.messages) {
        if (message.role === "assistant") index += 1;
        else if (message.role === "user") {
          const found = scriptIn(textOf(message));
          if (found) [steps, index] = [found, 0];
        }
      }
      const last = context.messages.at(-1);
      const summary = /^(?:<conversation>|# Conversation)\n/.test(textOf(last));
      const step = summary ? (steps[0]?.summary ?? { text: "a summary" }) : (steps[index] ?? { text: "DONE" });
      const system = context.messages.find((x: any) => x.role === "system");
      if (process.env.SCRIPT_LOG) {
        const entry = { ...(options?.signal?.aborted ? { cut: true } : {}), ...(summary ? { summary } : {}), at: Date.now(), pid: process.pid, depth: Number(process.env.PI_SUBAGENTS_DEPTH ?? 0), model: m.id, effort: options?.reasoning, last: textOf(last), ...troubles(context.messages), tools: (context.tools ?? system?.toolsAdded ?? []).map((t: any) => t.name) };
        fs.appendFileSync(process.env.SCRIPT_LOG, `${JSON.stringify(entry)}\n`);
      }
      const message: any = { role: "assistant", content: [], api: "scripted", provider: m.provider, model: m.id, usage: { ...zero(), input: 10, output: 5, totalTokens: 15, cost: { ...zero(), total: 0.01 } }, stopReason: "stop", timestamp: Date.now() };
      const fail = (reason: string, error?: string) => {
        message.stopReason = reason;
        if (error) message.errorMessage = error;
        stream.push({ type: "error", reason, error: message } as any);
      };
      const run = () => {
        if (options?.signal?.aborted) return fail("aborted");
        if ((step.error || step.fields) && m.id.includes(step.at ?? "") && failures++ < (step.times ?? Infinity)) {
          // pi's adapters set the field together with such a sentence.
          const raw = step.raw ?? /^Provider (?:stopped with|finish_reason): (\w+)$/.exec(step.error)?.[1];
          if (raw) message.rawStopReason = raw;
          Object.assign(message, step.fields);
          return fail("error", step.error);
        }
        if (step.tokens) Object.assign(message.usage, { input: step.tokens, totalTokens: step.tokens });
        stream.push({ type: "start", partial: message });
        if (step.text) {
          const contentIndex = message.content.push({ type: "text", text: step.text }) - 1;
          stream.push({ type: "text_start", contentIndex, partial: message });
          stream.push({ type: "text_delta", contentIndex, delta: step.text, partial: message });
          stream.push({ type: "text_end", contentIndex, content: step.text, partial: message });
        }
        for (const [n, tool] of (step.tools ?? []).entries()) {
          const toolCall = { type: "toolCall", id: `call_${process.pid}_${Date.now()}_${index}_${n}`, name: tool.name, arguments: tool.arguments };
          const contentIndex = message.content.push(toolCall) - 1;
          stream.push({ type: "toolcall_start", contentIndex, partial: message });
          stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: message } as any);
        }
        message.stopReason = step.stop ?? (step.tools ? "toolUse" : "stop");
        stream.push({ type: "done", reason: message.stopReason, message });
      };
      if (step.hang) options?.signal?.addEventListener("abort", () => fail("aborted"));
      else {
        const ready = (): void => (step.until && !fs.existsSync(step.until) ? void (timer = setTimeout(ready, 20)) : run());
        let timer = setTimeout(ready, step.delayMs ?? 1);
        options?.signal?.addEventListener("abort", () => (clearTimeout(timer), fail("aborted")), { once: true });
      }
      return stream;
    },
  });
  provider("scripted", [model("claude-one"), model("claude-two"), model("gpt-one"), model("plain")]);
  const second = process.env.SCRIPT_SECOND;
  if (second) provider("second", (second === "1" ? "gemini-one,grok-one" : second).split(",").map((id) => model(id)));
}
