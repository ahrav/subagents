import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import { type Exit, PiProcess } from "./process.ts";
import { REPORT_KEY, type Report, addUsage, noUsage, parseReport } from "./protocol.ts";
import { Receipts } from "./receipts.ts";
import { type Ended, endOfSummary, isAnswered, isWhole, stopIn } from "./stops.ts";
import { inert } from "./tags.ts";
import { AGENT_TOOLS } from "./tools.ts";

export type State = "queued" | "running" | "done" | "failed" | "stopped";

export interface Launch {
  args: string[];
  cwd: string;
  env: Record<string, string>;
  stallMs: number;
  /** A tool call that takes longer than this is reported once. */
  commandMs: number;
  /** What the child's session is called. It goes over the pipe, since a command line can be read by every user of the host. */
  title: string;
  /** Says why nothing may go to the model that the child runs on, by what the session allows now. */
  refuses(there: Place | undefined, message?: string): Promise<string | undefined>;
  /** Takes each word on a check or a change, for the parent of this session. */
  passOn(report: Report): void;
}

/** Where a child's requests go. An extension can put a model of one name at another address, and it can change the model on the way. */
export type Place = Pick<Model<Api>, "provider" | "id" | "baseUrl" | "api">;

/** How one pass ended. `text` is the child's last answer, partial when the pass failed. */
export interface Outcome {
  state: "done" | "failed" | "stopped";
  text: string;
  error?: string;
  /** What went wrong behind a whole answer. */
  note?: string;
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
  /** How many whole answers each model gave in this pass. */
  by: Record<string, number>;
}

/** A tool call of the child that has not ended. */
export interface Command {
  /** The tool and what it was asked, in a few words. */
  what: string;
  since: number;
  /** The call whose tool made this one, as a script does. */
  caller: string | undefined;
  /** True for a call that has to do with children. It is not reported, since the child itself hears what those do. */
  delegates: boolean;
  /** The calls of a script that wait for children, and since when at least one has. That time does not count as the script's. */
  rests?: { calls: number; since: number } | undefined;
  /** Whether it has taken longer than the settings allow without a word, and whether the session has had that word. */
  long: "no" | "untold" | "told";
}

interface Part {
  type: string;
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
/** What a tool was given and what it gave back can be large, so the start and the end of a call are read from the first bytes of their lines alone. */
const CALL = /^\{"type":"tool_execution_(start|end)","toolCallId":"((?:[^"\\]|\\.)+)","toolName":"([^"]*)"/;
/** It ends ahead of a sign that the first bytes hold a part of. */
const FIRST_TEXT = /"args":\{[^]*?":"((?:[^"\\]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*)/;
/** pi numbers the calls that a tool makes behind the id of its own call. */
const CALLER = /^(.+)\/\d+$/;

/** Whether a tool made this call, as a script does. The model does not read what such a call gives back. */
export const isNested = (call: string): boolean => CALLER.test(call);
const WANTED = new Set(["turn_start", "agent_settled", "auto_retry_start", "summarization_retry_scheduled", "compaction_start", "compaction_end", "extension_ui_request", "extension_error"]);

export function wantsLine(head: string): boolean {
  if (RESPONSE.test(head)) return true;
  const type = TYPE.exec(head)?.[1];
  if (type === undefined) return false;
  if (WANTED.has(type)) return true;
  const message = ROLE.exec(head);
  return message !== null && (message[2] === "assistant" || (message[2] === "user" && message[1] === "start"));
}

/** A tool call in a few words: the tool, and the first text that it was given. */
const inWords = (tool: string | undefined, first: unknown): string => `${tool ?? "tool"} ${String(first ?? "")}`.replace(/\s+/g, " ").trim().slice(0, 120);

/** The first text in the arguments of a call, as far as the first bytes of its line have it. */
function firstText(head: string): string {
  return JSON.parse(`"${Buffer.from(FIRST_TEXT.exec(head)?.[1] ?? "", "latin1").toString("utf8")}"`) as string;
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
  readonly progress: Progress = { phase: "starting", since: Date.now(), doing: "", unread: 0, by: {} };
  /** The checks that the child and its own children ran, and what changed files. */
  readonly receipts = new Receipts();
  private readonly process: PiProcess;
  private readonly onChange: () => void;
  private readonly onEnd: (outcome: Outcome) => void;
  private readonly onAnswer: (message: Ended, through: boolean, sent?: boolean) => void;
  private readonly onLong: () => void;
  private readonly onSummary: (unread: readonly string[]) => void;
  private readonly refuses: Launch["refuses"];
  private readonly passOn: Launch["passOn"];
  private readonly watch: NodeJS.Timeout;
  /** Resolves when the brief is on its way. A message that comes earlier waits for it. */
  private readonly briefed: Promise<void>;
  private last: AssistantMessage | undefined;
  private earlierText = "";
  private outcome: Outcome | undefined;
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
  /** Whether pi has taken the brief and the model has not read it so far. The next message that the model reads is then the brief, and none of the later ones. */
  private briefWaits = false;
  /** The messages that pi has taken and whose text is not in the child's record so far, in their order, and how many of them it read ahead of pi's word. */
  private readonly queue: string[] = [];
  private early = 0;
  /** The messages that the record got since the last answer. */
  private fresh = 0;
  /** The tool calls at work, by id. */
  private readonly commands = new Map<string, Command>();

  /** `onLong` runs when a command begins to count as long, and when such a one has ended. `onSummary` runs when pi begins a summary, with the messages that the child has not read. */
  constructor(launch: Launch, prompt: string, onChange: () => void, onEnd: (outcome: Outcome) => void, onAnswer: (message: Ended, through: boolean, sent?: boolean) => void = () => {}, onLong: () => void = () => {}, onSummary: (unread: readonly string[]) => void = () => {}) {
    this.onAnswer = onAnswer;
    this.onSummary = onSummary;
    this.onLong = onLong;
    this.onChange = onChange;
    this.onEnd = onEnd;
    this.refuses = launch.refuses;
    this.passOn = launch.passOn;
    this.process = new PiProcess({
      args: launch.args,
      cwd: launch.cwd,
      env: launch.env,
      // Each piece of an answer is a line of its own. They are parsed only while somebody watches.
      wants: (head) => {
        return !this.follow(head) || wantsLine(head) || (this.watchers > 0 && head.startsWith('{"type":"message_update"'));
      },
      onRecord: (record) => this.record(record),
      onExit: (exit) => this.exit(exit),
    });
    const { stallMs, commandMs } = launch;
    this.watch = setInterval(() => (this.checkStall(stallMs), this.checkCommands(commandMs)), Math.min(WATCH_MS, stallMs, commandMs));
    this.watch.unref();
    this.briefed = this.brief(launch, prompt);
  }

  /** Sends the brief once the child has said where its model is. Resolves when the brief is on its way, or when none goes out. */
  private async brief({ title }: Launch, prompt: string): Promise<void> {
    // A run that an extension of the child starts by itself does not end the pass ahead of the brief.
    this.open += 1;
    try {
      const [there] = await Promise.all([this.place(), this.process.request({ type: "set_session_name", name: title })]);
      const why = await this.refuses(there);
      if (why) return this.fail(`its brief did not go out. ${why}`);
      if (this.outcome) return;
      void this.submit({ type: "prompt", message: prompt }, () => (this.briefWaits = true)).catch((error: Error) => this.fail(`it did not accept its brief: ${error.message}`));
    } catch (error) {
      // Where the process has ended, its exit says more.
      if (this.process.running) this.fail(`it did not accept its brief: ${(error as Error).message}`);
    } finally {
      this.open -= 1;
    }
  }

  /** Where the child says that its model is. */
  private async place(): Promise<Place | undefined> {
    let there: Place | undefined;
    await this.process.request({ type: "get_state" }, (data) => (there = (data as { model?: Place }).model));
    return there;
  }

  /** Throws where the session may not send to the child's model as it is now. A child that has ended is no error here. */
  private async allow(message: string): Promise<void> {
    await this.briefed;
    if (this.outcome) return;
    const why = await this.place().then((there) => this.refuses(there, message)).catch((error: Error) => (this.process.running ? `The child does not say which model it runs on: ${inert(error.message)}` : undefined));
    if (why) throw new Error(`Nothing was sent. ${why}`);
  }

  get pid(): number | undefined {
    return this.process.pid;
  }

  /** The commands that have taken longer than the settings allow without a word. */
  get long(): Command[] {
    return [...this.commands.values()].filter((command) => command.long !== "no");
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
  async steer(message: string, onRead: () => void = () => {}): Promise<"read" | "taken" | "over"> {
    if (this.outcome) return "over";
    await this.allow(message);
    // The pass can have ended meanwhile, and its process still be there.
    if (this.outcome) return "over";
    this.progress.unread += 1;
    this.onChange();
    try {
      const taken = (): void => {
        if (this.early > 0) this.early -= 1;
        else this.queue.push(message);
        onRead();
      };
      if ((await this.submit({ type: "prompt", message, streamingBehavior: "steer" }, taken)) !== "handled") return "read";
      this.progress.unread -= 1;
      return "taken";
    } catch {
      this.progress.unread -= 1;
      return "over";
    }
  }

  /** Cuts the child's current step short and gives it the message at once. */
  async interrupt(message: string, onRead?: () => void): Promise<"read" | "taken" | "over"> {
    await this.allow(message);
    if (this.outcome) return "over";
    this.open += 1;
    try {
      const cut = await this.process.request({ type: "abort" }).then(() => true, () => false);
      return cut ? await this.steer(message, onRead) : "over";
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

  /**
   * Resolves with pi's word on what became of the message. `onRead` runs with that word, where the model gets the message: an answer or a stop can stand
   * right behind it, and is read before the promise resolves.
   */
  private async submit(command: Record<string, unknown>, onRead: () => void = () => {}): Promise<string | undefined> {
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
        if (disposition !== "handled") onRead();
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
    if (report?.type === "check" || report?.type === "change") {
      this.receipts.add(report);
      this.passOn(report);
    }
    if (report?.type === "summary") this.cut(report.end);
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
        } else if (this.briefWaits) {
          this.briefWaits = false;
        } else if (this.progress.phase !== "starting" && this.progress.unread > 0 && !this.outcome) {
          this.progress.unread -= 1;
          this.fresh += 1;
          this.dequeue(textOf(record.message as AssistantMessage));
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
        for (const [id, { caller }] of this.commands) if (caller === undefined) this.over(id);
        this.enter("model");
        break;
      case "tool_execution_start":
        return this.called(String(record.toolCallId), String(record.toolName), Object.values((record.args as object | undefined) ?? {}).find((v) => typeof v === "string"));
      case "tool_execution_end":
        return this.over(String(record.toolCallId));
      case "auto_retry_start":
        this.enter("model");
        this.quietSince += Number(record.delayMs) || 0;
        break;
      case "summarization_retry_scheduled":
        // If `stopIn(end)` matches, the pass fails during pi's summary retry delay.
        void this.place().then((there) => {
          const end = endOfSummary(String(record.errorMessage), there);
          if (stopIn(end)) this.fail(this.cut(end));
        }, () => {});
        break;
      case "compaction_start":
        this.onSummary(this.queue);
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

  /** Takes a message that the child has read from the queue. An extension of the child can have changed its text, and then the oldest one is it. */
  private dequeue(text: string): void {
    const at = this.queue.findIndex((message) => message.trim() === text);
    if (this.queue.length) this.queue.splice(Math.max(at, 0), 1);
    else this.early += 1;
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
    else this.progress.unread += this.fresh;
    this.fresh = 0;
    // A message that waits for the child's next step has no answer yet.
    this.onAnswer(message, isWhole(message) && this.progress.unread === 0);
    this.spent.turns += 1;
    addUsage(this.spent.usage, message.usage);
    if (message.thinkingLevel) this.progress.effort = message.thinkingLevel;
    if (message.provider && message.model) {
      const model = `${message.provider}/${message.model}`;
      this.progress.model = model;
      if (isAnswered(message)) this.progress.by[model] = (this.progress.by[model] ?? 0) + 1;
    }
    const call = partsOf(message).findLast((p) => p.type === "toolCall");
    if (call) {
      this.progress.doing = inWords(call.name, Object.values(call.arguments ?? {}).find((v) => typeof v === "string"));
      this.enter("tools");
    } else {
      this.progress.doing = textOf(message).replace(/\s+/g, " ").slice(0, 120);
    }
  }

  /** `cut` records a provider-stopped summary as the pass's last assistant error and returns its message. */
  private cut(end: Ended): string {
    const errorMessage = `the provider stopped a summary of its session: ${end.errorMessage}`;
    this.earlierText = (this.last && textOf(this.last)) || this.earlierText;
    this.last = { role: "assistant", stopReason: "error", errorMessage };
    this.onAnswer(end, false, this.spent.turns > 0);
    return errorMessage;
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

  /** Follows the tool calls. False where a long id leaves no room for the rest in the first bytes, and then the whole line is read. */
  private follow(head: string): boolean {
    const [, edge, id = "", tool = ""] = CALL.exec(head) ?? [];
    if (edge === "end") this.over(id);
    if (edge === "start") this.called(id, tool, firstText(head));
    return edge !== undefined || !head.startsWith('{"type":"tool_execution_') || head.startsWith('{"type":"tool_execution_update"');
  }

  private called(id: string, tool: string, first: unknown): void {
    const command: Command = { what: inWords(tool, first), since: Date.now(), caller: CALLER.exec(id)?.[1], delegates: AGENT_TOOLS.includes(tool), long: "no" };
    this.commands.set(id, command);
    const script = this.commands.get(command.caller ?? "");
    if (script && command.delegates) script.rests = { calls: (script.rests?.calls ?? 0) + 1, since: script.rests?.since ?? command.since };
  }

  /**
   * Marks each command that has taken too long by now. A script counts from its start, whatever it ran since, but not while it waits for children. The words
   * of a call that it made say more than its own. So a call that can still become long gets half of the time ahead of the script.
   */
  private checkCommands(commandMs: number): void {
    const calls = [...this.commands];
    const age = ({ since }: Command): number => Date.now() - since;
    const speaks = (script: string, call: Command): boolean => call.caller === script && (call.long !== "no" || age(call) > commandMs || (age(call) > commandMs / 2 && age(this.commands.get(script)!) < commandMs * 1.5));
    const late = calls.filter(([id, call]) => call.long === "no" && !call.delegates && !call.rests && age(call) > commandMs && !calls.some(([, one]) => speaks(id, one)));
    for (const [, command] of late) command.long = "untold";
    if (late.length && !this.outcome) this.onLong();
  }

  private over(id: string): void {
    const command = this.commands.get(id);
    if (!command) return;
    this.commands.delete(id);
    const script = this.commands.get(command.caller ?? "");
    // The session has heard of the script by this call, so the script counts anew.
    if (script && command.long !== "no") script.since = Date.now();
    if (script?.rests && command.delegates && (script.rests.calls -= 1) === 0) {
      script.since += Date.now() - script.rests.since;
      script.rests = undefined;
    }
    if (command.long !== "no") this.onLong();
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
    this.onEnd(this.outcome);
  }
}
