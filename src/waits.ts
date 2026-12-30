import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { type Inbox, LEAST_CHARS } from "./inbox.ts";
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
  /** What the last run printed, without a word of pi. Missing where a part of it is only in pi's file. */
  output?: string | undefined;
  /** What pi says of the whole output of the last run, where that is longer than what it hands on. */
  kept?: Kept | undefined;
  stop: AbortController;
}

/** A part of what pi's `bash` gives to programs. `output` is whole up to 1 MiB. */
interface Printed {
  output?: string;
  truncated?: boolean;
  exit_code?: number;
}

/** A part of the details of pi's `bash`. The path is missing where pi could not write the file. */
interface Kept {
  truncation?: unknown;
  fullOutputPath?: string;
}

const OUTPUT_CHARS = 4_000;
const LEAST_EVERY_S = 5;
/** Node runs a longer timer at once. */
const LONGEST_MS = 2 ** 31 - 1;

const pause = (ms: number, signal: AbortSignal): Promise<void> => sleep(ms, undefined, { signal }).catch(() => {});

/** The ids of waits begin anew behind a reload, and a notice of an earlier one can still be in the inbox then. */
const noticeOf = (wait: Wait): string => `${wait.id} ${wait.startedAt}`;

/** Takes away the file with the output of a run that nobody hears of. */
const drop = async (file: string | undefined): Promise<void> => {
  if (file) await rm(file, { force: true }).catch(() => {});
};

/** What tells one run from another: the exit code and all of the output, by the bytes in `file` where pi has kept them. The text for the model does not count, since it has a part of a long output and the name of its file, which is new in each run. */
async function sameness(code: number | undefined, output: string | undefined, file: string | undefined): Promise<string> {
  const hash = createHash("sha256");
  if (file !== undefined) for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  else if (output !== undefined) hash.update(output);
  else throw new Error("the output is too long to compare, and pi could not keep it");
  return `${code} ${hash.digest("hex")}`;
}

/** Runs commands without a model and puts a notice in the inbox when one has something to say. */
export class Waits {
  private readonly waits = new Map<string, Wait>();
  private readonly inbox: Inbox;
  private readonly onChange: () => void;
  private readonly folder: () => string;
  private sequence = 0;

  /** `folder` gives a folder that only the user can read and that goes with the session. */
  constructor(inbox: Inbox, folder: () => string, onChange: () => void) {
    this.inbox = inbox;
    this.folder = folder;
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
    void this.run(wait, ctx).then(async (news) => {
      const file = news && (await this.whole(wait));
      if (!this.waits.delete(wait.id)) {
        await drop(wait.kept?.fullOutputPath);
        return drop(file);
      }
      const where = file ? `the whole output is in ${file}` : "run the command again for all of it";
      const body = (chars: number): string => `${news}\n${shorten(wait.last, Math.min(chars, OUTPUT_CHARS), where)}`.replace(/\n{2,}/g, "\n").trimEnd();
      if (news) this.inbox.add({ id: noticeOf(wait), render: (chars) => tag("wait", { id: wait.id, label: request.label }, body(chars)) });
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
      if (why) this.inbox.add({ id: noticeOf(wait), render: () => tag("wait", { id: wait.id, label: wait.request.label }, `Stopped: ${why}. Start it again if it still matters: ${wait.request.command}`) });
    }
  }

  /** The file with the whole output of the last run: pi's own, or a new one where a notice can cut what pi handed on whole. */
  private async whole({ id, startedAt, last, output, kept }: Wait): Promise<string | undefined> {
    const theirs = kept?.fullOutputPath;
    if (theirs !== undefined) return access(theirs).then(() => theirs, () => undefined);
    if (output === undefined || last.length <= LEAST_CHARS) return undefined;
    try {
      const file = path.join(this.folder(), `${id}-${startedAt}.log`);
      await writeFile(file, output, { mode: 0o600, flag: "wx" });
      return file;
    } catch {
      return undefined;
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
        let kept: Kept | undefined;
        const note = (details: unknown): void => {
          const { truncation, fullOutputPath } = (details ?? {}) as Kept;
          if (truncation || fullOutputPath) kept = details as Kept;
        };
        // The result of a command that was cut short has no details. Those of the last update stand for them.
        const outcome = await ctx.executeTool("bash", { command }, { signal: either, onUpdate: ({ details }) => note(details) });
        note(outcome.result.details);
        // Nobody has heard of the file of the run before.
        if (wait.kept?.fullOutputPath !== kept?.fullOutputPath) await drop(wait.kept?.fullOutputPath);
        wait.kept = kept;
        wait.runs += 1;
        if (signal.aborted) return undefined;
        // Its output so far counts too where the limit cut it.
        const text = (outcome.result.content as Array<{ type: string; text?: string }>).map((p) => p.text ?? "").join("\n").trim();
        const printed = (outcome.result.structuredContent ?? {}) as Printed;
        wait.last = text;
        wait.output = printed.output === undefined ? (kept ? undefined : text) : printed.truncated ? undefined : printed.output;
        if (limit.signal.aborted) return `The time limit of ${minutes} minute(s) passed first, in run ${wait.runs}, and the command was ended. Its output:`;
        // A guard that blocks the command blocks it at each run.
        if (outcome.isError && outcome.durationMs === undefined) return "The command did not run:";
        if (every === undefined) return outcome.isError ? "The command failed:" : "The command ended:";
        if (until === "success" && !outcome.isError) return `The command succeeded at run ${wait.runs}:`;
        const now = until === "change" ? await sameness(printed.exit_code, wait.output, wait.kept?.fullOutputPath) : text;
        if (until === "change" && first !== undefined && now !== first) return `The output changed at run ${wait.runs}:`;
        first ??= now;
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
