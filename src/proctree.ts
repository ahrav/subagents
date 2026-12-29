import * as fs from "node:fs";

export interface ProcStat {
  ppid: number;
  pgrp: number;
  session: number;
  /** Field 22 of /proc/<pid>/stat: the clock ticks from boot to the process's start. */
  start: string;
}

/** `Proc` records process identity at the time of a single stat read. */
export interface Proc {
  pid: number;
  start: string;
}

/** Kill steps use the supplied `ProcessTable` for snapshots and fresh stat reads. */
export interface ProcessTable {
  stat(pid: number): ProcStat | undefined;
  snapshot(): Map<number, ProcStat>;
  /** The clock ticks since boot, in the unit of `ProcStat.start`. */
  now(): number | undefined;
}

/** `readStat` returns `undefined` if the stat read fails or the parsed fields end before field 22. */
function readStat(pid: number): ProcStat | undefined {
  let text: string;
  try {
    text = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return undefined;
  }
  // The command name can contain spaces and parentheses, so its final `)` delimits field 3 (state).
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  const start = fields[19];
  return start === undefined ? undefined : { ppid: Number(fields[1]), pgrp: Number(fields[2]), session: Number(fields[3]), start };
}

let shared: Map<number, ProcStat> | undefined;

/** Kills started in the same synchronous turn share one /proc scan. The queued microtask clears the cache when it runs. */
function readAll(): Map<number, ProcStat> {
  if (shared) return shared;
  const all = new Map<number, ProcStat>();
  let names: string[] = [];
  try {
    names = fs.readdirSync("/proc");
  } catch {}
  for (const name of names) {
    const s = /^\d+$/.test(name) ? readStat(Number(name)) : undefined;
    if (s) all.set(Number(name), s);
  }
  shared = all;
  queueMicrotask(() => (shared = undefined));
  return all;
}

/** Comparing uptime with `ProcStat.start` assumes 100 process clock ticks per second. */
function readTicks(): number | undefined {
  try {
    const seconds = Number(fs.readFileSync("/proc/uptime", "utf8").split(" ")[0]);
    return Number.isFinite(seconds) ? Math.floor(seconds * 100) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `ownTable` returns `table` where `/proc/self`, read through `readSelf`, names `pid`.
 * The link holds the reader's PID in the PID namespace `/proc` was mounted for, so a match shows that the PIDs under `/proc` are the numbers `process.kill` takes.
 * A `/proc` mounted for another PID namespace names another number or fails the read. The result is then `undefined`, as on a platform without `/proc`.
 */
export function ownTable(table: ProcessTable, pid: number, readSelf: () => string): ProcessTable | undefined {
  try {
    return readSelf() === String(pid) ? table : undefined;
  } catch {
    return undefined;
  }
}

export const procTable: ProcessTable | undefined = ownTable({ stat: readStat, snapshot: readAll, now: readTicks }, process.pid, () => fs.readlinkSync("/proc/self"));

/** `isSame` uses the start tick to detect pid reuse; a replacement that starts in the same tick also matches. */
export function isSame(table: ProcessTable, p: Proc): boolean {
  return table.stat(p.pid)?.start === p.start;
}

/**
 * `descendants` follows parent links from `roots` across process groups and sessions, using `snap` to find candidate children.
 * The fresh `ppid` check prunes branches whose parent link went stale after `snap`.
 * The parent recheck discards the candidate batch if the parent's start time changed during collection.
 * A failed stat read prunes the candidate's subtree.
 */
export function descendants(table: ProcessTable, snap: Map<number, ProcStat>, roots: Proc[]): Proc[] {
  const byParent = new Map<number, number[]>();
  for (const [pid, s] of snap) {
    const kids = byParent.get(s.ppid);
    if (kids) kids.push(pid);
    else byParent.set(s.ppid, [pid]);
  }
  const found: Proc[] = [];
  const seen = new Set(roots.map((r) => r.pid));
  const queue = [...roots];
  for (const parent of queue) {
    const kids: Proc[] = [];
    for (const pid of byParent.get(parent.pid) ?? []) {
      const s = seen.has(pid) ? undefined : table.stat(pid);
      if (s && s.ppid === parent.pid) kids.push({ pid, start: s.start });
    }
    if (!kids.length || !isSame(table, parent)) continue;
    for (const kid of kids) seen.add(kid.pid);
    found.push(...kids);
    queue.push(...kids);
  }
  return found;
}

/** Requiring the session id too excludes a process group that reuses `leader` as its id inside another session. */
export function groupMembers(snap: Map<number, ProcStat>, leader: number): Proc[] {
  const members: Proc[] = [];
  for (const [pid, s] of snap) if (pid !== leader && s.pgrp === leader && s.session === leader) members.push({ pid, start: s.start });
  return members;
}

/**
 * `inSession` is true while `p` runs with its recorded start time in session `session`.
 * The kernel keeps a number allocated while a process holds it as its session ID, so the PID and the group ID of that number stay with the session's processes.
 */
function inSession(table: ProcessTable, p: Proc, session: number): boolean {
  const s = table.stat(p.pid);
  return s?.start === p.start && s.session === session;
}

function unique(procs: Proc[]): Proc[] {
  const seen = new Set<number>();
  return procs.filter((p) => !seen.has(p.pid) && seen.add(p.pid));
}

export interface KillTarget {
  pid: number;
  /** The kernel reserves the child's PID until the parent collects its exit. During that interval, the PID identifies the child and the matching group ID identifies its process group. */
  holdsPid(): boolean;
  /** `exitTick` records the table clock at the child's exit event. Reaping the child releases its PID for reuse. */
  exitTick?: number;
}

export type Send = (pid: number, signal: "SIGTERM" | "SIGKILL") => void;

/**
 * Pass the processes returned by `terminate` to `finish` as `recorded`.
 * `terminate` records group members and their descendants. While `child.holdsPid()` is true, it also records the child's descendants. After PID release, it selects group members only if the snapshot shows the child's PID is vacant, `child.exitTick` is defined, and the member's start tick precedes `child.exitTick`.
 * SIGTERM goes to the group ID while the child holds its PID or a selected member stands in the child's session, and by PID to each recorded process outside the group. With neither, it goes by PID to each recorded process.
 * `first` runs once the record stands and ahead of every SIGTERM. A caller that ends the child there keeps in the record each process that the table links to the job through its parent link to the child alone: the kernel hands such a process to another parent when the child ends.
 */
export function terminate(table: ProcessTable | undefined, child: KillTarget, send: Send, first?: () => void): Proc[] {
  if (!table) {
    first?.();
    send(-child.pid, "SIGTERM");
    return [];
  }
  const snap = table.snapshot();
  const holds = child.holdsPid();
  const self = holds ? snap.get(child.pid) : undefined;
  // After the parent collects the child's exit, a process at the child's PID indicates PID reuse.
  // A start before `exitTick` identifies a candidate job member: PID reuse can precede the exit event.
  // The exit event reads `exitTick` after the collection that releases the PID. libuv collects every exited child of one pass before it runs the first exit callback,
  // so the gap is microseconds for a child collected alone and about a millisecond where one pass collects 16 children.
  // A member of a group that takes the PID inside that gap passes this check where a tick boundary falls between the member's start and the read.
  const exited = child.exitTick;
  const group = groupMembers(snap, child.pid);
  const members = holds ? group : exited !== undefined && !snap.has(child.pid) ? group.filter((p) => Number(p.start) < exited) : [];
  const below = descendants(table, snap, [...(self ? [{ pid: child.pid, start: self.start }] : []), ...members]);
  // A held child PID or a live member of the child's session keeps child.pid reserved, so the group of that ID holds the job's processes alone, whatever their start time.
  // That reservation can end between the check and send.
  const toGroup = holds || members.some((p) => inSession(table, p, child.pid));
  const recorded = unique([...members, ...below]);
  first?.();
  if (toGroup) send(-child.pid, "SIGTERM");
  const inGroup = new Set(toGroup ? group.map((p) => p.pid) : []);
  for (const p of recorded) if (!inGroup.has(p.pid) && isSame(table, p)) send(p.pid, "SIGTERM");
  return recorded;
}

/** When `table` is undefined, both `terminate` and `finish` target only the process group identified by `child.pid`. */
export function finish(table: ProcessTable | undefined, child: KillTarget, recorded: Proc[], send: Send): void {
  if (!table) {
    send(-child.pid, "SIGKILL");
    return;
  }
  const holds = child.holdsPid();
  const self = holds ? table.stat(child.pid) : undefined;
  const standing = recorded.filter((p) => isSame(table, p));
  const roots = [...standing, ...(self ? [{ pid: child.pid, start: self.start }] : [])];
  const snap = roots.length ? table.snapshot() : new Map<number, ProcStat>();
  const late = descendants(table, snap, roots);
  // A held child PID or a live member of the child's session keeps child.pid reserved. That reservation can end between the check and send.
  if (holds || standing.some((p) => inSession(table, p, child.pid))) send(-child.pid, "SIGKILL");
  for (const p of unique([...standing, ...late])) if (isSame(table, p)) send(p.pid, "SIGKILL");
}
