import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Config, loadConfig } from "./config.ts";
import { type Answered, Ends, type Standing, saidOf } from "./ends.ts";
import { JsonlReader } from "./jsonl.ts";
import { type Launch, type Outcome, Pass, type Place, type Spent, type State } from "./pass.ts";
import { Inbox } from "./inbox.ts";
import { givenBy, isPi } from "./process.ts";
import { type AnyModel, type Effort, chooseEffort, familyOf, findModel, firstModel, isEffort, isRouter, ladderOrder, orderApart, parseModelRequest, refOf } from "./models.ts";
import { BEGUN_EVENT, type Became, type Begun, type ChildRef, DEPTH_ENV, ENDED_EVENT, type Ended, NEAR_ENV, PARENT_ENV, PARENT_FILE_ENV, type RoleDirs, ROLES_EVENT, type Report, STOPS_ENV, TOLD_EVENT, type Told, addUsage, depth, noUsage } from "./protocol.ts";
import { type Role, type Roles, loadRoles } from "./roles.ts";
import { type Ended as AnswerEnd, type Stop, endOf, holding, isWhole, makerFor, parted, saidToBe, stepBehind, stopIn, stopsAfter, withStop } from "./stops.ts";
import { inert, tag } from "./tags.ts";
import { AGENT_TOOLS, planTools } from "./tools.ts";

const ENTRY = "subagents";
const ANSWER = "subagents-answer";
const RESULT_CHARS = 10_000;
const QUIT_WAIT_MS = 3000;
const SELF = fileURLToPath(new URL("./index.ts", import.meta.url));
/** What this session was given on its command line, read while its files are where pi found them. Another program that runs pi inside has a command line of its own. */
const GIVEN = isPi() ? givenBy(process.argv.slice(2)) : undefined;

/** What the session file keeps about a child, enough to resume it later. */
export interface Saved {
  id: string;
  name: string;
  label: string;
  role: string;
  model: string;
  effort: Effort;
  /** True where the call, a setting or a role file of the user named the provider. The child may then stay there when the user's list goes. */
  named?: boolean;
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
  stops?: Stop[];
  /** The model and level that gave the last answer, where they differ from the launch. */
  ran?: { model: string; effort: string };
  /** Of all its passes. */
  spent: Spent;
  /** Of its last pass alone. */
  turns?: number;
  /** What the tool results of its last pass say of the checks that it ran, where there is something to say. */
  receipt?: string;
  /** The bytes of the child's session file that are of that pass, since all passes and all forks of this session share the file. While a pass runs, `to` is missing until a stopped summary is saved, and then `stops` covers the answers up to `to`. */
  part?: [from: number, to?: number];
  /** The id of the child that works on the same brief on another model family. */
  twin?: string;
  /** The model families that this child was started to stay outside of: the author's, or that of its twin. */
  apart?: string[];
  /** How many whole answers each model gave, over all passes. */
  by?: Record<string, number>;
}

export interface Child extends Saved {
  pass?: Pass;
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
  const { id, name, label, role, model, effort, named, cwd, dir, state, passes, startedAt, endedAt, error, brief, said, stop, stops, ran, spent, turns, receipt, part, twin, apart, by } = c;
  return { id, name, label, role, model, effort, ...(named ? { named } : {}), cwd, dir, state, passes, startedAt, ...(endedAt === undefined ? {} : { endedAt }), ...(error === undefined ? {} : { error }), ...(brief === undefined ? {} : { brief }), ...(said === undefined ? {} : { said }), ...(stop === undefined ? {} : { stop }), ...(stops === undefined ? {} : { stops }), ...(ran === undefined ? {} : { ran }), spent, ...(turns === undefined ? {} : { turns }), ...(receipt === undefined ? {} : { receipt }), ...(part === undefined ? {} : { part }), ...(twin === undefined ? {} : { twin }), ...(apart === undefined ? {} : { apart }), ...(by === undefined ? {} : { by }) };
};

/**
 * An id that `taken` does not have and no session in `dir`: a child with the id of another would go on in that one's session. Nothing of the child's name is in
 * it, since it stands on the child's command line, which every user of the host can read.
 */
export function freeId(dir: string, taken: (id: string) => boolean, random = (): string => randomBytes(8).toString("hex")): string {
  const there = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  for (;;) {
    const id = random();
    if (!taken(id) && !there.some((name) => name.endsWith(`_${id}.jsonl`))) return id;
  }
}

export const refTo = ({ id, name, state, passes }: Child): ChildRef => ({ id, name, state, pass: passes + (state === "queued" ? 1 : 0) });

const digest = (brief: string): string => createHash("sha256").update(brief.trim()).digest("hex");

/** The reason of an end that came after a provider's stop, with the words of the stop ahead of it. */
const afterStop = (error: string, stop: string | undefined): string => (stop === undefined || error.includes(stop) ? error : `${stop}. After that: ${error}`);

interface Answer {
  kind: Stop["kind"];
  said: string;
  of: Answered[];
}

const step = (one: Stop, all: readonly Stop[]): string => stepBehind(one.kind, [...new Set(all.filter(({ kind }) => kind === "filter").map(({ by }) => by))]);

const busy = ({ name }: Standing): string => `"${name}" is still at work on it. Wait for its result.`;

/** Thrown for a brief that a provider stopped, with the words of that stop. */
class StoppedBrief extends Error {
  readonly stop: string;
  constructor(one: Standing, all: readonly Standing[], next = one.atWork ? busy(one) : step(one, all)) {
    super(`Nothing went out: the provider stopped this same brief in "${one.name}" (${inert(one.words)}). ${next}`);
    this.stop = one.words;
  }
}

const blocker = (all: readonly Standing[], maker?: string): Standing | undefined => all.find(({ atWork, kind }) => atWork && kind !== "over") ?? holding(all, maker);

/** Throws where one of `all` holds its text back from the models of `maker`, or from every model where no maker is given. */
function refuse(all: readonly Standing[], maker?: string, child?: Child): void {
  const one = blocker(all, maker);
  if (one && one.id === child?.id) throw new Error(`Nothing was sent. The provider stopped the last request of ${one.name} (${inert(one.words)}), and a message would send it again. ${step(one, all)}`);
  if (one) throw new StoppedBrief(one, all);
}

/** Hands on each record of a session file from the byte `from` on whose first bytes `wants` accepts, and holds one piece of the file at a time. A file that is gone and a line that broke off give none. Any other fault is thrown. */
function readRecords<T>(file: string, wants: (head: string) => boolean, onRecord: (record: T) => void, from = 0): void {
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
    for (let at = from; ; ) {
      const chunk = Buffer.allocUnsafe(1 << 20);
      const length = fs.readSync(fd, chunk, 0, chunk.length, at);
      if (length === 0) break;
      at += length;
      reader.push(chunk.subarray(0, length));
    }
    reader.push(Buffer.from("\n"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`${file} does not read: ${(error as Error).message}`);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Whether a line of a session file is an answer of the model, by its first bytes. */
const isAnswer = (head: string): boolean => head.startsWith('{"type":"message"') && head.includes('"role":"assistant"');

const actual = (child: Child, pass: Pass): { model: string; effort: string } => ({ model: pass.progress.model ?? child.model, effort: pass.progress.effort ?? child.effort });

const active = (c: Saved): boolean => c.state === "queued" || c.state === "running";

/** The sums of two counts by name. */
const joined = (one: Record<string, number> = {}, two: Record<string, number> = {}): Record<string, number> => {
  const sums = { ...one };
  for (const [name, n] of Object.entries(two)) sums[name] = (sums[name] ?? 0) + n;
  return sums;
};

const receiptOf = (child: Child): string => (child.receipt === undefined ? "" : tag("receipt", {}, child.receipt));

/** What a child runs on now, or gave its last answer on. */
const ranOn = (child: Child): { model: string; effort: string } => (child.pass ? actual(child, child.pass) : (child.ran ?? child));

/** The parts of a session file's record that say what became of a child. */
interface SessionRecord {
  type: string;
  id: string;
  parentSession?: string;
  customType?: string;
  data?: unknown;
}

/** The order in which extensions of the owner's login move a session behind a fault or a stop: words `provider/id`, most preferred first. */
const ORDER_ENV = "FILTER_RECOVERY_ORDER";

interface Choice {
  /** The families that the choice was to stay outside of, without that of the model where the call or a lack of others took it from there. */
  apart: string[];
  model: AnyModel;
  effort: Effort;
  notes: string[];
  named: boolean;
}

const familyOfRef = (ref: string): string => familyOf({ id: ref.slice(ref.indexOf("/") + 1) });

const textsOf = ({ brief = [], said = [] }: Saved): string[] => [...brief, ...said];

function follow(child: Saved, message: AnswerEnd, through = false, of = textsOf(child)): void {
  const stop = stopIn(message);
  child.stops = stopsAfter(child.stops ?? [], message, of, stop);
  if (stop) child.stop = holding(child.stops, familyOf({ id: message.model ?? "" }))!.words;
  else if (isWhole(message)) delete child.stop;
  if (through) child.said = [];
}

const standsIn = ({ stop, stops = [] }: Saved): Stop | undefined => stops.find(({ kind, words }) => kind !== "over" && words === stop);

const bare = ({ id: _id, name: _name, atWork: _atWork, from: _from, ...stop }: Standing): Stop => stop;

const withStops = (stops: readonly Stop[] = [], stands: readonly Standing[]): Stop[] => stands.reduce<Stop[]>((all, one) => (one.kind === "filter" ? withStop(all, bare(one)) : all), [...stops]);

/** When a stop blocks the record at the child's launch model, the next pass uses the model that the child's guard selected. */
function seatOf(child: Saved): { model: string; effort: string } {
  const { stops = [], ran, model } = child;
  return ran && holding(stops, familyOfRef(model)) && !holding(stops, familyOfRef(ran.model)) ? ran : child;
}

/**
 * The family of the model that gave the child's answer. One that was stopped has none, and its session file can hold a pass of another branch, so for that
 * child each family that answered counts.
 */
const familiesOf = (child: Child): string[] => [ranOn(child).model, ...(child.state === "stopped" ? Object.keys(child.by ?? {}) : [])].map(familyOfRef);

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
  onReceipt: (report: Report) => void = () => {};
  private readonly children = new Map<string, Child>();
  private readonly byName = new Map<string, string>();
  private readonly agentDir: string;
  private pi: ExtensionAPI | undefined;
  readonly lines = new Map<string, string>();
  /** What a child that ended during a reload still has to write to the session. */
  private owed: Array<(pi: ExtensionAPI) => void> = [];
  private ctx: ExtensionContext | undefined;
  private scratch: string | undefined;
  /** The file with the records of a session that keeps none, and how many of them it has. */
  private handed: { file: string; count: number } | undefined;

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
    // Programs that look through session files tell a child's from the user's by the parent that its first line names. pi has no flag for it, and writes that line
    // from this header with the first message.
    const header = ctx.sessionManager.getHeader();
    const [id, ...parent] = (process.env[PARENT_FILE_ENV] ?? "").split(" ");
    // The word is for this session. A pi that a command of it starts can have the same id.
    delete process.env[PARENT_FILE_ENV];
    if (header && header.id === id) header.parentSession ??= parent.join(" ");
    const { config, problems, blocked } = loadConfig(this.agentDir);
    this.config = config;
    this.blocked = blocked;
    this.problems = [...problems, ...this.roles().problems];
    this.inbox.bind(pi, ctx);
    for (const write of this.owed.splice(0)) write(pi);
    this.pump();
  }

  /** Takes over what `former` still holds for the session: results and words that nobody has read, and the folder with the files that they name. */
  inherit(former: Manager): void {
    this.inbox.inherit(former.inbox);
    this.scratch = former.scratch;
    former.scratch = undefined;
  }

  unbind(): void {
    this.pi = undefined;
    this.ctx = undefined;
    this.onChange = () => {};
    this.onUsage = () => {};
    this.onReceipt = () => {};
    this.inbox.unbind();
  }

  /**
   * Reads the children this session's branch knows about, beside those that this process holds. One that was at work when its parent went ended with it, and
   * nobody has told the session. Behind a reload another version of this package held it until now, and the session still waits for it. Otherwise the word goes
   * out with the user's next message. Behind a fork in this process, other extensions heard of the end as the former session went.
   */
  restore(ctx: ExtensionContext, reason?: string): void {
    const reloaded = reason === "reload";
    // What this process holds of a child is newer than each record of it.
    const held = new Set(this.children.keys());
    const last = new Map<string, Saved>();
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === "custom" && entry.customType === ENTRY && !held.has((entry.data as Saved).id)) last.set((entry.data as Saved).id, entry.data as Saved);
    }
    const found = [...last.values()].map((data): Child => ({ ...data, stops: this.stopsOf(data), waiting: [], watchers: 0 }));
    for (const child of found) {
      const one = last.get(child.id)?.stops ? undefined : (standsIn(child) ?? holding(child.stops ?? []));
      if (one) child.stop = one.words;
      else if (!last.get(child.id)?.stops) delete child.stop;
      this.keep(child);
    }
    const cut = found.filter(active);
    if (cut.length && !reloaded) this.inbox.hold();
    for (const child of cut) {
      this.replay(child, child.part?.at(-1));
      const file = this.file(child);
      const turns = this.countCut(child);
      this.end(child, { state: "stopped", text: "", error: reloaded ? "a reload brought another version of this package" : "the main session ended" }, file ? fs.statSync(file).mtimeMs : child.startedAt, reason !== "fork", turns);
      // Its last words are in its session file.
      delete child.text;
    }
  }

  /**
   * Takes from the session file of a child which models gave the answers of its last pass, since the process that counted them is gone, and gives their number.
   * A later pass that another branch started stands in the same file and counts with it: a check is then rather called mixed than whole.
   */
  private countCut(child: Child): number {
    const file = this.file(child);
    // One that stood in line has begun no pass since the part that its record names.
    if (!file || child.state !== "running") return 0;
    const by: Record<string, number> = {};
    let turns = 0;
    try {
      readRecords<{ message: AnswerEnd & { provider?: string; model?: string; thinkingLevel?: string } }>(
        file,
        isAnswer,
        ({ message: { provider, model, thinkingLevel, stopReason } }) => {
          turns += 1;
          if (!provider || !model) return;
          const ref = `${provider}/${model}`;
          child.ran = { model: ref, effort: thinkingLevel ?? child.effort };
          if (stopReason !== "error" && stopReason !== "aborted") by[ref] = (by[ref] ?? 0) + 1;
        },
        child.part?.[0],
      );
    } catch (error) {
      if (child.apart) child.faults = `Which models gave its answers is not known, since ${(error as Error).message}.`;
    }
    child.by = joined(child.by, by);
    return turns;
  }

  /** A folder that only the user can read and that goes when the session ends. It holds whole outputs of commands, and the sessions of children while the main session keeps none. */
  folder(): string {
    return (this.scratch ??= fs.mkdtempSync(path.join(os.tmpdir(), "subagents-")));
  }

  /**
   * The file in which a child reads what this session has on record of its children: the session's own one, or where it keeps none a private one of the same form. That has the
   * records of children alone, it grows with them, and it goes with the folder when the session ends.
   */
  private handOn(): string | undefined {
    const { sessionManager } = this.live().ctx;
    const own = sessionManager.getSessionFile();
    // The path can be relative to this process, and the child can work in another folder.
    if (own !== undefined) return path.resolve(own);
    const file = path.join(this.folder(), `records-${sessionManager.getSessionId()}.jsonl`);
    const records = sessionManager.getEntries().filter((entry) => entry.type === "custom" && [ENTRY, ANSWER].includes(entry.customType));
    const lines = (some: readonly unknown[]): string => some.map((one) => `${JSON.stringify(one)}\n`).join("");
    if (this.handed?.file === file && fs.existsSync(file)) fs.appendFileSync(file, lines(records.slice(this.handed.count)));
    else {
      // A child can read the file at any time, so it gets its name once it is whole.
      fs.writeFileSync(`${file}.new`, lines([sessionManager.getHeader(), ...records]), { mode: 0o600 });
      fs.renameSync(`${file}.new`, file);
    }
    this.handed = { file, count: records.length };
    return file;
  }

  /** Puts a record into the session, and at once where the children of a session without a file read it. */
  private record(type: string, data: unknown): void {
    this.write((pi) => {
      pi.appendEntry(type, data);
      try {
        this.handOn();
      } catch {
        // The next start writes the file anew, and no child starts where that fails.
        this.handed = undefined;
      }
    });
  }

  roles(): Roles {
    const { ctx } = this;
    // A listener that walks the array meets directories alone.
    const dirs: RoleDirs = Object.defineProperty([], "ctx", { value: ctx });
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
    const child = this.children.get(this.byName.get(inert(nameOrId)) ?? nameOrId);
    if (child) return child;
    const names = this.list().map((c) => c.name);
    throw new Error(`No subagent is called "${inert(nameOrId)}". ${names.length ? `There are: ${names.slice(-20).join(", ")}.` : "None has been started."}`);
  }

  private replay<C extends Saved>(child: C, from?: number): C {
    const file = this.file(child);
    try {
      if (file) readRecords<{ message: AnswerEnd }>(file, isAnswer, ({ message }) => follow(child, message), from);
    } catch (error) {
      child.stop = `whether the provider stopped it is not known, since ${(error as Error).message}`;
      child.stops = withStop(child.stops ?? [], { by: familyOfRef((child.ran ?? child).model), kind: "unknown", words: child.stop, of: textsOf(child) });
    }
    return child;
  }

  private stopsOf(child: Saved): Stop[] {
    const { stops, stop: words, state, ran, model, part } = child;
    if (stops || (words === undefined && state !== "failed" && state !== "stopped")) return stops ?? [];
    const seen = this.replay({ ...child, stops: [] as Stop[] }, part?.[0]).stops;
    const kind = words === undefined ? "declined" : (endOf({ stopReason: "error", errorMessage: words })?.kind ?? "unknown");
    if (seen.length || words === undefined || kind === "declined") return seen;
    return [...new Set([model, (ran ?? { model }).model].map(familyOfRef))].map((by) => ({ by, kind, words, of: textsOf(child) }));
  }

  private records(): SessionRecord[] {
    const { ctx } = this.live();
    let all: SessionRecord[] = ctx.sessionManager.getEntries();
    const seen = new Set<string>();
    for (let from = ctx.sessionManager.getHeader()?.parentSession; from !== undefined && !seen.has(from); ) {
      seen.add(from);
      const above: SessionRecord[] = [];
      readRecords<SessionRecord>(from, (head) => head.startsWith('{"type":"session"') || [ENTRY, ANSWER].some((type) => head.startsWith(`{"type":"custom","customType":"${type}"`)), (record) => void above.push(record));
      // A session can hold more records than a call takes arguments.
      all = above.concat(all);
      from = above.find((record) => record.type === "session")?.parentSession;
    }
    // A fork begins with the records of the session above it, so each counts where it stands first.
    const ids = new Set<string>();
    return all.filter(({ id, type }) => type === "custom" && !ids.has(id) && ids.add(id));
  }

  private standing(texts: readonly string[], child?: Child): Standing[] {
    const ends = new Ends();
    const last = new Map<string, Saved>();
    /** What was said of each child behind its last record. */
    const said = new Map<string, Array<[Answered, Stop["kind"]]>>();
    const asked = (one: Saved): boolean => one.id === child?.id || textsOf(one).some((text) => texts.includes(text));
    for (const { customType, data } of this.records()) {
      if (customType === ENTRY) {
        const one = data as Saved;
        last.set(one.id, one);
        said.delete(one.id);
        ends.take(one, one.stops ?? (asked(one) ? this.stopsOf(one) : []));
      }
      if (customType !== ANSWER) continue;
      const { kind, of } = data as Answer;
      for (const one of of) {
        said.set(one.id, [...(said.get(one.id) ?? []), [one, kind]]);
        ends.say(one, kind);
      }
    }
    for (const one of last.values()) {
      if (this.children.get(one.id)?.pass || !asked(one) || (!active(one) && one.id !== child?.id)) continue;
      ends.take(one, this.replay({ ...one, stops: ends.own(one.id) }, one.part?.at(-1)).stops);
      for (const [answered, kind] of said.get(one.id) ?? []) ends.say(answered, kind);
    }
    for (const one of this.children.values()) if (one.pass) ends.take(one, one.stops ?? [], one !== child && one.stop !== undefined);
    // The branch of this session can lack what was said of the child on another one.
    if (child && !child.pass) child.stops = ends.own(child.id);
    return ends.all().filter(({ id, of }) => id === child?.id || of.some((text) => texts.includes(text)));
  }

  /**
   * The open ends of `child` that a word with a message to it is about: those in its last record on this branch, which the sender has read. Where none of these is open, the word is
   * about the ones that other branches have on record.
   */
  private meant(child: Child, open: readonly Standing[]): Standing[] {
    const { ctx } = this.live();
    const entry = ctx.sessionManager.getBranch().findLast((one) => one.type === "custom" && one.customType === ENTRY && (one.data as Saved).id === child.id);
    const here = entry?.type === "custom" ? this.stopsOf(entry.data as Saved).filter(({ kind }) => kind === "unknown") : [];
    const own = open.filter(({ id }) => id === child.id);
    const read = own.filter(({ by, from }) => here.some((stop) => stop.by === by && (from.length ? from.some((text) => stop.of.includes(text)) : stop.of.length === 0)));
    return read.length ? read : own;
  }

  private withAnswer(text: string, call = "", child?: Child): { text: string; stands: Standing[] } {
    const { says = this.lines.get(call), rest } = parted(text);
    const wanted = digest(rest);
    const stands = this.standing([wanted], child);
    if (rest !== text && !stands.some(({ kind, of }) => kind !== "over" || of.includes(wanted))) return { text, stands: this.standing([digest(text)], child) };
    const open = stands.filter(({ kind, atWork }) => kind === "unknown" && !atWork);
    const meant = new Set([...(child ? this.meant(child, open) : []), ...open.filter(({ id }) => id !== child?.id)]);
    const kind = open.length && says !== undefined ? saidToBe(says) : undefined;
    // A refusal quotes the end that the next word is about.
    if (!kind || says === undefined) return { text: rest, stands: [...stands.filter((one) => meant.has(one)), ...stands.filter((one) => !meant.has(one))] };
    const of = [...new Map([...meant].map(({ id, by, from }): [string, Answered] => [[id, by, ...from].join(" "), { id, by, of: from }])).values()];
    for (const one of of) {
      const known = this.children.get(one.id);
      if (!known) continue;
      known.stops = saidOf(known.stops ?? [], one, kind);
      if (!standsIn(known)) delete known.stop;
      this.save(known);
    }
    const answer: Answer = { kind, said: says, of };
    this.record(ANSWER, answer);
    return { text: rest, stands: this.standing([wanted], child) };
  }

  launch(request: LaunchRequest): Launched {
    const { pi, ctx } = this.live();
    this.ready();
    const { text: prompt, stands } = this.withAnswer(request.prompt, request.call);
    refuse(stands);
    const role = this.role(request.role);
    const cwd = path.resolve(ctx.cwd, request.cwd ?? ".");
    if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`cwd ${cwd} is not a directory.`);
    const author = request.against ? this.find(request.against) : undefined;
    const avoid = new Set(author ? familiesOf(author) : []);
    const first = this.choose(request, role, ctx, stands, avoid);
    const choices = [first];
    if (request.pair) {
      const { model: _named, ...rest } = request;
      choices.push(this.choose(rest, role, ctx, stands, new Set([...avoid, familyOf(first.model)]), true));
    }
    // The name stands in results and in other text for the model.
    const base = inert(request.name?.trim() ?? "") || this.freeName(role.name);
    const names = request.pair ? choices.map((c) => `${base}-${familyOf(c.model)}`) : [base];
    for (const name of names) {
      // A name and an id reach a child in the same way.
      if (this.children.has(name)) throw new Error(`"${name}" is the id of a subagent. Give the new subagent another name.`);
      const holder = this.byName.get(name);
      if (holder && active(this.children.get(holder)!)) throw new Error(`"${name}" is still at work. Send it a message with steer_subagent, or give the new subagent another name.`);
    }
    const notes = [...new Set(choices.flatMap((c) => c.notes))];
    const { missing } = planTools(role, pi);
    if (missing.length) notes.push(`This session lacks ${missing.join(", ")}, so it runs without.`);
    if (role.lists) notes.push(`The role's list of extensions has no effect here. What a subagent loads stands under extensions in subagents.json.`);
    const dir = ctx.sessionManager.getSessionFile() ? path.join(ctx.sessionManager.getSessionDir(), ctx.sessionManager.getSessionId()) : this.folder();
    const taken = (id: string): boolean => this.children.has(id) || this.byName.has(id) || names.includes(id);
    const children = choices.map(({ apart, model, effort, named }, i): Child => {
      const others = choices.filter((_, k) => k !== i).map((c) => familyOf(c.model));
      const outside = [...new Set([...apart, ...others])].filter((family) => family !== familyOf(model));
      return {
        id: freeId(dir, taken),
        name: names[i] ?? base,
        label: request.label,
        role: role.name,
        model: refOf(model),
        effort,
        ...(named ? { named } : {}),
        ...(outside.length ? { apart: outside } : {}),
        cwd,
        dir,
        state: "queued",
        passes: 0,
        startedAt: Date.now(),
        spent: { turns: 0, usage: noUsage() },
        waiting: [prompt],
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
    const { text: brief, stands } = this.withAnswer(message, asked.call, child);
    const on = seatOf(child);
    refuse(stands, familyOfRef(on.model), child);
    if (!this.file(child)) throw new Error(`Nothing was sent. ${child.name} ended ahead of its first answer, so it has no session to go on in. Start a new subagent with the whole brief.`);
    if (against && against.state !== "done") throw new Error(`Nothing was sent. ${against.name} has no whole answer to hand on: it is ${against.state}.`);
    this.role(child.role);
    this.allowed(child, on.model);
    const { ctx } = this.live();
    const { usable, near } = this.models(ctx);
    const { text = "", effort } = asked.model ? parseModelRequest(asked.model) : {};
    const other = [
      ...(text && refOf(findModel(usable, text, ctx.model?.provider, near)) !== on.model ? [`on ${on.model}`] : []),
      ...(asked.cwd && path.resolve(ctx.cwd, asked.cwd) !== child.cwd ? [`in ${child.cwd}`] : []),
      ...(asked.pair ? ["alone"] : []),
    ];
    if (other.length) throw new Error(`Nothing was sent. ${child.name} goes on ${other.join(" and ")}, as it was started. Start a new subagent for anything else.`);
    const kept = Object.entries({ role: [asked.role, child.role], level: [asked.thinking ?? effort, child.effort], name: [asked.name?.trim(), child.name] }).filter(([, [wish, has]]) => wish && wish !== has);
    child.waiting.push(brief, ...(against ? [`The answer of ${against.name}:\n${[inert(against.text ?? this.lastText(against)), receiptOf(against)].filter(Boolean).join("\n")}`] : []));
    this.enqueue([child], asked.call, asked.label);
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
    const { text, stands } = this.withAnswer(message, call, child);
    if (child.state === "queued") {
      const on = seatOf(child).model;
      refuse(stands, familyOfRef(on), child);
      this.allowed(child, on);
      child.waiting.push(text);
      return { became: "brief", words: `${child.name} has not started yet. The message is added to its brief.` };
    }
    if (child.pass) {
      const onRead = (): void => {
        child.said = [...(child.said ?? []), digest(text)];
        child.stops = withStops(child.stops, stands.filter(({ id }) => id !== child.id));
      };
      const became = now ? await child.pass.interrupt(text, onRead) : await child.pass.steer(text, onRead);
      if (became === "taken") return { became, words: `An extension of ${child.name}'s session took the message for itself, so its model does not get it.` };
      if (became === "read") {
        this.save(child);
        return { became, words: now ? `${child.name} dropped its current step and has the message.` : `${child.name} reads the message at its next step.` };
      }
      await child.ended;
      // The sender's line says nothing of an end that came behind it.
      refuse(this.standing([], child), familyOfRef(seatOf(child).model), child);
      // Another message can have started the next pass by now.
      return this.send(child, text, now, call);
    }
    this.resume(child, text, undefined, call === undefined ? {} : { call });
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

  /**
   * Waits for the current pass and takes its result, so no notice follows. The wait ends early with an urgent notice, about any child, and the result then
   * comes as a notice. True where it did. `together` are the children that the call waits for. An abort ends the wait too and leaves the child running.
   */
  async wait(child: Child, signal: AbortSignal | undefined, together: Child[] = [child]): Promise<boolean> {
    if (!active(child)) return false;
    child.watchers += 1;
    const done: Array<() => void> = [];
    try {
      return await new Promise<boolean>((resolve, reject) => {
        const stop = (): void => reject(new Error(`The wait was cut short. ${child.name} is still at work.`));
        if (signal?.aborted) return stop();
        signal?.addEventListener("abort", stop, { once: true });
        done.push(() => signal?.removeEventListener("abort", stop), this.inbox.whenUrgent(together.map(({ id }) => id), () => resolve(true)));
        void child.ended?.then(() => resolve(false));
      });
    } finally {
      for (const undo of done) undo();
      child.watchers -= 1;
    }
  }

  /** Describes a child with its answer in at most about `chars` characters, and withdraws its pending notice. */
  read(child: Child, { chars = RESULT_CHARS, news = false, nested = false } = {}): string {
    if (!active(child)) child.told = true;
    this.inbox.withdraw(child.id);
    const text = this.render(child, chars, news);
    // What a script reads does not reach the model, so the word on a long command still comes by itself.
    if (!nested) {
      this.inbox.tell(`${child.id} command`);
      this.heard(child);
    }
    return text;
  }

  /** Puts a word on a child's long command into the inbox while the session has not had it, and takes it out where the command has ended. */
  private heed(child: Child): void {
    const id = `${child.id} command`;
    const long = child.pass?.long ?? [];
    const render = (chars: number): string => {
      const text = this.render(child, chars, true);
      this.heard(child);
      return text;
    };
    if (long.some((command) => command.long === "untold")) this.inbox.add({ id, urgent: true, about: () => refTo(child), render });
    else if (long.length) this.inbox.withdraw(id);
    else this.inbox.settle(id);
  }

  /** The session has heard of each command that takes long. */
  private heard(child: Child): void {
    for (const command of child.pass?.long ?? []) command.long = "told";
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

  /** Says which answers of a child came from a family that it was to stay outside of. An extension of the child can move it there. */
  private mixed(child: Child): string | undefined {
    const by = Object.entries(joined(child.by, child.pass?.progress.by));
    const inside = by.filter(([ref]) => child.apart?.includes(familyOfRef(ref)));
    if (!inside.length) return undefined;
    const all = by.reduce((sum, [, n]) => sum + n, 0);
    return `${inside.map(([ref, n]) => `${n} of its ${all} answers came from ${ref}`).join(", ")}, a model of the family that it was to stay outside of. Its word is not wholly that of a second family.`;
  }

  /** `news` leaves out the long commands that the session has heard of. */
  private render(child: Child, chars: number, news = false): string {
    const minutes = ((child.endedAt ?? Date.now()) - child.startedAt) / 60_000;
    const ran = ranOn(child);
    // Minutes and turns are both of the last pass. A record of an earlier version has the turns of all.
    const turns = child.pass?.spent.turns ?? child.turns ?? child.spent.turns;
    const facts = { name: child.name, state: child.state, role: child.role, model: ran.model, effort: ran.effort, minutes: minutes.toFixed(1), turns: String(turns), task: child.label };
    const lines: string[] = [];
    if (child.pass) {
      const { phase, doing, unread } = child.pass.progress;
      lines.push(`At work: ${phase}${doing ? `, ${doing}` : ""}.${unread ? ` ${unread} message(s) not read yet.` : ""}`);
      const long = child.pass.long.filter((command) => !news || command.long === "untold");
      for (const command of long) lines.push(`It has been in one command for ${((Date.now() - command.since) / 60_000).toFixed(1)} minutes: ${command.what}. The command goes on.`);
      if (long.length) lines.push("You hear of a command once. Where it should have ended by now, call steer_subagent: mode now with a message cuts the step short, and mode stop ends the subagent.");
    }
    const file = this.file(child);
    if (ran.model !== child.model) lines.push(`It was started on ${child.model} and changed models on the way.`);
    const mixed = this.mixed(child);
    if (mixed) lines.push(mixed);
    if (child.state === "failed" || child.state === "stopped") {
      const end = `It ${child.state === "failed" ? "failed" : "was stopped"}: ${child.error ?? "no reason recorded"}.`;
      const stop = standsIn(child);
      const next = file ? "A message to it continues its session." : "It has no session to go on in. Start a new subagent with the whole brief.";
      if (child.stop === undefined) lines.push(`${end} ${next}`);
      else lines.push(end, ...(stop ? [step(stop, child.stops ?? [])] : []));
    }
    if (child.faults) lines.push(child.faults);
    const text = active(child) ? "" : (child.text ?? this.lastText(child));
    if (text) lines.push(child.state === "done" ? "" : "Its last words:", shorten(text, chars, `whole answer at the end of ${file ?? "its session"}`));
    if (child.state !== "done" && file) lines.push(`Session: ${file}`);
    return tag("subagent", facts, lines.filter((l, i) => l || i > 0).join("\n"), active(child) ? "" : receiptOf(child));
  }

  private sizeOf(child: Child): number {
    const file = this.file(child);
    return (file && fs.statSync(file, { throwIfNoEntry: false })?.size) || 0;
  }

  /** The last assistant text of the child's last pass in its session file, for a child that ended before this process started. */
  private lastText(child: Child): string {
    const file = this.file(child);
    if (!file) return "";
    const lines = fs.readFileSync(file).subarray(...(child.part ?? [])).toString("utf8").split("\n");
    for (const line of lines.reverse()) {
      if (!line.includes('"role":"assistant"')) continue;
      try {
        const { message } = JSON.parse(line) as { message?: { role?: string; content?: Array<{ type: string; text?: string }> } };
        const text = message?.role === "assistant" ? (message.content ?? []).filter((p) => p.type === "text").map((p) => p.text).join("\n").trim() : "";
        if (text) return text;
      } catch {
        // A killed process can leave a partial line.
        continue;
      }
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
  private choose(request: LaunchRequest, role: Role, ctx: ExtensionContext, stands: readonly Standing[], avoid: ReadonlySet<string>, must = avoid.size > 0): Choice {
    const notes: string[] = [];
    const { usable: all, near } = this.models(ctx);
    const own = this.config.roles[role.name];
    const provider = ctx.model?.provider;
    const second = avoid.size === 0 && role.family === "other" && ctx.model ? new Set([familyOf(ctx.model)]) : avoid;
    const stoppers = new Set(stands.filter(({ kind }) => kind === "filter").map(({ by }) => by));
    const outside = new Set([...second, ...stoppers]);
    // A router can select the provider that stopped the brief.
    const usable = stoppers.size ? all.filter((m) => !isRouter(m)) : all;
    // Only the user chooses a provider. Without his list, a model of another one's role file is looked for at the session's provider, whatever provider it names.
    const held = near && !role.ofUser;
    const open = held ? usable.filter((m) => m.provider === provider) : usable;
    const wishes = held ? role.models.flatMap((name) => [name, name.slice(name.indexOf("/") + 1)]) : role.models;
    let model: AnyModel | undefined;
    let suffix: Effort | undefined;
    /** What named the model, where that is the user's own word. */
    let by = "";
    if (request.model) {
      const asked = parseModelRequest(request.model);
      model = findModel(all, asked.text, provider, near);
      suffix = asked.effort;
      by = asked.text;
      refuse(stands, makerFor(model, stands));
      if (avoid.has(familyOf(model))) notes.push(`It runs on the author's own family, ${familyOf(model)}, as asked.`);
    } else {
      const names = [...(own?.model ? [own.model] : []), ...role.models, ...this.config.models];
      const mine = own?.model ? firstModel(usable, [own.model], provider, outside, near) : undefined;
      const its = mine ? undefined : firstModel(open, wishes, provider, outside, near);
      const found = mine ?? its ?? firstModel(usable, this.config.models, provider, outside, near);
      if (found) {
        ({ model, effort: suffix } = found);
        if (found !== its || role.ofUser) by = found.text;
      } else if (outside.size) {
        model = usable.find((m) => !outside.has(familyOf(m)) && (!near || m.provider === provider));
        if (model && names.length) notes.push(`None of the role's models is usable here, so it runs on ${refOf(model)}, for another model family.`);
      }
      const home = ctx.model as AnyModel | undefined;
      if (!model && (must || (home && stoppers.has(makerFor(home, stands))))) {
        const none = `No model outside the family ${[...outside].join(", ")} is usable here.${near ? " For another provider than the session's, list its models in enabledModels." : ""}`;
        const one = stands.find(({ kind }) => kind === "filter");
        throw one ? new StoppedBrief(one, stands, `${none} Report the stop.`) : new Error(none);
      }
      if (stoppers.size) notes.push(`The provider ${[...stoppers].join(" and ")} stopped this same brief, so it runs at another one.`);
      if (!model) {
        model = home;
        if (!model) throw new Error("No model is selected.");
        if (names.length) notes.push(near ? `None of the role's models is there at ${model.provider}, so it runs on this session's model. For another provider, name it in the call as provider/model or list its models in enabledModels.` : `None of the role's models is usable here, so it runs on this session's model.`);
      }
    }
    if (request.thinking && !isEffort(request.thinking)) throw new Error(`thinking "${request.thinking}" is not a level.`);
    const configured = own?.thinking && isEffort(own.thinking) ? own.thinking : undefined;
    const asked = (request.thinking as Effort | undefined) ?? suffix ?? configured ?? role.thinking ?? (ctx.thinkingLevel as Effort | undefined) ?? "medium";
    const { level, asked: lowered } = chooseEffort(model, asked);
    if (lowered) notes.push(`${model.id} has no level ${lowered}; it runs at ${level}.`);
    const apart = [...second].filter((family) => family !== familyOf(model));
    return { apart, model, effort: level, notes, named: by.toLowerCase().startsWith(`${model.provider.toLowerCase()}/`) };
  }

  /** Throws where the settings do not say which extensions a child may load. */
  private ready(): void {
    // What another program gave the session it runs inside, pi cannot say.
    const why = this.blocked ?? (GIVEN || this.config.extensions !== "all" ? undefined : `This session runs inside another program. List them under extensions in ${path.join(this.agentDir, "subagents.json")}.`);
    if (why) throw new Error(`No subagent starts: which extensions it may load is not known. ${why}`);
  }

  /**
   * A child's model as this session has it, by default the one that it was started on. Throws where the session may not send to it: the model is not on the
   * user's list, or without a list it is at a provider that is not the session's and that nobody named.
   */
  private modelOf(child: Child, ref = child.model): AnyModel {
    const { ctx } = this.live();
    const { usable, near } = this.models(ctx);
    const own = ctx.model as AnyModel | undefined;
    const model = [...usable, ...(own ? [own] : [])].find((m) => refOf(m) === ref);
    const named = child.named && ref.slice(0, ref.indexOf("/")) === child.model.slice(0, child.model.indexOf("/"));
    if (!model || (near && !named && model.provider !== own?.provider)) throw new Error(`Nothing was sent. ${child.name} runs on ${ref}, and this session cannot use that model now. Start a new subagent.`);
    return model;
  }

  private allowed(child: Child, ref: string): AnyModel {
    // Behind a stop or a throttle a guard in the child goes on to a model of its own order, which the user's list can lack. The child's requests go there
    // already. So a message may too, at the provider of the model that the child was started on and while the session may use that one.
    const { ctx } = this.live();
    const [provider, id] = [ref.slice(0, ref.indexOf("/")), ref.slice(ref.indexOf("/") + 1)];
    const listed = this.models(ctx).usable.some((m) => refOf(m) === ref);
    const moved = ref !== child.model && !listed && refOf(this.modelOf(child)).startsWith(`${provider}/`) ? ctx.modelRegistry.find(provider, id) : undefined;
    return (moved as AnyModel | undefined) ?? this.modelOf(child, ref);
  }

  /** Why nothing may go to `there`, where the child says that its model is. During a reload the answer waits until the session is back. */
  private async refusal(child: Child, there: Place | undefined, message?: string): Promise<string | undefined> {
    while (!this.pi) await new Promise<void>((resolve) => void this.owed.push(() => resolve()));
    if (!there) return `${child.name} has no model.`;
    const ref = `${there.provider}/${there.id}`;
    const brief = message === undefined;
    const stands = this.standing(brief ? textsOf(child) : [digest(message)], child);
    // A child that has started is no second try beside another one at work on the same brief.
    const stop = (brief ? holding : blocker)(stands, makerFor(there, stands));
    if (stop && brief && child.passes === 1) child.stop ??= stop.words;
    if (stop) return `The provider stopped what ${child.name} would send to ${ref} (${inert(stop.words)}). ${!brief && stop.atWork ? busy(stop) : step(stop, stands)}`;
    try {
      if (this.allowed(child, ref).baseUrl === there.baseUrl) return undefined;
    } catch {
      return `${child.name} runs on ${ref}, and this session cannot use that model now.`;
    }
    return `${ref} is at another address in the session of ${child.name} than in this one. An extension of this session can have set the address.`;
  }

  /**
   * The user's own list of models, or without one each model with a login. A login alone does not choose a provider for a brief: `near` is then true, and a
   * choice that names no provider keeps to the one that the session runs on.
   */
  private models(ctx: ExtensionContext): { usable: AnyModel[]; near: boolean } {
    const near = process.env[NEAR_ENV] === ctx.sessionManager.getSessionId() || ctx.scopedModels.length === 0;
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

  /** Puts every child in line before any starts, because a start takes each child it finds in line. Other extensions hear of each ahead of that. `label` is the task of the pass where a call names a new one. */
  private enqueue(children: Child[], call: string | undefined, label?: string): void {
    const { pi } = this.live();
    for (const child of children) {
      // A result that the session has not had yet stays on its way, as it is now. That of a twin can still wait for the other's.
      const was = { ...child };
      const waits = was.twin !== undefined && was.passes === 1 && !was.told && was.text !== undefined;
      if (this.inbox.withdraw(child.id) || waits) this.inbox.add({ id: `${child.id} ${was.passes}`, about: () => refTo(was), render: (chars) => this.render(was, chars) });
      if (label) child.label = label;
      child.state = "queued";
      child.ended = new Promise((resolve) => (child.resolveEnded = resolve));
      delete child.error;
      delete child.endedAt;
      delete child.told;
      delete child.receipt;
    }
    for (const child of children) {
      const { id, name, role, label, cwd, dir } = child;
      const { model, effort } = seatOf(child);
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
    child.part = [this.sizeOf(child)];
    try {
      // Several messages go out as one text, so that counts beside each of them.
      const texts = [...new Set([...messages, messages.join("\n\n")].map(digest))];
      const on = seatOf(child);
      // While it stood in line, the provider can have stopped the same brief in another child.
      const stands = this.standing(texts, child);
      refuse(stands, familyOfRef(on.model), child);
      this.ready();
      this.allowed(child, on.model);
      const unanswered = child.stop === undefined ? [] : textsOf(child);
      [child.brief, child.said] = child.passes === 1 ? [texts, []] : [[], [...unanswered, ...texts]];
      child.stops = withStops(child.stops, stands);
      this.save(child);
      fs.mkdirSync(child.dir, { recursive: true });
      // What a summary has of the child's record: each text that the child had read when pi asked for it.
      let summed = textsOf(child);
      const summing = (unread: readonly string[]): void => {
        summed = textsOf(child);
        for (const text of unread) summed.splice(summed.lastIndexOf(digest(text)), 1);
      };
      const heard = (message: AnswerEnd, through: boolean, sent?: boolean): void => {
        follow(child, message, through, sent === undefined ? textsOf(child) : sent ? summed : unanswered);
        if (sent === undefined) return;
        child.part = [child.part![0], this.sizeOf(child)];
        this.save(child);
      };
      child.pass = new Pass(this.launchOf(child, pi, ctx), messages.join("\n\n"), () => this.changed(), (outcome) => this.end(child, outcome), heard, () => this.heed(child), summing);
    } catch (error) {
      if (error instanceof StoppedBrief && child.passes === 1) [child.stop, child.stops] = [error.stop, []];
      queueMicrotask(() => this.end(child, { state: "failed", text: "", error: (error as Error).message }));
    }
  }

  private launchOf(child: Child, pi: ExtensionAPI, ctx: ExtensionContext): Launch {
    const role = this.role(child.role);
    const plan = planTools(role, pi);
    const on = seatOf(child);
    const args = ["--mode", "rpc", "--session-dir", child.dir, "--session-id", child.id, "--model", on.model, "--thinking", on.effort];
    // Without a list in the settings a child loads what this session loads: what it was given on its command line, and what pi finds unless it was told not to look.
    const given = GIVEN ?? givenBy([]);
    const listed = this.config.extensions === "all" ? given.files : [...this.config.extensions, ...plan.extensions];
    if (this.config.extensions !== "all" || given.alone) args.push("--no-extensions");
    for (const file of new Map([SELF, ...listed].map((f) => [fs.existsSync(f) ? fs.realpathSync(f) : f, f])).values()) args.push("-e", file);
    if (plan.tools) args.push(...(plan.tools.length ? ["--tools", plan.tools.join(",")] : ["--no-tools"]));
    const excluded = [...given.excluded, ...(role.delegates ? [] : AGENT_TOOLS)];
    if (excluded.length) args.push("--exclude-tools", excluded.join(","));
    args.push(...given.off);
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
    const { near } = this.models(ctx);
    if (!near) args.push("--models", ctx.scopedModels.map((s) => refOf(s.model as AnyModel)).join(","));
    // This session's word on trust, a yes or a no, is for its own folder. For another one pi asks its list of trusted folders, as at the start of a session there.
    if (fs.realpathSync(ctx.cwd) === fs.realpathSync(child.cwd)) args.push(ctx.isProjectTrusted() ? "--approve" : "--no-approve");
    // `PI_EFFORT_POLICY=off`: the child holds the effort level it was launched with, and its own ladder moves it.
    const parentFile = this.handOn();
    const stops = (child.stops ?? []).filter(({ kind }) => kind !== "over").map(({ by, kind }) => ({ by, kind, words: "", of: [] }));
    const env = { ...plan.env, [STOPS_ENV]: `${child.id} ${JSON.stringify(stops)}`, [DEPTH_ENV]: String(this.depth + 1), [PARENT_ENV]: ctx.sessionManager.getSessionId(), [NEAR_ENV]: near ? child.id : "", [PARENT_FILE_ENV]: parentFile === undefined ? "" : `${child.id} ${parentFile}`, PI_EFFORT_POLICY: "off", PI_SUBAGENT_CHILD: "1" };
    // An extension of the child may move it to another model at a fault, and it reads its order from this name.
    // Children that a check starts work for its answer, so they keep the order that it was given.
    const out = [...(child.apart ?? []), ...stops.map(({ by }) => by)];
    if (out.length) Object.assign(env, { [ORDER_ENV]: orderApart(process.env[ORDER_ENV] ?? this.hostOrder(ctx), out) });
    return { args, cwd: child.cwd, env, title: child.label.trim() || child.name, refuses: (there, message) => this.refusal(child, there, message), passOn: (report) => this.onReceipt(report), stallMs: this.config.stallMinutes * 60_000, commandMs: this.config.commandMinutes * 60_000 };
  }

  /** The order of models that the user's own extensions keep beside them, or undefined where no such file reads. */
  private hostOrder(ctx: ExtensionContext): string | undefined {
    try {
      const ids: unknown = JSON.parse(fs.readFileSync(path.join(this.agentDir, "extensions", "model-ladder.json"), "utf8"));
      return ladderOrder(ids, (provider, id) => ctx.modelRegistry.find(provider, id) !== undefined);
    } catch {
      return undefined;
    }
  }

  private roleFile(child: Child): string {
    return path.join(child.dir, `${child.id}.role.md`);
  }

  /** `turns` are those of a pass that this process did not see. */
  private end(child: Child, outcome: Outcome, at = Date.now(), news = true, turns = 0): void {
    const { pass } = child;
    fs.rmSync(this.roleFile(child), { force: true });
    delete child.pass;
    this.heed(child);
    child.state = outcome.state;
    child.text = outcome.text;
    child.endedAt = at;
    child.turns = pass?.spent.turns ?? turns;
    const ran = pass ? actual(child, pass) : ranOn(child);
    if (pass) {
      child.ran = ran;
      child.by = joined(child.by, pass.progress.by);
      child.faults = [pass.faults, outcome.note].filter(Boolean).join("\n");
      const receipt = pass.receipts.text(child.cwd, outcome.text);
      if (receipt !== undefined) child.receipt = receipt;
      child.spent.turns += pass.spent.turns;
      addUsage(child.spent.usage, pass.spent.usage);
      const { model } = ran;
      const slash = model.indexOf("/");
      this.onUsage(pass.spent.usage);
      const { usage } = pass.spent;
      if (pass.spent.turns) this.write((pi) => pi.appendUsage({ kind: "subagent", provider: model.slice(0, slash), model: model.slice(slash + 1), usage, note: child.name }));
    }
    child.part = [child.part?.[0] ?? 0, this.sizeOf(child)];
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
      turns: child.turns,
      cost: pass?.spent.usage.cost.total ?? 0,
      ...(sessionFile === undefined ? {} : { sessionFile }),
    };
    if (news) this.write((pi) => pi.events.emit(ENDED_EVENT, ended));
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
    this.record(ENTRY, entry);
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
