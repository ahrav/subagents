import type { Usage } from "@earendil-works/pi-ai";

/** Set in each child process to its depth below the main session, counted from 1. */
export const DEPTH_ENV = "PI_SUBAGENTS_DEPTH";

/**
 * Other extensions meet this one on `pi.events`.
 * `subagents:roles` carries an array of directories; a listener adds the directory of its role files while the event is being emitted.
 * `subagents:ended` carries an `Ended` record each time a subagent's pass is over.
 */
export const ROLES_EVENT = "subagents:roles";
export const ENDED_EVENT = "subagents:ended";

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
  | { type: "usage"; usage: Usage };

export function parseReport(text: unknown): Report | undefined {
  if (typeof text !== "string") return undefined;
  try {
    const value = JSON.parse(text) as Report;
    return value.type === "pending" || value.type === "usage" ? value : undefined;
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
