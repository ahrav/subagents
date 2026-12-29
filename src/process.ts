import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { JsonlReader } from "./jsonl.ts";
import { type KillTarget, finish, procTable, terminate } from "./proctree.ts";

const STDERR_TAIL_CHARS = 4096;
const EXIT_GRACE_MS = 5000;

export interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

export interface PiProcessOptions {
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /** Selects RPC lines by their first bytes; the rest are skipped unparsed. */
  wants(head: string): boolean;
  onRecord(record: Record<string, unknown>): void;
  /** Runs once, after the process has ended and its output has been read. */
  onExit(exit: Exit): void;
}

const real = (file: string): string => {
  try {
    return realpathSync(file);
  } catch {
    return resolve(file);
  }
};

/** Whether this process is pi: a script of the pi package that runs this session, or pi's own binary. Another program can run a session inside. */
export function isPi(): boolean {
  const home = real(getPackageDir());
  const script = process.argv[1];
  return dirname(real(process.execPath)) === home || (script !== undefined && real(script).startsWith(home + sep));
}

/** The command for a child, from the pi that runs this session. Only a program that brings no Node and no pi script of its own takes `pi` from PATH. */
export function piCommand(args: string[]): { command: string; args: string[] } {
  const home = real(getPackageDir());
  if (dirname(real(process.execPath)) === home) return { command: process.execPath, args };
  if (isPi()) return { command: process.execPath, args: [process.argv[1]!, ...args] };
  try {
    const { bin } = JSON.parse(readFileSync(join(home, "package.json"), "utf8")) as { bin?: { pi?: string } };
    if (bin?.pi && /^(node|bun)(\.exe)?$/.test(basename(process.execPath).toLowerCase())) return { command: process.execPath, args: [join(home, bin.pi), ...args] };
  } catch {}
  return { command: "pi", args };
}

/** What a command line of pi says about extensions. A file gets its whole path, and a package keeps its name. */
export function extensionFlags(argv: readonly string[]): { files: string[]; alone: boolean } {
  const files = argv.flatMap((word, i) => {
    const file = argv[i + 1];
    return (word === "-e" || word === "--extension") && file !== undefined ? [/^(npm|git|github|https?|ssh|builtin|file):|^~/.test(file) ? file : resolve(file)] : [];
  });
  return { files, alone: argv.includes("--no-extensions") || argv.includes("-ne") };
}

/** One `pi --mode rpc` process in a process group of its own. It leaves when its stdin closes, so it ends with this process. */
export class PiProcess {
  private readonly options: PiProcessOptions;
  private readonly child: ChildProcess;
  private readonly reader: JsonlReader;
  private readonly pending = new Map<string, { resolve(data: unknown): void; reject(error: Error): void }>();
  private sequence = 0;
  private stderr = "";
  private closed = false;

  constructor(options: PiProcessOptions) {
    this.options = options;
    this.reader = new JsonlReader(options.wants, (line) => this.read(line));
    const { command, args } = piCommand(options.args);
    this.child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
      windowsHide: true,
    });
    for (const stream of [this.child.stdin, this.child.stdout, this.child.stderr]) stream?.on("error", () => {});
    this.child.stdout?.on("data", (chunk: Buffer) => this.reader.push(chunk));
    this.child.stderr?.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(-STDERR_TAIL_CHARS);
    });
    this.child.once("error", (error) => {
      this.stderr = `${this.stderr}\n${error.message}`.trim();
      if (this.child.pid === undefined) this.close(null, null);
    });
    this.child.once("exit", (code, signal) => {
      // A process the child left behind can hold the output pipes open, so `close` gets a bounded wait.
      setTimeout(() => this.close(code, signal), 500).unref();
    });
    this.child.once("close", (code, signal) => this.close(code, signal));
  }

  get running(): boolean {
    return !this.closed && this.child.exitCode === null && this.child.signalCode === null;
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  /** Bytes received so far; a change shows that the child is alive. */
  get bytes(): number {
    return this.reader.stats.bytes;
  }

  /** `answered` runs at the answer's place in the stream, before any later record is read. The promise resolves after it. */
  request(command: Record<string, unknown>, answered: (data?: unknown) => void = () => {}): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.running || !this.child.stdin?.writable) return reject(new Error("the process has ended"));
      const id = `d${++this.sequence}`;
      this.pending.set(id, { resolve: (data) => (answered(data), resolve()), reject });
      this.write({ ...command, id });
    });
  }

  write(record: Record<string, unknown>): void {
    if (this.running && this.child.stdin?.writable) this.child.stdin.write(`${JSON.stringify(record)}\n`);
  }

  /** Lets an idle child leave by itself. Processes it started on purpose stay. */
  end(): void {
    if (!this.running) return;
    this.child.stdin?.end();
    setTimeout(() => this.kill(), EXIT_GRACE_MS).unref();
  }

  /** Ends the child and every process below it: SIGTERM, then SIGKILL for what is left. */
  kill(): void {
    const { child } = this;
    if (!this.running || child.pid === undefined) return;
    const target: KillTarget = {
      pid: child.pid,
      holdsPid: () => child.exitCode === null && child.signalCode === null,
    };
    const send = (pid: number, signal: "SIGTERM" | "SIGKILL"): void => {
      try {
        process.kill(pid, signal);
      } catch {}
    };
    const recorded = terminate(procTable, target, send);
    setTimeout(() => finish(procTable, target, recorded, send), EXIT_GRACE_MS);
  }

  private read(line: string): void {
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (record.type !== "response") return this.options.onRecord(record);
    const entry = this.pending.get(String(record.id));
    if (!entry) return;
    this.pending.delete(String(record.id));
    if (record.success === true) entry.resolve(record.data);
    else entry.reject(new Error(typeof record.error === "string" ? record.error : `${String(record.command)} failed`));
  }

  private close(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.pending.values()) entry.reject(new Error("the process has ended"));
    this.pending.clear();
    this.options.onExit({ code, signal, stderr: this.stderr.trim() });
  }
}
