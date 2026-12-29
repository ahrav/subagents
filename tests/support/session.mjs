import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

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

  constructor({ config, settings, roles = {}, files = {}, extensions = {}, args = [], dir, env = {} } = {}) {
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
    // Tests run on the scripted provider alone. A session gets a home of its own and no login, so a wrong model choice fails instead of spending money.
    const { PATH, TMPDIR = os.tmpdir(), LANG = "C.UTF-8" } = process.env;
    this.env = { PATH, TMPDIR, LANG, HOME: this.dir, PI_CODING_AGENT_DIR: this.agentDir, SCRIPT_LOG: this.log, PI_OFFLINE: "1", AWS_EC2_METADATA_DISABLED: "true", ...env };
    this.child = spawn(process.execPath, [pi, "--mode", "rpc", "-e", entry, "--model", "scripted/claude-one", ...args], { cwd: this.cwd, env: this.env, stdio: ["pipe", "pipe", "pipe"] });
    let rest = "";
    this.child.stdout.on("data", (chunk) => {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop();
      for (const line of lines) if (line.startsWith("{")) this.records.push(JSON.parse(line));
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
    if (!fs.existsSync(this.log)) return [];
    const all = fs.readFileSync(this.log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    return depth === undefined ? all : all.filter((r) => r.depth === depth);
  }

  results(tool) {
    return this.records.filter((r) => r.type === "tool_execution_end" && r.toolName === tool).map((r) => ({ text: r.result.content.map((p) => p.text).join("\n"), isError: r.isError }));
  }

  notices() {
    const seen = this.records.filter((r) => r.type === "message_end" && r.message.role === "custom" && r.message.customType === "subagents-notice").map((r) => r.message.content);
    const entries = this.records.filter((r) => r.type === "entry_appended" && r.entry?.customType === "subagents-notice").map((r) => r.entry.content);
    return [...seen, ...entries];
  }

  /** Ends pi as a crash does. */
  async kill() {
    this.expected = { code: null, signal: "SIGKILL" };
    assert.ok(this.child.kill("SIGKILL"), "pi was there to be killed");
    await this.exited;
  }

  /** Quits pi. It throws where the quit hangs or ends with anything but 0, or the end that `kill` made, and where an extension threw in this session or a child. */
  async stop({ keep = false } = {}) {
    this.child.stdin.end();
    const end = await Promise.race([this.exited, sleep(8000)]);
    if (!end) this.child.kill("SIGKILL");
    await this.exited;
    if (!keep) fs.rmSync(this.dir, { recursive: true, force: true });
    assert.deepEqual(end, this.expected ?? { code: 0, signal: null }, `the quit of pi within 8 seconds\n${this.stderr.slice(-1000)}`);
    const threw = this.records.filter((r) => r.type === "extension_error").map((r) => r.error);
    if (!this.faulty) assert.deepEqual([...threw, ...this.notices(), ...this.results("Agent").map((r) => r.text)].filter((t) => threw.includes(t) || t.includes("An extension of its session failed")), [], "an extension threw");
  }
}

/** One test in a session of its own. It fails where a scripted call has no result, the last turn breaks off, an extension throws, or pi does not quit cleanly. */
export function run(name, options, body) {
  return test(name, { timeout: 90_000 }, async () => {
    const s = Session.start(options);
    try {
      await body(s);
      await s.idle();
      for (const [tool, count] of Object.entries(s.asked)) assert.equal(new Set(s.records.filter((r) => r.type === "tool_execution_end" && r.toolName === tool).map((r) => r.toolCallId)).size, count, `results of ${tool}`);
      assert.ok(s.requests(0).length, "the log of requests holds this session's");
      const last = s.records.findLast((r) => r.type === "message_end" && r.message.role === "assistant");
      if (s.due) assert.equal(last?.message.stopReason, "stop", "the end of the last turn");
    } catch (error) {
      error.message += `\nresults: ${JSON.stringify(s.results("Agent")).slice(0, 2000)}\nnotices: ${JSON.stringify(s.notices()).slice(0, 2500)}\nstderr: ${s.stderr.slice(-1500)}\nlast: ${JSON.stringify(s.records.slice(-4)).slice(0, 2000)}`;
      await s.stop().catch((quit) => (error.message += `\n${quit.message}`));
      throw error;
    }
    await s.stop();
  });
}
