import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { FAULT } from "./scripted.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
export const pi = path.join(root, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
export const entry = path.join(root, "src/index.ts");

export const script = (...steps) => `SCRIPT:${JSON.stringify(steps)}`;
export const call = (name, args) => ({ tools: [{ name, arguments: args }] });
export const agent = (prompt, more = {}) => call("Agent", { description: "test child", prompt, ...more });
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(check, what, ms = 20_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${typeof what === "function" ? what() : what}`);
    await sleep(20);
  }
}

/** Whether a process is there and no zombie. Without /proc nothing here can tell, so it throws. */
export const alive = (pid) => {
  fs.accessSync("/proc/self/stat");
  try {
    return !/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ESRCH") return false;
    throw error;
  }
};

/** A real pi process in RPC mode with this package and the scripted provider, in an agent directory of its own. */
export class Session {
  static start(options = {}) {
    return new Session(options);
  }

  constructor({ config, settings, roles = {}, files = {}, extensions = {}, args = [], dir, env = {}, program = pi } = {}) {
    this.dir = dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "subagents-test-"));
    this.agentDir = path.join(this.dir, "agent");
    this.cwd = path.join(this.dir, "work");
    this.log = path.join(this.dir, "requests.jsonl");
    for (const d of ["extensions", "agents"]) fs.mkdirSync(path.join(this.agentDir, d), { recursive: true });
    fs.mkdirSync(this.cwd, { recursive: true });
    fs.copyFileSync(path.join(root, "tests/support/scripted.ts"), path.join(this.agentDir, "extensions/scripted.ts"));
    for (const [name, source] of Object.entries(extensions)) fs.writeFileSync(path.join(this.agentDir, "extensions", name), source);
    for (const [name, text] of Object.entries(roles)) fs.writeFileSync(path.join(this.agentDir, "agents", `${name}.md`), text);
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(this.cwd, name)), { recursive: true });
      fs.writeFileSync(path.join(this.cwd, name), text);
    }
    fs.writeFileSync(path.join(this.agentDir, "settings.json"), JSON.stringify({ enabledModels: ["scripted/*"], retry: { baseDelayMs: 5, maxRetries: 3 }, ...settings }));
    if (config) fs.writeFileSync(path.join(this.agentDir, "subagents.json"), JSON.stringify(config));
    this.records = [];
    this.stderr = "";
    /** The calls that the prompts so far script, by tool. */
    this.asked = {};
    this.due = 0;
    /** What the test expects to go wrong. `fails` and `ends` add to the first two. */
    this.expected = [];
    this.ending = [];
    this.lost = [];
    this.broken = [];
    this.faults = [];
    this.rest = "";
    /** Calls that failed in an earlier run of the same directory. */
    const earlier = this.requests();
    this.before = [...earlier.flatMap((r) => r.errors), ...this.nested()].map(([id]) => id);
    this.from = Date.now();
    this.earlier = earlier.length;
    this.odd = [];
    // Tests run on the scripted provider alone. A session gets a home of its own and no login, so a wrong model choice fails instead of spending money.
    const { PATH, TMPDIR = os.tmpdir(), LANG = "C.UTF-8" } = process.env;
    this.env = { PATH, TMPDIR, LANG, HOME: this.dir, PI_CODING_AGENT_DIR: this.agentDir, SCRIPT_LOG: this.log, PI_OFFLINE: "1", AWS_EC2_METADATA_DISABLED: "true", ...env };
    this.child = spawn(process.execPath, [program, "--mode", "rpc", "-e", entry, "--model", "scripted/claude-one", ...args], { cwd: this.cwd, env: this.env, stdio: ["pipe", "pipe", "pipe"] });
    this.child.stdout.on("data", (chunk) => {
      const lines = (this.rest + chunk).split("\n");
      this.rest = lines.pop();
      for (const line of lines.filter(Boolean)) line.startsWith("{") ? this.records.push(JSON.parse(line)) : this.odd.push(line);
    });
    this.child.stderr.on("data", (chunk) => (this.stderr += chunk));
    this.exited = new Promise((resolve) => this.child.once("close", (code, signal) => resolve({ code, signal })));
  }

  send(command) {
    this.child.stdin.write(`${JSON.stringify(command)}\n`);
  }

  /** The answer to a command. A refusal is an error. */
  async rpc(command) {
    const id = `t${Math.random()}`;
    this.send({ ...command, id });
    const answer = await until(() => this.records.find((r) => r.type === "response" && r.id === id), `the answer to ${command.type}`);
    if (!answer.success) throw new Error(`pi refused ${command.type}: ${answer.error}`);
    return answer;
  }

  /** Resolves once the session rests and has run the last prompt. */
  idle(ms) {
    return until(() => this.count("agent_settled") >= this.due && this.records.findLast((r) => r.type === "agent_start" || r.type === "agent_settled")?.type !== "agent_start", "the session to rest", ms);
  }

  /** Sends a prompt once the session rests. A result can start a turn in between: pi refuses the prompt then, and it goes out at the next rest. */
  async prompt(...steps) {
    for (;;) {
      await this.idle();
      const settled = this.count("agent_settled");
      try {
        const answer = await this.rpc({ type: "prompt", message: script(...steps) });
        this.due = settled + 1;
        for (const { name } of steps.flatMap((step) => step.tools ?? [])) this.asked[name] = (this.asked[name] ?? 0) + 1;
        return answer;
      } catch (error) {
        if (!/already processing/.test(error.message)) throw error;
      }
    }
  }

  count(type) {
    return this.records.filter((r) => r.type === type).length;
  }

  settled(n = 1, ms) {
    return until(() => this.count("agent_settled") >= n, () => `settle ${n}: ${JSON.stringify(this.records.slice(-3)).slice(0, 1500)}\n${this.stderr}`, ms);
  }

  /** Requests the scripted provider has answered; depth 0 is the main session. */
  requests(depth) {
    return this.asks(depth).filter((r) => !r.cut);
  }

  /** Each request that reached the provider, also one that was aborted ahead of it. */
  asks(depth) {
    if (!fs.existsSync(this.log)) return [];
    const all = fs.readFileSync(this.log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    return depth === undefined ? all : all.filter((r) => r.depth === depth);
  }

  /** The calls that tools made and that failed, at any level: id and text. */
  nested() {
    const file = `${this.log}.nested`;
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  }

  /** What the session files of this run say of children, also where the session itself was not told. */
  kept() {
    return this.files().flatMap((file) => fs.readFileSync(file, "utf8").split("\n").filter((l) => l.includes('"customType":"subagents"')).map((l) => JSON.parse(l).data)).filter((c) => c.startedAt >= this.from);
  }

  results(tool) {
    return this.records.filter((r) => r.type === "tool_execution_end" && r.toolName === tool).map((r) => ({ text: r.result.content.map((p) => p.text).join("\n"), isError: r.isError }));
  }

  notices() {
    const seen = this.records.filter((r) => r.type === "message_end" && r.message.role === "custom" && r.message.customType === "subagents-notice").map((r) => r.message.content);
    const entries = this.records.filter((r) => r.type === "entry_appended" && r.entry?.customType === "subagents-notice").map((r) => r.entry.content);
    return [...seen, ...entries];
  }

  /** `count` calls end in an error whose text fits `pattern`, in this session or below it. */
  fails(count, pattern) {
    this.expected.push([count, pattern]);
  }

  /** The test ends the child with this process id at a command. The child can still hear of the command's end ahead of its own, or in its next pass. */
  ends(pid) {
    this.ending.push(pid);
  }

  /** The id of the child that has this name, by the results of `Agent`. */
  id(name) {
    return this.records.flatMap((r) => (r.type === "tool_execution_end" && r.toolName === "Agent" ? (r.result.details?.children ?? []) : [])).findLast((c) => c.name === name).id;
  }

  /** The session files of the children, by path. */
  files() {
    return fs.readdirSync(this.agentDir, { recursive: true }).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(this.agentDir, f));
  }

  /** Ends pi as a crash does. */
  async kill() {
    this.killed = true;
    assert.ok(this.child.kill("SIGKILL"), "pi was there to be killed");
    await this.exited;
  }

  /**
   * Quits pi and checks the whole session. A quit that hangs or ends with anything but 0 is an error, and so is each of these unless the test expects it:
   * a call that ended in an error, in this session or below it (`fails`), a child at any level that did not end well (`lost`, each by name and pass),
   * a run whose last answer is no whole one (`broken`, each by its stop reason), and what an extension threw or how a child's process ended (`faults`, a pattern for each).
   */
  async stop({ keep = false, check = true } = {}) {
    if (check && !this.killed) await this.idle();
    this.child.stdin.end();
    const end = await Promise.race([this.exited, sleep(8000)]);
    if (!end) this.child.kill("SIGKILL");
    await this.exited;
    const [log, nested, kept] = [this.requests(), this.nested(), this.kept()];
    if (!keep) fs.rmSync(this.dir, { recursive: true, force: true });
    if (!check) return;
    assert.deepEqual(end, this.killed ? { code: null, signal: "SIGKILL" } : { code: 0, signal: null }, `the quit of pi within 8 seconds\n${this.stderr.slice(-1000)}`);
    assert.deepEqual(log.flatMap((r) => r.missing), [], "calls without a result");
    const ended = this.records.filter((r) => r.type === "tool_execution_end");
    const errors = new Map([...log.flatMap((r) => r.errors), ...nested, ...ended.filter((r) => r.isError).map((r) => [r.toolCallId, r.result.content[0]?.text])]);
    for (const id of this.before) errors.delete(id);
    // The provider puts the process id into the id of a call.
    for (const pid of this.ending) for (const [id, text] of errors) if (id.startsWith(`call_${pid}_`) && /^Command aborted|Command exited with code 143/m.test(text)) errors.delete(id);
    const texts = [...errors.values()];
    for (const [count, pattern] of this.expected) assert.equal(texts.filter((text) => pattern.test(text)).length, count, `calls that end in an error like ${pattern}: ${JSON.stringify(texts)}`);
    assert.deepEqual(texts.filter((text) => !this.expected.some(([, pattern]) => pattern.test(text))), [], "calls that end in an error");
    const children = [...ended.flatMap((r) => r.result.details?.children ?? []), ...this.records.flatMap((r) => (r.type === "message_end" ? r.message : r.type === "entry_appended" ? r.entry : undefined)?.details?.children ?? [])];
    // The last record of a pass says how it ended. Where pi was killed it can say that the child is at work.
    const passes = new Map(kept.map((c) => [`${c.name} ${c.passes}`, c.state]));
    for (const c of children) if (c.state === "failed" || c.state === "stopped") passes.set(`${c.name} ${c.pass}`, c.state);
    const lost = [...passes].filter(([, state]) => state !== "done").map(([pass]) => pass);
    assert.deepEqual(lost.sort(), [...this.lost].sort(), "children that failed or were stopped");
    const threw = this.records.filter((r) => r.type === "extension_error").map((r) => r.error);
    const told = [...ended.map((r) => r.result.content.map((p) => p.text).join("\n")), ...this.notices()].flatMap((text) => text.match(FAULT) ?? []);
    const faults = [...threw, ...told, ...log.flatMap((r) => r.faults)];
    assert.deepEqual(faults.filter((text) => !this.faults.some((pattern) => pattern.test(text))), [], "what an extension threw, and how a child's process ended");
    for (const pattern of this.faults) assert.ok(faults.some((text) => pattern.test(text)), `no fault fits ${pattern}`);
    const runs = [];
    let last = "no answer";
    for (const r of this.records) {
      if (r.type === "message_end" && r.message.role === "assistant") last = r.message.stopReason === "stop" && !r.message.content.some((p) => p.type === "text" && p.text.trim()) ? "empty" : r.message.stopReason;
      if (r.type !== "agent_settled") continue;
      runs.push(last);
      last = "no answer";
    }
    assert.deepEqual(runs.filter((reason) => reason !== "stop"), this.broken, `how the runs ended: ${runs}`);
    assert.deepEqual(this.odd, [], "lines of pi that are no record");
    if (this.killed) return;
    assert.equal(this.rest, "", "the end of what pi wrote");
    for (const [tool, count] of Object.entries(this.asked)) assert.equal(new Set(ended.filter((r) => r.toolName === tool).map((r) => r.toolCallId)).size, count, `results of ${tool}`);
    if (this.due) assert.ok(log.slice(this.earlier).some((r) => r.depth === Number(this.env.PI_SUBAGENTS_DEPTH ?? 0)), "the log of requests holds this run's");
  }
}

/** One test in a session of its own, which `stop` checks. */
export function run(name, options, body) {
  return test(name, { timeout: 90_000 }, async () => {
    const s = Session.start(options);
    try {
      await body(s);
      await s.idle();
    } catch (error) {
      const asked = s.requests().filter((r) => r.depth > 0).map(({ at, pid, model, last }) => `${at - s.from} ms: ${model}, process ${pid}${alive(pid) ? "" : " (ended)"}, ${last.slice(0, 80)}`);
      error.message += `\nafter ${Date.now() - s.from} ms, requests of children: ${JSON.stringify(asked)}\nresults: ${JSON.stringify(s.results("Agent")).slice(0, 2000)}\nnotices: ${JSON.stringify(s.notices()).slice(0, 2500)}\nstderr: ${s.stderr.slice(-1500)}\nlast: ${JSON.stringify(s.records.slice(-4)).slice(0, 2000)}`;
      await s.stop({ check: false });
      throw error;
    }
    await s.stop();
  });
}

/** Runs pi once with these steps, and gives how long it took beside how it ended. */
export async function once(s, args, ...steps) {
  const began = Date.now();
  const child = spawn(process.execPath, [pi, ...args, "-e", entry, "--model", "scripted/claude-one", script(...steps)], { cwd: s.cwd, env: s.env, stdio: ["ignore", "pipe", "pipe"] });
  const out = { text: "", said: "" };
  child.stdout.on("data", (chunk) => (out.text += chunk));
  child.stderr.on("data", (chunk) => (out.said += chunk));
  const status = await new Promise((resolve) => child.once("close", (code, signal) => resolve(signal ?? code)));
  return { status, ms: Date.now() - began, ...out };
}
