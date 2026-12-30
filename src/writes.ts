import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const ENTRY = "subagents-seen";
/** A claim whose holder has given no sign for this long is abandoned when that process is gone. A holder gives one four times as often. */
const CLAIM_MS = 10_000;
/** After this long without a sign another process has the number of the holder. */
const REUSED_MS = 60 * CLAIM_MS;

interface Seen {
  file: string;
  state: string;
}

/** The path behind every link. What is not there yet gets the one that it will have. */
const behindLinks = (file: string): Promise<string> =>
  fs.realpath(file).catch(async () => (path.dirname(file) === file ? file : path.join(await behindLinks(path.dirname(file)), path.basename(file))));

/** The file that a tool of pi means by `name`. */
async function locate(name: string, cwd: string): Promise<string> {
  const plain = name.startsWith("file://") ? fileURLToPath(name) : name.replace(/^~(?=\/|$)/, () => homedir());
  return behindLinks(path.resolve(cwd, plain));
}

/** What tells the state of a file from another one: identity, size and time of change. The content is not read, so a large file costs no more than a small one. No file, no state. */
async function stateOf(file: string): Promise<{ state: string; empty: boolean } | undefined> {
  const stat = await fs.stat(file, { bigint: true }).catch(() => undefined);
  return stat?.isFile() ? { state: `${stat.ino} ${stat.size} ${stat.mtimeNs}`, empty: stat.size === 0n } : undefined;
}

/** The folder for claims. Others can write into the one for temporary files, so a folder there that is not this user's alone counts for nothing. */
async function claimFolder(): Promise<string | undefined> {
  const user = process.getuid?.();
  const dir = path.join(tmpdir(), `subagents-claims-${user ?? "all"}`);
  await fs.mkdir(dir, { mode: 0o700 }).catch(() => {});
  const stat = await fs.lstat(dir).catch(() => undefined);
  return stat?.isDirectory() && (user === undefined || (stat.uid === user && (stat.mode & 0o077) === 0)) ? dir : undefined;
}

/** Makes a file that names this process. False where it is there already. */
async function make(file: string): Promise<boolean> {
  try {
    await fs.writeFile(file, String(process.pid), { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

const isGone = (pid: number): boolean => {
  try {
    return !(pid > 0) || !process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
};

/** What became of the holder of a claim, or of the claim itself. */
async function look(file: string): Promise<"held" | "abandoned" | "ended"> {
  try {
    const age = Date.now() - (await fs.stat(file)).mtimeMs;
    return age > REUSED_MS || (age > CLAIM_MS && isGone(Number(await fs.readFile(file, "utf8")))) ? "abandoned" : "held";
  } catch {
    return "ended";
  }
}

/** Takes away an abandoned claim. Of all that find it so, the one that makes the file `turn` goes on, and it looks again, since another one can have been through by then. */
async function clear(file: string): Promise<void> {
  const turn = `${file}.turn`;
  if (!(await make(turn))) {
    if ((await look(turn)) === "abandoned") await fs.rm(turn, { force: true });
    return;
  }
  if ((await look(file)) === "abandoned") await fs.rm(file, { force: true });
  await fs.rm(turn, { force: true });
}

/** Claims a file against the other children of this host. Gives what ends the claim, or undefined while another one holds it. Where no claim can be written, the check of the state stands alone. */
async function claim(file: string): Promise<(() => Promise<void>) | undefined> {
  try {
    const dir = await claimFolder();
    if (dir === undefined) return async () => {};
    const mine = path.join(dir, `${createHash("sha256").update(file).digest("hex").slice(0, 32)}.claim`);
    if (!(await make(mine))) {
      const found = await look(mine);
      if (found === "abandoned") await clear(mine);
      // One that has ended since then leaves the file free, and whoever makes it first has it.
      if (found === "held" || !(await make(mine))) return undefined;
    }
    const beat = setInterval(() => void fs.utimes(mine, new Date(), new Date()).catch(() => {}), CLAIM_MS / 4);
    beat.unref();
    return async () => {
      clearInterval(beat);
      await fs.rm(mine, { force: true }).catch(() => {});
    };
  } catch {
    return async () => {};
  }
}

/**
 * Refuses a child's `write` over a file that is not as the child last read or wrote it, since that would undo what another agent did there. `edit` reads the
 * file afresh and needs no such check. Each of the two claims its file from the look at it to its own end, so no other child changes the file in between. A
 * claim that is taken refuses the call, and nothing waits. The session file keeps what the child has seen, for its later passes.
 */
export function guardWrites(pi: ExtensionAPI): void {
  /** What the child knows of each file, and the moment that this is from. */
  const seen = new Map<string, { state: string; at: number }>();
  let moment = 0;
  /** The claims of this child. Its calls on one file share a claim, since pi runs them one behind the other. */
  const claims = new Map<string, { calls: number; end: Promise<(() => Promise<void>) | undefined> }>();
  /** Claims on their way out. One that comes behind them on the same file is no one else's. */
  let dropped: Promise<unknown> = Promise.resolve();
  /** Calls at work: the file, and what the child will have seen of it where that is known ahead of the end. */
  const calls = new Map<string, { file: string; claimed: boolean; shows?: () => Promise<{ state: string; at: number } | undefined> }>();
  const recall = (_event: unknown, ctx: ExtensionContext): void => {
    seen.clear();
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === "custom" && entry.customType === ENTRY) seen.set((entry.data as Seen).file, { state: (entry.data as Seen).state, at: 0 });
    }
  };
  pi.on("session_start", recall);
  pi.on("session_tree", recall);
  // A reload in the middle of a call leaves no one else who could end its claim.
  pi.on("session_shutdown", async () => void (await Promise.all([...claims.values()].map(async ({ end }) => (await end)?.()))));
  pi.on("tool_call", async ({ toolName, toolCallId, input }, { cwd }) => {
    const name = (input as { path?: unknown }).path;
    if (!["read", "write", "edit"].includes(toolName) || typeof name !== "string") return undefined;
    const file = await locate(name, cwd).catch(() => undefined);
    // The tool itself says what is wrong with the name.
    if (file === undefined) return undefined;
    const refuse = (why: string) => ({ block: true, reason: `Nothing was written. ${name} ${why}` });
    const claimed = toolName !== "read";
    const call: NonNullable<ReturnType<typeof calls.get>> = { file, claimed };
    calls.set(toolCallId, call);
    if (claimed) {
      const own = claims.get(file) ?? { calls: 0, end: dropped.then(() => claim(file)) };
      own.calls += 1;
      claims.set(file, own);
      if (!(await own.end)) return refuse("is being changed by another agent at this moment. Read it again, and keep that change in what you write.");
    }
    const at = (moment += 1);
    const now = await stateOf(file);
    const known = seen.get(file)?.state;
    const same = now !== undefined && known === now.state;
    // A change while the file is being read can be missing from what the child gets, so the state ahead of the call counts.
    if (toolName === "read") call.shows = async () => now && { state: now.state, at };
    // An edit shows its own place alone. What the child had not seen ahead of it stays unseen.
    else if (toolName === "write" || same) {
      call.shows = async () => {
        const left = await stateOf(file);
        return left && { state: left.state, at: (moment += 1) };
      };
    }
    // Without the tool `read` there is no way out of a refusal. An empty file that nobody read has nothing to lose.
    if (toolName !== "write" || !now || same || (now.empty && !known) || !pi.getActiveTools().includes("read")) return undefined;
    return refuse(known ? "has changed since you last read it, so another agent can be at work on it. Read it again, and keep that change in what you write." : "is there already, and you have not read it with the tool read. Read it first, so that nothing is lost that another agent wrote.");
  });
  // Behind every handler of the result: what a formatter makes of the file is the child's own doing.
  pi.on("tool_execution_end", async ({ toolCallId, isError }) => {
    const call = calls.get(toolCallId);
    if (!call) return;
    calls.delete(toolCallId);
    const { file } = call;
    try {
      const now = isError ? undefined : await call.shows?.();
      const known = seen.get(file);
      // A read that ends behind a later write tells of a file that is gone.
      if (!now || (known && known.at > now.at)) return;
      seen.set(file, now);
      if (known?.state !== now.state) pi.appendEntry<Seen>(ENTRY, { file, state: now.state });
    } finally {
      const own = call.claimed ? claims.get(file) : undefined;
      if (own && (own.calls -= 1) === 0) {
        claims.delete(file);
        await (dropped = Promise.all([dropped, own.end.then((end) => end?.())]).then(() => undefined));
      }
    }
  });
}
