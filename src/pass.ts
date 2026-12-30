import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import { type Exit, PiProcess } from "./process.ts";
import { REPORT_KEY, addUsage, noUsage, parseReport } from "./protocol.ts";
import { type Ended, standingStop } from "./stops.ts";
import { inert } from "./tags.ts";

export type State = "queued" | "running" | "done" | "failed" | "stopped";

export interface Launch {
  args: string[];
  cwd: string;
  env: Record<string, string>;
  stallMs: number;
  /** The words of a provider's stop at which the child's former pass ended. */
  stop?: string;
  /** What the child's session is called. It goes over the pipe, since a command line can be read by every user of the host. */
  title: string;
  /** Says why nothing may go to the model that the child runs on, by what the session allows now. */
  refuses(there: Place | undefined): Promise<string | undefined>;
}

/** Where a child's requests go. An extension can put a model of one name at another address, and it can change the model on the way. */
export type Place = Pick<Model<Api>, "provider" | "id" | "baseUrl">;

/** How one pass ended. `text` is the child's last answer, partial when the pass failed. */
export interface Outcome {
  state: "done" | "failed" | "stopped";
  text: string;
  error?: string;
  /** What went wrong behind a whole answer. */
  note?: string;
  /** The words of a provider's stop that no answer has followed. */
  stop?: string;
}

export interface Spent {
  turns: number;
  usage: Usage;
}

export interface Progress {
  phase: "starting" | "model" | "tools" | "waiting";
  /** When the phase began. */
  since: number;
  /** The last tool call or the start of the last text. */
  doing: string;
  /** Steering messages the child has not read yet. */
  unread: number;
  effort?: string;
  /** What the model is writing now, while somebody watches. */
  live?: { kind: "text" | "thinking"; text: string };
  /** The model that gave the last answer. An extension in the child may change it, for example behind a provider's stop. */
  model?: string;
}

interface Part {
  type?: string;
  text?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}

interface AssistantMessage extends Ended {
  role: string;
  content?: Part[] | string;
  thinkingLevel?: string;
  provider?: string;
  model?: string;
  usage?: Usage;
}

const TYPE = /^\{"type":"([a-z_]+)"/;
const ROLE = /^\{"type":"message_(start|end)","message":\{"role":"([A-Za-z]+)"/;
/** pi writes the request's id ahead of the type. */
const RESPONSE = /^\{("id":"[^"]*",)?"type":"response"/;
const WANTED = new Set(["turn_start", "agent_settled", "auto_retry_start", "compaction_start", "compaction_end", "extension_ui_request", "extension_error"]);

export function wantsLine(head: string): boolean {
  if (RESPONSE.test(head)) return true;
  const type = TYPE.exec(head)?.[1];
  if (type === undefined) return false;
  if (WANTED.has(type)) return true;
  const message = ROLE.exec(head);
  return message !== null && (message[2] === "assistant" || (message[2] === "user" && message[1] === "start"));
}

const partsOf = (message: AssistantMessage): Part[] => (typeof message.content === "string" ? [{ type: "text", text: message.content }] : (message.content ?? []));

const textOf = (message: AssistantMessage): string =>
  partsOf(message)
    .filter((p) => p.type === "text")
    .map((p) => p.text ?? "")
    .join("\n")
    .trim();

/** A pass succeeds when its last assistant message stopped by itself and holds text. */
export function judge(last: AssistantMessage | undefined, earlierText: string): Outcome {
  const text = last ? textOf(last) : "";
  if (last?.stopReason === "stop" && text) return { state: "done", text };
  const partial = text || earlierText;
  if (!last) return { state: "failed", text: partial, error: "it ended before the model answered" };
  if (last.stopReason === "stop") return { state: "failed", text: partial, error: "its last message was empty" };
  if (last.stopReason === "length") return { state: "failed", text: partial, error: "its last message was cut off at the output limit" };
  return { state: "failed", text: partial, error: last.errorMessage ?? `it ended with ${last.stopReason ?? "no stop reason"}` };
}

const DIALOGS = new Set(["select", "confirm", "input", "editor"]);
const WATCH_MS = 15_000;
/** How long a run may take to begin behind a message that an extension of the child took for itself. */
const TAKEN_MS = 5_000;

/**
 * One pass of one child: from its process start to the moment the child has settled with nothing left that would wake it.
 * `onEnd` runs once, after the process has gone.
 */
/** What a child does now, in a few words. While the model works, the last tool call says how far it is. */
export function activity(progress: Pick<Progress, "phase" | "doing"> | undefined): string {
  if (!progress || progress.phase === "starting") return "starting";
  if (progress.phase === "waiting") return "waiting";
  if (progress.phase === "tools" && progress.doing) return progress.doing;
  return progress.doing ? `thinking, after ${progress.doing}` : "thinking";
}

export class Pass {
  readonly spent: Spent = { turns: 0, usage: noUsage() };
  readonly progress: Progress = { phase: "starting", since: Date.now(), doing: "", unread: 0 };
  private readonly process: PiProcess;
  private readonly onChange: () => void;
  private readonly onEnd: (outcome: Outcome) => void;
  private readonly onAnswer: () => void;
  private readonly refuses: Launch["refuses"];
  private readonly watch: NodeJS.Timeout;
  /** Resolves when the brief is on its way. A message that comes earlier waits for it. */
  private readonly briefed: Promise<void>;
  private last: AssistantMessage | undefined;
  private earlierText = "";
  private outcome: Outcome | undefined;
  private byProvider: string | undefined;
  /** True once pi has started a run for a message of this pass. */
  private begun = false;
  /** Requests whose answer decides whether the child goes on after it settles. */
  private open = 0;
  private settled = false;
  private pendingWork = 0;
  private quietSince = Date.now();
  private seenBytes = 0;
  private watchers = 0;
  private threw = { times: 0, first: "" };

  constructor(launch: Launch, prompt: string, onChange: () => void, onEnd: (outcome: Outcome) => void, onAnswer: () => void = () => {}) {
    this.onAnswer = onAnswer;
    this.onChange = onChange;
    this.onEnd = onEnd;
    this.byProvider = launch.stop;
    this.refuses = launch.refuses;
    this.process = new PiProcess({
      args: launch.args,
      cwd: launch.cwd,
      env: launch.env,
      // Each piece of an answer is a line of its own. They are parsed only while somebody watches.
      wants: (head) => wantsLine(head) || (this.watchers > 0 && head.startsWith('{"type":"message_update"')),
      onRecord: (record) => this.record(record),
      onExit: (exit) => this.exit(exit),
    });
    this.watch = setInterval(() => this.checkStall(launch.stallMs), Math.min(WATCH_MS, launch.stallMs));
    this.watch.unref();
    this.briefed = this.brief(launch, prompt);
  }

  /** Sends the brief once the child has said where its model is. Resolves when the brief is on its way, or when none goes out. */
  private async brief({ title }: Launch, prompt: string): Promise<void> {
    // A run that an extension of the child starts by itself does not end the pass ahead of the brief.
    this.open += 1;
    try {
      const [why] = await Promise.all([this.refusal(), this.process.request({ type: "set_session_name", name: title })]);
      if (why) return this.fail(`its brief did not go out. ${why}`);
      if (this.outcome) return;
      void this.submit({ type: "prompt", message: prompt }).catch((error: Error) => this.fail(`it did not accept its brief: ${error.message}`));
    } catch (error) {
      // Where the process has ended, its exit says more.
      if (this.process.running) this.fail(`it did not accept its brief: ${(error as Error).message}`);
    } finally {
      this.open -= 1;
    }
  }

  /** Asks the child where its model is, and the session whether something may go there. */
  private async refusal(): Promise<string | undefined> {
    let there: Place | undefined;
    await this.process.request({ type: "get_state" }, (data) => (there = (data as { model?: Place }).model));
    return this.refuses(there);
  }

  /** Throws where the session may not send to the child's model as it is now. A child that has ended is no error here. */
  private async allow(): Promise<void> {
    await this.briefed;
    if (this.outcome) return;
    const why = await this.refusal().catch((error: Error) => (this.process.running ? `The child does not say which model it runs on: ${inert(error.message)}` : undefined));
    if (why) throw new Error(`Nothing was sent. ${why}`);
  }

  get pid(): number | undefined {
    return this.process.pid;
  }

  /** The words of a provider's stop that no answer has followed so far. */
  get stopped(): string | undefined {
    return this.byProvider;
  }

  /** Keeps `progress.live` up to date until the returned function is called. */
  watchLive(): () => void {
    this.watchers += 1;
    return () => {
      this.watchers -= 1;
      if (this.watchers === 0) delete this.progress.live;
    };
  }

  /** Hands the child a message for its next step, where the session may send to its model. `taken`: an extension of the child took it, so its model never reads it. `over`: the pass ended first. */
  async steer(message: string): Promise<"read" | "taken" | "over"> {
    if (this.outcome) return "over";
    await this.allow();
    // The pass can have ended meanwhile, and its process still be there.
    if (this.outcome) return "over";
    this.progress.unread += 1;
    this.onChange();
    try {
      if ((await this.submit({ type: "prompt", message, streamingBehavior: "steer" })) !== "handled") return "read";
      this.progress.unread -= 1;
      return "taken";
    } catch {
      this.progress.unread -= 1;
      return "over";
    }
  }

  /** Cuts the child's current step short and gives it the message at once. */
  async interrupt(message: string): Promise<"read" | "taken" | "over"> {
    await this.allow();
    if (this.outcome) return "over";
    this.open += 1;
    try {
      await this.process.request({ type: "abort" });
      return await this.steer(message);
    } catch {
      return "over";
    } finally {
      this.open -= 1;
      this.maybeFinish();
    }
  }

  stop(reason: string): void {
    if (this.outcome) return;
    this.outcome = { state: "stopped", text: this.last ? textOf(this.last) || this.earlierText : "", error: reason };
    this.process.kill();
  }

  /** Resolves with pi's word on what became of the message. */
  private async submit(command: Record<string, unknown>): Promise<string | undefined> {
    this.open += 1;
    let answered = false;
    let became: string | undefined;
    const close = (): void => {
      answered = true;
      this.open -= 1;
      this.maybeFinish();
    };
    try {
      await this.process.request(command, (data) => {
        const { disposition } = (data ?? {}) as { disposition?: string };
        became = disposition;
        if (disposition === "started") {
          this.settled = false;
          this.begun = true;
        }
        close();
        // pi starts no run for such a message, so no `agent_settled` follows. The extension can start one by itself, as a command does. Another message
        // that is still on its way decides for itself, and a run that has started may take its time to its first request.
        const idle = (): boolean => this.progress.phase === "starting" && this.open === 0 && !this.begun;
        if (disposition === "handled" && idle()) {
          setTimeout(() => {
            if (idle()) this.fail("an extension of its session took the message, and no request went out");
          }, TAKEN_MS).unref();
        }
      });
    } catch (error) {
      if (!answered) close();
      throw error;
    }
    return became;
  }

  private fail(error: string): void {
    if (this.outcome) return;
    this.outcome = { state: "failed", text: this.last ? textOf(this.last) || this.earlierText : "", error };
    this.process.kill();
  }

  /** What extensions of the child threw, in one line. */
  get faults(): string | undefined {
    const { times, first } = this.threw;
    return times ? `An extension of its session failed ${times === 1 ? "once" : `${times} times, first`}: ${first}` : undefined;
  }

  private report(text: unknown): void {
    const report = parseReport(text);
    if (report?.type === "usage") addUsage(this.spent.usage, report.usage);
    if (report?.type !== "pending") return;
    this.pendingWork = report.count;
    this.maybeFinish();
  }

  private record(record: Record<string, unknown>): void {
    switch (record.type) {
      case "message_start": {
        const role = (record.message as AssistantMessage).role;
        if (role === "assistant") {
          this.settled = false;
          this.enter("model");
        } else if (this.progress.phase !== "starting" && this.progress.unread > 0 && !this.outcome) {
          this.progress.unread -= 1;
        }
        break;
      }
      case "message_update": {
        const event = record.assistantMessageEvent as { type?: string; delta?: string } | undefined;
        const kind = event?.type === "text_delta" ? "text" : event?.type === "thinking_delta" ? "thinking" : undefined;
        if (!kind) return;
        const { live } = this.progress;
        this.progress.live = { kind, text: (live?.kind === kind ? live.text : "") + (event?.delta ?? "") };
        break;
      }
      case "message_end":
        delete this.progress.live;
        this.answered(record.message as AssistantMessage);
        break;
      // The tools of the step before are through, and the model has the word from here on, also while it has sent nothing.
      case "turn_start":
        this.enter("model");
        break;
      case "auto_retry_start":
        this.enter("model");
        this.quietSince += Number(record.delayMs) || 0;
        break;
      case "compaction_start":
        this.enter("model");
        break;
      case "compaction_end": {
        addUsage(this.spent.usage, (record.result as { usage?: Usage } | undefined)?.usage);
        break;
      }
      case "extension_ui_request":
        if (DIALOGS.has(String(record.method))) this.process.write({ type: "extension_ui_response", id: record.id, cancelled: true });
        else if (record.method === "setStatus" && record.statusKey === REPORT_KEY) this.report(record.statusText);
        return;
      case "extension_error":
        this.threw.first ||= `${String(record.extensionPath).split("/").at(-1)}, ${String(record.event)}: ${String(record.error).slice(0, 300)}`;
        this.threw.times += 1;
        break;
      case "agent_settled":
        this.settled = true;
        this.enter("waiting");
        this.maybeFinish();
        break;
    }
    this.onChange();
  }

  private enter(phase: Progress["phase"]): void {
    if (phase !== this.progress.phase) this.progress.since = Date.now();
    this.progress.phase = phase;
    this.quietSince = Date.now();
    this.seenBytes = this.process.bytes;
  }

  private answered(message: AssistantMessage): void {
    if (this.last) this.earlierText = textOf(this.last) || this.earlierText;
    // An extension that guards a stop aborts the run which would follow it. The stop is then how the pass ended, and the abort says nothing new.
    if (message.stopReason !== "aborted" || this.last?.stopReason !== "error") this.last = message;
    this.byProvider = standingStop(message, this.byProvider);
    // A message that waits for the child's next step has no answer yet.
    if (message.stopReason !== "error" && message.stopReason !== "aborted" && this.progress.unread === 0) this.onAnswer();
    this.spent.turns += 1;
    addUsage(this.spent.usage, message.usage);
    if (message.thinkingLevel) this.progress.effort = message.thinkingLevel;
    if (message.provider && message.model) this.progress.model = `${message.provider}/${message.model}`;
    const call = partsOf(message).findLast((p) => p.type === "toolCall");
    if (call) {
      const first = Object.values(call.arguments ?? {}).find((v) => typeof v === "string") ?? "";
      this.progress.doing = `${call.name ?? "tool"} ${String(first)}`.replace(/\s+/g, " ").trim().slice(0, 120);
      this.enter("tools");
    } else {
      this.progress.doing = textOf(message).replace(/\s+/g, " ").slice(0, 120);
    }
  }

  private maybeFinish(): void {
    if (this.outcome || !this.settled || this.open > 0 || this.pendingWork > 0) return;
    this.outcome = judge(this.last, this.earlierText);
    this.process.end();
  }

  private checkStall(stallMs: number): void {
    if (this.outcome || (this.progress.phase !== "model" && this.progress.phase !== "starting")) return;
    const { bytes } = this.process;
    if (bytes !== this.seenBytes) {
      this.seenBytes = bytes;
      this.quietSince = Math.max(this.quietSince, Date.now());
    } else if (Date.now() - this.quietSince > stallMs) {
      this.fail(`its model sent nothing for ${Math.round(stallMs / 60_000)} minutes`);
    }
  }

  private exit(exit: Exit): void {
    clearInterval(this.watch);
    const how = exit.signal ? `signal ${exit.signal}` : `code ${exit.code}`;
    if (this.outcome?.state === "done" && exit.code !== 0) this.outcome.note = `Its answer is whole, and its process then ended with ${how}${exit.stderr ? `: ${exit.stderr.slice(-300)}` : ""}.`;
    if (!this.outcome) {
      this.outcome = { state: "failed", text: this.last ? textOf(this.last) || this.earlierText : "", error: `its process ended with ${how}${exit.stderr ? `: ${exit.stderr.slice(-1500)}` : ""}` };
    }
    const { unread } = this.progress;
    if (unread && this.outcome.state !== "done") this.outcome.note = `${unread} message(s) to it were not read.`;
    this.onEnd({ ...this.outcome, ...(this.byProvider === undefined ? {} : { stop: this.byProvider }) });
  }
}
