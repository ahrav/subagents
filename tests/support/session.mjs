import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const pi = path.join(root, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js");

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

export const alive = (pid) => {
  try {
    return !/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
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
    const base = { ...process.env, PI_CODING_AGENT_DIR: this.agentDir, SCRIPT_LOG: this.log, PI_OFFLINE: "1", ...env };
    for (const name of ["PI_SUBAGENTS_DEPTH", "PI_SUBAGENT_CHILD", "PI_CODING_AGENT_SESSION_DIR"]) delete base[name];
    // Tests run on the scripted provider alone: every credential is taken away, so a wrong model choice fails instead of spending money.
    for (const name of Object.keys(base)) if (/^AWS_|API_KEY$|_TOKEN$/.test(name)) delete base[name];
    Object.assign(base, { AWS_EC2_METADATA_DISABLED: "true", AWS_CONFIG_FILE: "/dev/null", AWS_SHARED_CREDENTIALS_FILE: "/dev/null" });
    this.child = spawn(process.execPath, [pi, "--mode", "rpc", "-e", path.join(root, "src/index.ts"), "--model", "scripted/claude-one", ...args], { cwd: this.cwd, env: base, stdio: ["pipe", "pipe", "pipe"] });
    let rest = "";
    this.child.stdout.on("data", (chunk) => {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop();
      for (const line of lines) if (line.startsWith("{")) this.records.push(JSON.parse(line));
    });
    this.child.stderr.on("data", (chunk) => (this.stderr += chunk));
    this.exited = new Promise((resolve) => this.child.once("exit", (code, signal) => resolve({ code, signal })));
  }

  send(command) {
    this.child.stdin.write(`${JSON.stringify(command)}\n`);
  }

  async rpc(command) {
    const id = `t${Math.random()}`;
    this.send({ ...command, id });
    return until(() => this.records.find((r) => r.type === "response" && r.id === id), `the answer to ${command.type}`);
  }

  prompt(...steps) {
    return this.rpc({ type: "prompt", message: script(...steps) });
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

  async stop({ keep = false } = {}) {
    this.child.stdin.end();
    await Promise.race([this.exited, sleep(8000).then(() => this.child.kill("SIGKILL"))]);
    if (!keep) fs.rmSync(this.dir, { recursive: true, force: true });
  }
}
