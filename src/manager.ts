import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Config, loadConfig } from "./config.ts";
import { JsonlReader } from "./jsonl.ts";
import { type Outcome, Pass, type Spent, type State } from "./pass.ts";
import { Inbox } from "./inbox.ts";
import { extensionFlags, isPi } from "./process.ts";
import { type AnyModel, type Effort, chooseEffort, familyOf, findModel, firstModel, isEffort, parseModelRequest, refOf } from "./models.ts";
import { BEGUN_EVENT, type Became, type Begun, type ChildRef, DEPTH_ENV, ENDED_EVENT, type Ended, PARENT_ENV, ROLES_EVENT, TOLD_EVENT, type Told, addUsage, depth, noUsage } from "./protocol.ts";
import { type Role, type Roles, loadRoles } from "./roles.ts";
import { type Ended as AnswerEnd, standingStop } from "./stops.ts";
import { AGENT_TOOLS, planTools } from "./tools.ts";

const ENTRY = "subagents";
const RESULT_CHARS = 10_000;
const QUIT_WAIT_MS = 3000;
const SELF = fileURLToPath(new URL("./index.ts", import.meta.url));
/** What this session was told about extensions, read while its files are where pi found them. Another program that runs pi inside has a command line of its own. */
const GIVEN = isPi() ? extensionFlags(process.argv.slice(2)) : undefined;

/** What the session file keeps about a child, enough to resume it later. */
export interface Saved {
  id: string;
  name: string;
  label: string;
  role: string;
  model: string;
  effort: Effort;
  /** True where only the user's list of models brought the child to its provider: not the session's, and named by no call, setting or role file of the user. */
  listed?: boolean;
  cwd: string;
  /** Directory of the child's session file. */
  dir: string;
  state: State;
  passes: number;
  startedAt: number;
  endedAt?: number;
  error?: string;
  /** The digests of what its last pass was given. Behind a stop they stay until an answer follows. */
  brief?: string[];
  /** The digests of the messages that no answer has followed. */
  said?: string[];
  /** The words of a provider's stop that no answer has followed. */
  stop?: string;
  spent: Spent;
  /** The id of the child that works on the same brief on another model family. */
  twin?: string;
}

export interface Child extends Saved {
  pass?: Pass;
  /** The model and level that gave the last answer, where they differ from the launch. */
  ran?: { model: string; effort: string };
  /** True once the result has gone to the inbox or to a caller. */
  told?: boolean;
  /** What extensions of the child's session threw in the last pass, and how its process ended where that was no clean end. */
  faults?: string | undefined;
  /** The answer of the last pass, while this process remembers it. */
  text?: string;
  /** The brief of a queued child, or messages that arrived before its next pass. */
  waiting: string[];
  /** Resolves when the current pass ends. */
  ended?: Promise<void>;
  resolveEnded?: () => void;
  /** Calls that are waiting for this pass and will return its result. */
  watchers: number;
}

export interface LaunchRequest {
  prompt: string;
  label: string;
  role: string;
  name?: string;
  model?: string;
  thinking?: string;
  cwd?: string;
  against?: string;
  /** Starts two children with this brief on two model families. */
  pair?: boolean;
  /** The id of the tool call. */
  call?: string;
}

export interface Launched {
  children: Child[];
  notes: string[];
}

const saved = (c: Child): Saved => {
  const { id, name, label, role, model, effort, listed, cwd, dir, state, passes, startedAt, endedAt, error, brief, said, stop, spent, twin } = c;
  return { id, name, label, role, model, effort, ...(listed ? { listed } : {}), cwd, dir, state, passes, startedAt, ...(endedAt === undefined ? {} : { endedAt }), ...(error === undefined ? {} : { error }), ...(brief === undefined ? {} : { brief }), ...(said === undefined ? {} : { said }), ...(stop === undefined ? {} : { stop }), spent, ...(twin === undefined ? {} : { twin }) };
};

/** An id that no child in `known` and no session in `dir` has: a child with the id of another would go on in that one's session. */
export function freeId(slug: string, dir: string, known: { has(id: string): boolean }, random = (): string => randomBytes(3).toString("hex")): string {
  const there = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  for (;;) {
    const id = `${slug}-${random()}`;
    if (!known.has(id) && !there.some((name) => name.endsWith(`_${id}.jsonl`))) return id;
  }
}

export const refTo = ({ id, name, state, passes }: Child): ChildRef => ({ id, name, state, pass: passes + (state === "queued" ? 1 : 0) });

const digest = (brief: string): string => createHash("sha256").update(brief.trim()).digest("hex");

/** The reason of an end that came after a provider's stop, with the words of the stop ahead of it. */
const afterStop = (error: string, stop: string | undefined): string => (stop === undefined || error.includes(stop) ? error : `${stop}. After that: ${error}`);

/** Thrown for a brief that a provider stopped, with the words of that stop. */
class StoppedBrief extends Error {
  readonly stop: string;
  constructor(name: string, stop: string, atWork: boolean) {
    const next = atWork ? `"${name}" is still at work on it. Wait for its result.` : "A stopped request does not go out again under another name, role or model. Report the stop.";
    super(`Nothing went out: the provider stopped this same brief in "${name}" (${stop}). ${next}`);
    this.stop = stop;
  }
}

/** Hands on each record of a session file whose first bytes `wants` accepts, and holds one piece of the file at a time. A file that is gone and a line that broke off give none. */
function readRecords<T>(file: string, wants: (head: string) => boolean, onRecord: (record: T) => void): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const reader = new JsonlReader(wants, (line) => {
      let record: T;
      try {
        record = JSON.parse(line) as T;
      } catch {
        return;
      }
      onRecord(record);
    });
    for (;;) {
      const chunk = Buffer.allocUnsafe(1 << 20);
      const length = fs.readSync(fd, chunk);
      if (length === 0) break;
      reader.push(chunk.subarray(0, length));
    }
    reader.push(Buffer.from("\n"));
  } catch {
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const actual = (child: Child, pass: Pass): { model: string; effort: string } => ({ model: pass.progress.model ?? child.model, effort: pass.progress.effort ?? child.effort });

const active = (c: Child): boolean => c.state === "queued" || c.state === "running";

/** The parts of a session file's record that say what became of a child. */
interface SessionRecord {
  type: string;
  parentSession?: string;
  customType?: string;
  data?: unknown;
}

interface Choice {
  model: AnyModel;
  effort: Effort;
  notes: string[];
  listed: boolean;
}

const familyOfRef = (ref: string): string => familyOf({ id: ref.slice(ref.indexOf("/") + 1) });

/** Keeps the head and the tail of a long answer and says where the whole of it is. */
export function shorten(text: string, chars: number, where: string): string {
  if (text.length <= chars) return text;
  const head = Math.floor(chars * 0.7);
  return `${text.slice(0, head)}\n[... ${text.length - chars} characters left out; ${where} ...]\n${text.slice(text.length - (chars - head))}`;
}

/** Owns every child of one session, across `/reload`. `bind` gives it the live extension API; nothing else of it holds one. */
export class Manager {
  /** True once the user has opened the screen, which then needs no more pointing at. */
  screenSeen = false;
  readonly inbox = new Inbox();
  readonly depth = depth();
  config: Config;
  /** Why no child may start, where the settings do not say which extensions it may load. */
  private blocked: string | undefined;
  problems: string[] = [];
  onChange: () => void = () => {};
  private readonly listeners = new Set<() => void>();
  onUsage: (usage: Usage) => void = () => {};
  private readonly children = new Map<string, Child>();
  private readonly byName = new Map<string, string>();
  private readonly agentDir: string;
  private pi: ExtensionAPI | undefined;
  /** What a child that ended during a reload still has to write to the session. */
  private owed: Array<(pi: ExtensionAPI) => void> = [];
  private ctx: ExtensionContext | undefined;
  /** Where children keep their sessions while the main session keeps none. */
  private scratch: string | undefined;

  constructor(agentDir: string) {
    this.agentDir = agentDir;
    const { config, problems, blocked } = loadConfig(agentDir);
    this.config = config;
    this.blocked = blocked;
    this.problems = problems;
  }

  bind(pi: ExtensionAPI, ctx: ExtensionContext): void {
    this.pi = pi;
    this.ctx = ctx;
    const { config, problems, blocked } = loadConfig(this.agentDir);
    this.config = config;
    this.blocked = blocked;
    this.problems = [...problems, ...this.roles().problems];
    this.inbox.bind(pi, ctx);
    for (const write of this.owed.splice(0)) write(pi);
    this.pump();
  }

  unbind(): void {
    this.pi = undefined;
    this.ctx = undefined;
    this.onChange = () => {};
    this.onUsage = () => {};
    this.inbox.unbind();
  }

  /** Reads the children this session's branch knows about. One that was running when its parent ended shows as stopped. */
  restore(ctx: ExtensionContext): void {
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom" || entry.customType !== ENTRY) continue;
      const data = entry.data as Saved;
      if (this.children.get(data.id)?.pass) continue;
      const child: Child = { ...data, waiting: [], watchers: 0 };
      if (active(child)) {
        const stop = this.stopOf(child);
        child.state = "stopped";
        if (stop !== undefined) child.stop = stop;
        child.error = afterStop("the main session ended", stop);
      }
      this.keep(child);
    }
  }

  roles(): Roles {
    const { ctx } = this;
    const dirs: string[] = [];
    this.pi?.events.emit(ROLES_EVENT, dirs);
    return loadRoles(this.agentDir, ctx?.cwd ?? process.cwd(), ctx?.isProjectTrusted() ?? false, dirs);
  }

  list(): Child[] {
    return [...this.children.values()];
  }

  get activeCount(): number {
    return this.list().filter(active).length;
  }

  find(nameOrId: string): Child {
    const child = this.children.get(this.byName.get(nameOrId) ?? nameOrId);
    if (child) return child;
    const names = this.list().map((c) => c.name);
    throw new Error(`No subagent is called "${nameOrId}". ${names.length ? `There are: ${names.slice(-20).join(", ")}.` : "None has been started."}`);
  }

  /** What a record says of a provider's stop. A process that was killed wrote no end of its children, so the session file of such a child tells it. */
  private stopOf(child: Saved): string | undefined {
    if (child.stop !== undefined || !active(child as Child)) return child.stop;
    const file = this.file(child);
    const answer = (head: string): boolean => head.startsWith('{"type":"message"') && head.includes('"role":"assistant"');
    let stop: string | undefined;
    if (file) readRecords<{ message: AnswerEnd }>(file, answer, ({ message }) => (stop = standingStop(message, stop)));
    return stop;
  }

  /**
   * Throws where a provider stopped `brief` and no answer has followed: a stopped request does not go out again under another name, role or model. A
   * child that is still being sent again behind its stop counts too.
   * The children of the whole session count, those of other branches too, and so do those of each session that it was forked from.
   */
  private refuseStopped(brief: string): void {
    const { ctx } = this.live();
    const sources: SessionRecord[][] = [ctx.sessionManager.getEntries()];
    const seen = new Set<string>();
    for (let from = ctx.sessionManager.getHeader()?.parentSession; from !== undefined && !seen.has(from); ) {
      seen.add(from);
      const records: SessionRecord[] = [];
      readRecords<SessionRecord>(from, (head) => head.startsWith('{"type":"session"') || head.startsWith(`{"type":"custom","customType":"${ENTRY}"`), (record) => void records.push(record));
      sources.unshift(records);
      from = records.find((record) => record.type === "session")?.parentSession;
    }
    const known = new Map<string, Saved>();
    for (const { type, customType, data } of sources.flat()) if (type === "custom" && customType === ENTRY) known.set((data as Saved).id, data as Saved);
    for (const child of this.children.values()) known.set(child.id, child);
    const wanted = digest(brief);
    for (const child of known.values()) {
      if (!child.brief?.includes(wanted) && !child.said?.includes(wanted)) continue;
      const here = this.children.get(child.id);
      const stop = here?.pass ? here.pass.stopped : here ? here.stop : this.stopOf(child);
      if (stop !== undefined) throw new StoppedBrief(child.name, stop, here?.pass !== undefined);
    }
  }

  launch(request: LaunchRequest): Launched {
    const { pi, ctx } = this.live();
    this.ready();
    this.refuseStopped(request.prompt);
    const role = this.role(request.role);
    const cwd = path.resolve(ctx.cwd, request.cwd ?? ".");
    if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`cwd ${cwd} is not a directory.`);
    const author = request.against ? this.find(request.against) : undefined;
    const avoid = new Set(author ? [familyOfRef(author.ran?.model ?? author.model)] : []);
    const first = this.choose(request, role, ctx, avoid);
    const choices = [first];
    if (request.pair) {
      const { model: _named, ...rest } = request;
      choices.push(this.choose(rest, role, ctx, new Set([...avoid, familyOf(first.model)]), true));
    }
    const base = request.name?.trim() || this.freeName(role.name);
    const names = request.pair ? choices.map((c) => `${base}-${familyOf(c.model)}`) : [base];
    for (const name of names) {
      const holder = this.byName.get(name);
      if (holder && active(this.children.get(holder)!)) throw new Error(`"${name}" is still at work. Send it a message with steer_subagent, or give the new subagent another name.`);
    }
    const notes = [...new Set(choices.flatMap((c) => c.notes))];
    const { missing } = planTools(role, pi);
    if (missing.length) notes.push(`This session lacks ${missing.join(", ")}, so it runs without.`);
    if (role.lists) notes.push(`The role's list of extensions has no effect here. What a subagent loads stands under extensions in subagents.json.`);
    if (!GIVEN && this.config.extensions === "all") notes.push("This session runs inside another program, so a subagent loads the extensions that pi finds by itself.");
    const dir = ctx.sessionManager.getSessionFile() ? path.join(ctx.sessionManager.getSessionDir(), ctx.sessionManager.getSessionId()) : (this.scratch ??= fs.mkdtempSync(path.join(os.tmpdir(), "subagents-")));
    const children = choices.map(({ model, effort, listed }, i): Child => {
      const name = names[i] ?? base;
      const slug = name.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "agent";
      return {
        id: freeId(slug, dir, this.children),
        name,
        label: request.label,
        role: role.name,
        model: refOf(model),
        effort,
        ...(listed ? { listed } : {}),
        cwd,
        dir,
        state: "queued",
        passes: 0,
        startedAt: Date.now(),
        spent: { turns: 0, usage: noUsage() },
        waiting: [request.prompt],
        watchers: 0,
      };
    });
    const [one, two] = children;
    if (one && two) [one.twin, two.twin] = [two.id, one.id];
    for (const child of children) this.keep(child);
    this.enqueue(children, request.call);
    return { children, notes };
  }

  /**
   * Gives a child that is not at work a new pass in its own session, as it was started. `asked` is what the call says beside the message. Another model or
   * folder, or a pair, is an error, since the answer would read as the one that was asked for. The rest comes back as a note.
   */
  resume(child: Child, message: string, against?: Child, asked: Partial<LaunchRequest> = {}): string[] {
    this.ready();
    this.role(child.role);
    this.refuseStopped(message);
    this.modelOf(child);
    const { ctx } = this.live();
    const { usable, near } = this.models(ctx);
    const { text = "", effort } = asked.model ? parseModelRequest(asked.model) : {};
    const other = [
      ...(text && refOf(findModel(usable, text, ctx.model?.provider, near)) !== child.model ? [`on ${child.model}`] : []),
      ...(asked.cwd && path.resolve(ctx.cwd, asked.cwd) !== child.cwd ? [`in ${child.cwd}`] : []),
      ...(asked.pair ? ["alone"] : []),
    ];
    if (other.length) throw new Error(`Nothing was sent. ${child.name} goes on ${other.join(" and ")}, as it was started. Start a new subagent for anything else.`);
    const kept = Object.entries({ role: [asked.role, child.role], level: [asked.thinking ?? effort, child.effort], name: [asked.name?.trim(), child.name] }).filter(([, [wish, has]]) => wish && wish !== has);
    child.waiting.push(against ? `${message}\n\nThe answer of ${against.name}:\n${against.text ?? this.lastText(against)}` : message);
    this.enqueue([child], asked.call);
    return kept.length ? [`${child.name} keeps what it was started with: ${kept.map(([what, [, has]]) => `${what} ${has}`).join(", ")}.`] : [];
  }

  /** Delivers a message of the user, and tells other extensions what became of it. */
  async steer(child: Child, message: string, now: boolean): Promise<string> {
    const { became, words } = await this.send(child, message, now);
    const told: Told = { id: child.id, became, bytes: Buffer.byteLength(message) };
    this.write((pi) => pi.events.emit(TOLD_EVENT, told));
    return words;
  }

  /** Delivers a message by whatever way the child's state allows, and says which it was. */
  async send(child: Child, message: string, now: boolean, call?: string): Promise<{ became: Became; words: string }> {
    this.refuseStopped(message);
    this.modelOf(child);
    if (child.state === "queued") {
      child.waiting.push(message);
      return { became: "brief", words: `${child.name} has not started yet. The message is added to its brief.` };
    }
    if (child.pass) {
      const became = now ? await child.pass.interrupt(message) : await child.pass.steer(message);
      if (became === "taken") return { became, words: `An extension of ${child.name}'s session took the message for itself, so its model does not get it.` };
      if (became === "read" && child.pass?.stopped === undefined) child.said = [...(child.said ?? []), digest(message)];
      if (became === "read") return { became, words: now ? `${child.name} dropped its current step and has the message.` : `${child.name} reads the message at its next step.` };
      await child.ended;
    }
    this.resume(child, message, undefined, call === undefined ? {} : { call });
    return { became: "resumed", words: `${child.name} had finished. It goes on in its session with the message, and its result will arrive as a message.` };
  }

  async stop(child: Child, reason: string): Promise<void> {
    if (child.state === "queued") {
      child.waiting = [];
      // The pass that was announced is over, though it never began.
      child.passes += 1;
      this.end(child, { state: "stopped", text: "", error: reason });
      return;
    }
    child.watchers += 1;
    child.pass?.stop(reason);
    await child.ended;
    child.watchers -= 1;
  }

  /** Waits for the current pass and takes its result, so no notice follows. An abort ends the wait and leaves the child running. */
  async wait(child: Child, signal: AbortSignal | undefined): Promise<void> {
    if (!active(child)) return;
    child.watchers += 1;
    try {
      await new Promise<void>((resolve, reject) => {
        const stop = (): void => reject(new Error(`The wait was cut short. ${child.name} is still at work.`));
        if (signal?.aborted) return stop();
        signal?.addEventListener("abort", stop, { once: true });
        void child.ended?.then(() => {
          signal?.removeEventListener("abort", stop);
          resolve();
        });
      });
    } finally {
      child.watchers -= 1;
    }
  }

  /** Describes a child with its answer in at most about `chars` characters, and withdraws its pending notice. */
  read(child: Child, chars = RESULT_CHARS): string {
    if (!active(child)) child.told = true;
    this.inbox.withdraw(child.id);
    return this.render(child, chars);
  }

  file(child: Saved): string | undefined {
    try {
      const name = fs.readdirSync(child.dir).find((n) => n.endsWith(`_${child.id}.jsonl`));
      return name && path.join(child.dir, name);
    } catch {
      return undefined;
    }
  }

  /** Ends every child and waits until each has gone or the time for it is up. */
  async close(): Promise<void> {
    const running = this.list().filter(active);
    for (const child of running) child.watchers += 1;
    const gone = Promise.all(running.map((c) => this.stop(c, "the main session ended")));
    await Promise.race([gone, new Promise((resolve) => setTimeout(resolve, QUIT_WAIT_MS))]);
    if (this.scratch) fs.rmSync(this.scratch, { recursive: true, force: true });
  }

  private render(child: Child, chars: number): string {
    const minutes = ((child.endedAt ?? Date.now()) - child.startedAt) / 60_000;
    const ran = child.pass ? actual(child, child.pass) : (child.ran ?? child);
    const facts = [`role="${child.role}"`, `model="${ran.model}"`, `effort="${ran.effort}"`, `minutes="${minutes.toFixed(1)}"`, `turns="${child.spent.turns}"`];
    const lines = [`<subagent name="${child.name}" state="${child.state}" ${facts.join(" ")}>`];
    if (child.pass) {
      const { phase, doing, unread } = child.pass.progress;
      lines.push(`At work: ${phase}${doing ? `, ${doing}` : ""}.${unread ? ` ${unread} message(s) not read yet.` : ""}`);
    }
    if (ran.model !== child.model) lines.push(`It was started on ${child.model} and changed models on the way.`);
    if (child.state === "failed" || child.state === "stopped") {
      const end = `It ${child.state === "failed" ? "failed" : "was stopped"}: ${child.error ?? "no reason recorded"}.`;
      // Behind a provider's stop a message would ask for the stopped request again.
      lines.push(child.stop === undefined ? `${end} A message to it continues its session.` : end);
    }
    if (child.faults) lines.push(child.faults);
    const text = active(child) ? "" : (child.text ?? this.lastText(child));
    const file = this.file(child);
    if (text) lines.push(child.state === "done" ? "" : "Its last words:", shorten(text, chars, `whole answer at the end of ${file ?? "its session"}`));
    if (child.state !== "done" && file) lines.push(`Session: ${file}`);
    lines.push("</subagent>");
    return lines.filter((l, i) => l || i > 1).join("\n");
  }

  /** The last assistant text in the child's session file, for a child that ended before this process started. */
  private lastText(child: Child): string {
    const file = this.file(child);
    if (!file) return "";
    const lines = fs.readFileSync(file, "utf8").split("\n");
    for (const line of lines.reverse()) {
      if (!line.includes('"role":"assistant"')) continue;
      try {
        const { message } = JSON.parse(line) as { message?: { role?: string; content?: Array<{ type: string; text?: string }> } };
        const text = message?.role === "assistant" ? (message.content ?? []).filter((p) => p.type === "text").map((p) => p.text).join("\n").trim() : "";
        if (text) return text;
      } catch {}
    }
    return "";
  }

  private live(): { pi: ExtensionAPI; ctx: ExtensionContext } {
    const { pi, ctx } = this;
    if (!pi || !ctx) throw new Error("The session is reloading. Try again.");
    return { pi, ctx };
  }

  private role(name: string): Role {
    const { roles, refused } = this.roles();
    const role = roles.get(name);
    if (!role && refused.has(name)) throw new Error(refused.get(name));
    if (!role) throw new Error(`No role is called "${name}". Roles: ${[...roles.keys()].join(", ")}.`);
    return role;
  }

  /**
   * Picks a model and a level. A model named in the call wins over every other wish; without one, the first usable model outside `avoid` is taken.
   * `must` or a named author makes a missing second family an error. A role that only prefers another family falls back to the session's model.
   */
  private choose(request: LaunchRequest, role: Role, ctx: ExtensionContext, avoid: ReadonlySet<string>, must = avoid.size > 0): Choice {
    const notes: string[] = [];
    const { usable, near } = this.models(ctx);
    const own = this.config.roles[role.name];
    const provider = ctx.model?.provider;
    const outside = avoid.size === 0 && role.family === "other" && ctx.model ? new Set([familyOf(ctx.model)]) : avoid;
    // A project's role file comes with the project. It chooses among the user's list, or at the session's provider, and names no other one.
    const open = role.ofProject && near ? usable.filter((m) => m.provider === provider) : usable;
    let model: AnyModel | undefined;
    let suffix: Effort | undefined;
    /** What named the model, where that is the user's own word. */
    let by = "";
    if (request.model) {
      const asked = parseModelRequest(request.model);
      model = findModel(usable, asked.text, provider, near);
      suffix = asked.effort;
      by = asked.text;
      if (avoid.has(familyOf(model))) notes.push(`It runs on the author's own family, ${familyOf(model)}, as asked.`);
    } else {
      const names = [...(own?.model ? [own.model] : []), ...role.models, ...this.config.models];
      const mine = own?.model ? firstModel(usable, [own.model], provider, outside, near) : undefined;
      const theirs = mine ?? firstModel(open, role.models, provider, outside, near);
      const found = theirs ?? firstModel(usable, this.config.models, provider, outside, near);
      if (found) ({ model, effort: suffix } = found);
      if (found && (found !== theirs || mine || !role.ofProject)) by = found.text;
      else if (outside.size) {
        model = usable.find((m) => !outside.has(familyOf(m)) && (!near || m.provider === provider));
        if (model && names.length) notes.push(`None of the role's models is usable here, so it runs on ${refOf(model)}, for another model family.`);
      }
      if (!model && must) throw new Error(`No model outside the family ${[...avoid].join(", ")} is usable here.${near ? " For another provider than the session's, list its models in enabledModels." : ""}`);
      if (!model) {
        model = ctx.model as AnyModel | undefined;
        if (!model) throw new Error("No model is selected.");
        if (names.length) notes.push(near ? `None of the role's models is there at ${model.provider}, so it runs on this session's model. For another provider, name it in the call as provider/model or list its models in enabledModels.` : `None of the role's models is usable here, so it runs on this session's model.`);
      }
    }
    if (request.thinking && !isEffort(request.thinking)) throw new Error(`thinking "${request.thinking}" is not a level.`);
    const configured = own?.thinking && isEffort(own.thinking) ? own.thinking : undefined;
    const asked = (request.thinking as Effort | undefined) ?? suffix ?? configured ?? role.thinking ?? (ctx.thinkingLevel as Effort | undefined) ?? "medium";
    const { level, asked: lowered } = chooseEffort(model, asked);
    if (lowered) notes.push(`${model.id} has no level ${lowered}; it runs at ${level}.`);
    return { model, effort: level, notes, listed: model.provider !== provider && !by.toLowerCase().startsWith(`${model.provider.toLowerCase()}/`) };
  }

  /** Throws where the settings do not say which extensions a child may load. */
  private ready(): void {
    if (this.blocked) throw new Error(`No subagent starts: which extensions it may load is not known. ${this.blocked}`);
  }

  /** The child's model as this session has it. Throws where the session may not use it: it has left the user's list, or the list that alone allowed its provider is gone. */
  private modelOf(child: Child): AnyModel {
    const { ctx } = this.live();
    const { usable, near } = this.models(ctx);
    const own = ctx.model as AnyModel | undefined;
    const model = [...usable, ...(own ? [own] : [])].find((m) => refOf(m) === child.model);
    if (!model || (near && child.listed && model.provider !== own?.provider)) throw new Error(`Nothing was sent. ${child.name} runs on ${child.model}, and this session can no longer use that model. Start a new subagent.`);
    return model;
  }

  /**
   * The user's own list of models, or without one each model with a login. A login alone does not choose a provider for a brief: `near` is then true, and a
   * choice that names no provider keeps to the one that the session runs on.
   */
  private models(ctx: ExtensionContext): { usable: AnyModel[]; near: boolean } {
    const near = ctx.scopedModels.length === 0;
    return { near, usable: near ? (ctx.modelRegistry.getAvailable() as AnyModel[]) : ctx.scopedModels.map((s) => s.model as AnyModel) };
  }

  private freeName(role: string): string {
    let n = 1;
    while (this.byName.has(`${role}-${n}`)) n += 1;
    return `${role}-${n}`;
  }

  private keep(child: Child): void {
    this.children.set(child.id, child);
    this.byName.set(child.name, child.id);
  }

  /** Puts every child in line before any starts, because a start takes each child it finds in line. Other extensions hear of each ahead of that. */
  private enqueue(children: Child[], call: string | undefined): void {
    const { pi } = this.live();
    for (const child of children) {
      this.inbox.withdraw(child.id);
      child.state = "queued";
      child.ended = new Promise((resolve) => (child.resolveEnded = resolve));
      delete child.error;
      delete child.endedAt;
      delete child.told;
    }
    for (const child of children) {
      const { id, name, role, label, model, effort, cwd, dir } = child;
      const file = this.file(child);
      const begun: Begun = { id, name, role, label, model, effort, cwd, dir, ...(file === undefined ? {} : { sessionFile: file }), pass: refTo(child).pass, task: child.waiting.join("\n\n"), ...(call === undefined ? {} : { call }) };
      pi.events.emit(BEGUN_EVENT, begun);
    }
    this.pump();
    this.changed();
  }

  private pump(): void {
    for (const child of this.children.values()) {
      if (this.list().filter((c) => c.state === "running").length >= this.config.maxConcurrent) return;
      if (child.state === "queued" && this.pi) this.start(child);
    }
  }

  private start(child: Child): void {
    const { pi, ctx } = this.live();
    const messages = child.waiting;
    child.waiting = [];
    child.state = "running";
    child.passes += 1;
    child.startedAt = Date.now();
    delete child.text;
    try {
      // While it stood in line, the provider can have stopped the same brief in another child.
      for (const message of messages) this.refuseStopped(message);
      this.ready();
      const model = this.modelOf(child);
      // A message to a child behind its stop is not what the provider stopped, so another child may still get it.
      if (child.stop === undefined || !child.brief) [child.brief, child.said] = child.passes === 1 ? [messages.map(digest), []] : [[], messages.map(digest)];
      this.save(child);
      fs.mkdirSync(child.dir, { recursive: true });
      child.pass = new Pass(this.launchOf(child, model, pi, ctx), messages.join("\n\n"), () => this.changed(), (outcome) => this.end(child, outcome), () => void (child.said = []));
    } catch (error) {
      if (error instanceof StoppedBrief) child.stop = error.stop;
      queueMicrotask(() => this.end(child, { state: "failed", text: "", error: (error as Error).message }));
    }
  }

  private launchOf(child: Child, model: AnyModel, pi: ExtensionAPI, ctx: ExtensionContext): ConstructorParameters<typeof Pass>[0] {
    const role = this.role(child.role);
    const plan = planTools(role, pi);
    const args = ["--mode", "rpc", "--session-dir", child.dir, "--session-id", child.id, "--model", child.model, "--thinking", child.effort];
    // Without a list in the settings a child loads what this session loads: what it was given on its command line, and what pi finds unless it was told not to look.
    const given = GIVEN ?? { files: [], alone: false };
    const listed = this.config.extensions === "all" ? given.files : [...this.config.extensions, ...plan.extensions];
    if (this.config.extensions !== "all" || given.alone) args.push("--no-extensions");
    for (const file of new Map([SELF, ...listed].map((f) => [fs.existsSync(f) ? fs.realpathSync(f) : f, f])).values()) args.push("-e", file);
    if (plan.tools) args.push(...(plan.tools.length ? ["--tools", plan.tools.join(",")] : ["--no-tools"]));
    if (!role.delegates) args.push("--exclude-tools", AGENT_TOOLS.join(","));
    if (role.skills !== "all") args.push("--no-skills");
    for (const file of plan.skills) args.push("--skill", file);
    if (!role.projectContext) args.push("--no-context-files");
    // Every user of the host can read a command line, so the text of a role goes by a file that the pass takes away at its end.
    if (role.prompt) {
      fs.rmSync(this.roleFile(child), { force: true });
      fs.writeFileSync(this.roleFile(child), role.prompt, { mode: 0o600, flag: "wx" });
      args.push(role.promptMode === "replace" ? "--system-prompt" : "--append-system-prompt", this.roleFile(child));
    }
    // This session can be held to fewer models than the settings list, and so is a child that starts children.
    if (ctx.scopedModels.length) args.push("--models", ctx.scopedModels.map((s) => refOf(s.model as AnyModel)).join(","));
    // This session's word on trust, a yes or a no, is for its own folder. For another one pi asks its list of trusted folders, as at the start of a session there.
    if (fs.realpathSync(ctx.cwd) === fs.realpathSync(child.cwd)) args.push(ctx.isProjectTrusted() ? "--approve" : "--no-approve");
    // `PI_EFFORT_POLICY=off`: the child holds the effort level it was launched with, and its own ladder moves it.
    const env = { ...plan.env, [DEPTH_ENV]: String(this.depth + 1), [PARENT_ENV]: ctx.sessionManager.getSessionId(), PI_EFFORT_POLICY: "off", PI_SUBAGENT_CHILD: "1" };
    return { args, cwd: child.cwd, env, title: child.label.trim() || child.name, model, stallMs: this.config.stallMinutes * 60_000, ...(child.stop === undefined ? {} : { stop: child.stop }) };
  }

  private roleFile(child: Child): string {
    return path.join(child.dir, `${child.id}.role.md`);
  }

  private end(child: Child, outcome: Outcome): void {
    const { pass } = child;
    fs.rmSync(this.roleFile(child), { force: true });
    delete child.pass;
    child.state = outcome.state;
    child.text = outcome.text;
    child.endedAt = Date.now();
    const ran = pass ? actual(child, pass) : child;
    if (pass) {
      if (outcome.stop === undefined) delete child.stop;
      else child.stop = outcome.stop;
      child.ran = ran;
      child.faults = [pass.faults, outcome.note].filter(Boolean).join("\n");
      child.spent.turns += pass.spent.turns;
      addUsage(child.spent.usage, pass.spent.usage);
      const { model } = ran;
      const slash = model.indexOf("/");
      this.onUsage(pass.spent.usage);
      const { usage } = pass.spent;
      if (pass.spent.turns) this.write((pi) => pi.appendUsage({ kind: "subagent", provider: model.slice(0, slash), model: model.slice(slash + 1), usage, note: child.name }));
    }
    if (outcome.error) child.error = afterStop(outcome.error, child.stop);
    this.save(child);
    const sessionFile = this.file(child);
    const ended: Ended = {
      id: child.id,
      name: child.name,
      role: child.role,
      state: outcome.state,
      ...(child.error === undefined ? {} : { error: child.error }),
      model: ran.model,
      effort: ran.effort,
      cwd: child.cwd,
      pass: child.passes,
      durationMs: child.endedAt - child.startedAt,
      turns: pass?.spent.turns ?? 0,
      cost: pass?.spent.usage.cost.total ?? 0,
      ...(sessionFile === undefined ? {} : { sessionFile }),
    };
    this.write((pi) => pi.events.emit(ENDED_EVENT, ended));
    this.deliver(child);
    child.resolveEnded?.();
    this.pump();
    this.changed();
  }

  /** Queues the result as a notice, unless a caller waits for it. The first of two twins to end waits for the other, so both arrive together. */
  private deliver(child: Child): void {
    const twin = child.twin === undefined || child.passes > 1 ? undefined : this.children.get(child.twin);
    if (twin && !active(twin) && !twin.told && twin.watchers === 0) this.tell(twin);
    if (child.watchers > 0 || (twin && active(twin) && twin.passes <= 1)) return;
    this.tell(child);
  }

  /** Puts the child's result into the inbox. */
  tell(child: Child): void {
    child.told = true;
    this.inbox.add({ id: child.id, about: () => refTo(child), render: (chars) => this.render(child, chars) });
  }

  private save(child: Child): void {
    const entry = saved(child);
    this.write((pi) => pi.appendEntry(ENTRY, entry));
  }

  /** Runs a write now, or when the session is back from a reload. */
  private write(write: (pi: ExtensionAPI) => void): void {
    if (this.pi) write(this.pi);
    else this.owed.push(write);
  }

  /** Calls `listener` after each change of any child, until the returned function is called. */
  listen(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    this.onChange();
    for (const listener of this.listeners) listener();
  }
}
