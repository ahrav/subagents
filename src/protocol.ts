import type { Usage } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Change, Check } from "./receipts.ts";
import type { Ended as AnswerEnd } from "./stops.ts";

/** Set in each child process to its depth below the main session, counted from 1. */
export const DEPTH_ENV = "PI_SUBAGENTS_DEPTH";
/** Set in each child process to the id of the session that started it. */
export const PARENT_ENV = "PI_SUBAGENT_PARENT_SESSION";
/** The id of a child and, behind a space, the session file of the session that started it. */
export const PARENT_FILE_ENV = "PI_SUBAGENTS_PARENT_FILE";
/** The id of a child whose parent has no list of models. The settings, which the child reads anew, can have one that the user emptied in the parent. */
export const NEAR_ENV = "PI_SUBAGENTS_NEAR";
/** `STOPS_ENV` contains the child ID, a space, then the JSON encoding of the parent's stop records for that child. */
export const STOPS_ENV = "PI_SUBAGENTS_STOPS";

/**
 * Other extensions meet this one on `pi.events`.
 * `subagents:roles` carries a `RoleDirs`; a listener adds the directory of its role files while the event is being emitted.
 * `subagents:begun` carries a `Begun` record each time a pass is put in line, ahead of its start and of the tool's result.
 * `subagents:told` carries a `Told` record behind a message that the user sent by the screen or by `/subagents tell`.
 * `subagents:ended` carries an `Ended` record each time a subagent's pass is over. So is that of a subagent that ended in line.
 */
export const ROLES_EVENT = "subagents:roles";
export const BEGUN_EVENT = "subagents:begun";
export const TOLD_EVENT = "subagents:told";
export const ENDED_EVENT = "subagents:ended";

/**
 * The directories with role files of other packages. `ctx` is the context of the session that looks a role up, for the time of the event. The first event of a
 * session comes in this package's own `session_start`, where a pass that waited over a reload can start, so a listener that loads behind this package has no
 * context of its own yet.
 */
export type RoleDirs = string[] & { readonly ctx?: ExtensionContext };

/** One child as a tool result, a notice and an event name it. */
export interface ChildRef {
  id: string;
  name: string;
  state: "queued" | "running" | "done" | "failed" | "stopped";
  /** Which pass that is, counted from 1. In line it is the one that comes. */
  pass: number;
}

/** What `details` of the results of the `Agent` tools and of a notice hold. */
export interface Details {
  children: ChildRef[];
  /** What a message became, or a stop. */
  became?: Became;
}

/** `read` at the next step or at once, added to the `brief` of a child in line, `resumed` as a new pass, `taken` by an extension of the child, `stopped`. */
export type Became = "read" | "brief" | "resumed" | "taken" | "stopped";

export interface Begun {
  id: string;
  name: string;
  role: string;
  /** What it does, in the few words of the call. */
  label: string;
  /** `provider/id`, and the level. */
  model: string;
  effort: string;
  cwd: string;
  /** The folder of its session file, whose name ends with `_<id>.jsonl`. pi makes the file at the first start. */
  dir: string;
  sessionFile?: string;
  /** Which pass comes, counted from 1. */
  pass: number;
  /** The whole text that the child gets. */
  task: string;
  /** The id of the tool call. Absent where the user did it. */
  call?: string;
}

export interface Told {
  id: string;
  became: Became;
  bytes: number;
}

export interface Ended {
  id: string;
  name: string;
  role: string;
  state: "done" | "failed" | "stopped";
  error?: string;
  /** `provider/id` of the model that gave the last answer, and its level. */
  model: string;
  effort: string;
  cwd: string;
  /** Which pass of the subagent ended, counted from 1. */
  pass: number;
  durationMs: number;
  /** Of this pass alone. */
  turns: number;
  cost: number;
  sessionFile?: string;
}

/**
 * A child reports to its parent through `ui.setStatus` with this key. pi writes those calls into the same output stream as its
 * events, so a report keeps its place among them.
 */
export const REPORT_KEY = "subagents";

export type Report =
  /** How many things will wake the child after it settles: its own running children and waits. */
  | { type: "pending"; count: number }
  /** What a grandchild used. */
  | { type: "usage"; usage: Usage }
  /** A check that the child or a grandchild ran. */
  | { type: "check"; check: Check }
  /** What can have changed files since, so that an earlier check is out of date. */
  | { type: "change"; change: Change }
  | { type: "summary"; end: AnswerEnd };

const REPORTS = ["pending", "usage", "check", "change", "summary"];

export function parseReport(text: unknown): Report | undefined {
  if (typeof text !== "string") return undefined;
  try {
    const value = JSON.parse(text) as Report;
    if (value.type === "check" && typeof value.check?.command !== "string") return undefined;
    if (value.type === "change" && typeof value.change?.what !== "string") return undefined;
    if (value.type === "summary" && typeof value.end?.errorMessage !== "string") return undefined;
    return REPORTS.includes(value.type) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function depth(): number {
  const value = Number(process.env[DEPTH_ENV]);
  return Number.isInteger(value) && value > 0 ? value : 0;
}

export function noUsage(): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

export function addUsage(into: Usage, more: Partial<Usage> | undefined): void {
  if (!more) return;
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) into[key] += more[key] ?? 0;
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) into.cost[key] += more.cost?.[key] ?? 0;
}
