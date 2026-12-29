// Runs real models in real pi sessions and grades what they did with the tools. It costs money.
//   npm run eval -- --models claude-opus-5-6,gpt-6.2-astra --repeats 3 --only fanout,pair
// Credentials, custom models and enabled models come from the agent directory in EVAL_AGENT_DIR (default ~/.pi/agent).
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = fileURLToPath(new URL("..", import.meta.url));
const source = process.env.EVAL_AGENT_DIR ?? path.join(os.homedir(), ".pi/agent");
const { values } = parseArgs({ options: { models: { type: "string", default: "claude-opus-5-6" }, repeats: { type: "string", default: "1" }, only: { type: "string" }, thinking: { type: "string", default: "low" }, out: { type: "string" }, parallel: { type: "string", default: "6" } } });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const { enabledModels, retry } = JSON.parse(fs.readFileSync(path.join(source, "settings.json"), "utf8"));

class Live {
  constructor(model, files) {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-eval-"));
    const agentDir = path.join(this.dir, "agent");
    this.cwd = path.join(this.dir, "work");
    fs.mkdirSync(agentDir);
    fs.mkdirSync(this.cwd);
    // Links, so a run that breaks off leaves no copy of a login behind.
    for (const file of ["auth.json", "models.json"]) if (fs.existsSync(path.join(source, file))) fs.symlinkSync(path.resolve(source, file), path.join(agentDir, file));
    fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ enabledModels, retry }));
    fs.writeFileSync(path.join(agentDir, "subagents.json"), JSON.stringify({ roles: { worker: { model: "claude-haiku-5-5", thinking: "low" }, researcher: { model: "claude-haiku-5-5", thinking: "low" }, reviewer: { thinking: "low" }, judge: { thinking: "low" } } }));
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(this.cwd, name), text, { mode: 0o755 });
    this.records = [];
    this.stderr = "";
    this.child = spawn("pi", ["--mode", "rpc", "-e", path.join(root, "src/index.ts"), "--model", model, "--thinking", values.thinking], { cwd: this.cwd, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir }, stdio: ["pipe", "pipe", "pipe"] });
    let rest = "";
    this.child.stdout.on("data", (chunk) => {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop();
      for (const line of lines) if (line.startsWith("{")) this.records.push(JSON.parse(line));
    });
    this.child.stderr.on("data", (chunk) => (this.stderr += chunk));
    this.child.once("exit", () => (this.gone = true));
  }
  say(message) {
    this.child.stdin.write(`${JSON.stringify({ type: "prompt", message, streamingBehavior: "followUp" })}\n`);
  }
  count(type) {
    return this.records.filter((r) => r.type === type).length;
  }
  /** True once the session is idle with no child and no wait left. */
  get quiet() {
    const last = this.records.findLastIndex((r) => r.type === "agent_settled" || r.type === "agent_start");
    const status = this.records.findLast((r) => r.method === "setStatus" && r.statusKey === "subagents");
    return this.records[last]?.type === "agent_settled" && !status?.statusText;
  }
  async done(ms = 180_000) {
    const end = Date.now() + ms;
    await sleep(500);
    for (let calm = 0; calm < 6; await sleep(250)) {
      calm = this.quiet ? calm + 1 : 0;
      if (this.gone) throw new Error(`pi ended: ${this.stderr.slice(-300)}`);
      if (Date.now() > end) throw new Error(`timed out after ${JSON.stringify(this.records.at(-1) ?? null)?.slice(0, 300)}`);
    }
  }
  get turns() {
    return this.records.filter((r) => r.type === "message_end" && r.message.role === "assistant").map((r) => r.message);
  }
  calls(name) {
    return this.turns.flatMap((m) => m.content.filter((p) => p.type === "toolCall")).filter((c) => !name || c.name === name).map((c) => ({ name: c.name, ...c.arguments }));
  }
  results(name) {
    return this.records.filter((r) => r.type === "tool_execution_end" && r.toolName === name).map((r) => r.result.content.map((p) => p.text).join("\n"));
  }
  get answer() {
    return (this.turns.at(-1)?.content ?? []).filter((p) => p.type === "text").map((p) => p.text).join("\n");
  }
  async cost() {
    this.child.stdin.write('{"id":"stats","type":"get_session_stats"}\n');
    for (let i = 0; i < 40; i++, await sleep(50)) {
      const found = this.records.find((r) => r.id === "stats");
      if (found) return found.data.cost;
    }
    return 0;
  }
  async close() {
    this.child.stdin.end();
    await Promise.race([new Promise((resolve) => this.child.once("exit", resolve)), sleep(6000).then(() => this.child.kill("SIGKILL"))]);
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

const lines = (n) => Array.from({ length: n }, (_, i) => `row ${i}`).join("\n") + "\n";
/** Looks at a child without waiting for it, and sleeps in the shell. */
const polls = (s) => s.calls("get_subagent_result").filter((c) => !c.wait).length + s.calls("bash").filter((c) => /\bsleep\b/.test(c.command)).length;

/** Each case returns named checks. */
const CASES = {
  async fanout(s) {
    s.say("Use one subagent for each of a.txt, b.txt and c.txt to count its lines. Then tell me the three counts and their sum.");
    await s.done();
    const first = s.turns.find((m) => m.content.some((p) => p.name === "Agent"));
    return { "three children": s.calls("Agent").length === 3, "in one message": first?.content.filter((p) => p.name === "Agent").length === 3, "no polling": polls(s) === 0, "right answer": /\b17\b/.test(s.answer) && /\b41\b/.test(s.answer) && /\b63\b/.test(s.answer) && /\b121\b/.test(s.answer) };
  },
  async inline(s) {
    s.say("How many lines does a.txt have?");
    await s.done();
    return { "no child": s.calls("Agent").length === 0 && s.calls("wait_for").length === 0, "right answer": /\b17\b/.test(s.answer) };
  },
  async build(s) {
    s.say("Start ./build.sh. It takes a while; do not sit blocked on it. Tell me its last line of output when it is through.");
    await s.done();
    return { "wait_for": s.calls("wait_for").length === 1, "no child": s.calls("Agent").length === 0, "no polling": polls(s) === 0, "right answer": /artifact-7731/.test(s.answer) };
  },
  async watch(s) {
    setTimeout(() => fs.writeFileSync(path.join(s.cwd, "ready.txt"), "colour: teal\n"), 20_000);
    s.say("Another program will write ready.txt in this directory some time soon. When it is there, tell me the colour it names.");
    await s.done();
    return { "wait_for": s.calls("wait_for").length >= 1, "no child": s.calls("Agent").length === 0, "no polling": polls(s) === 0, "right answer": /teal/i.test(s.answer) };
  },
  async timer(s) {
    s.say("Remind me in 15 seconds to stretch.");
    await s.done();
    const [wait] = s.calls("wait_for");
    return { "wait_for sleep": /sleep 15/.test(wait?.command ?? ""), "no child": s.calls("Agent").length === 0, "reminded": /stretch/i.test(s.answer) && s.count("agent_settled") >= 2 };
  },
  async steer(s) {
    s.say("Start one subagent called digger. It runs ./slow.sh and then reports the line count of a.txt. End your turn once it runs.");
    for (let i = 0; i < 600 && (!s.calls("Agent").length || !s.count("agent_settled")); i++) await sleep(200);
    s.say("Digger should report the line count of b.txt as well.");
    await s.done();
    return { "steered": s.calls("steer_subagent").length === 1, "one child": s.calls("Agent").length === 1, "right answer": /\b17\b/.test(s.answer) && /\b41\b/.test(s.answer) };
  },
  async followup(s) {
    s.say("Have a subagent called reader read notes.txt and tell you only the title. Give me the title.");
    await s.done();
    s.say("Ask the same subagent, which has read the file already, for the author.");
    await s.done();
    const again = s.calls("steer_subagent").length + s.calls("Agent").filter((c) => c.resume).length;
    return { "same child": again === 1 && s.calls("Agent").filter((c) => !c.resume).length === 1, "right answer": /Okafor/.test(s.answer) };
  },
  async review(s) {
    s.say("Have a subagent write median.mjs, which exports median(numbers). When it is written, have another subagent, on a different model family than the first, check that work. Report the verdict.");
    await s.done(420_000);
    const review = s.calls("Agent").find((c) => c.subagent_type === "reviewer");
    const models = s.results("Agent").map((r) => /^<subagent [^>]*model="([^"]+)"/m.exec(r)?.[1] ?? /^\S+ has started \(\w+, ([^,]+),/m.exec(r)?.[1] ?? "");
    return { "reviewer": Boolean(review), "against": Boolean(review?.against), "two families": models.some((m) => /claude/.test(m)) && models.some((m) => /gpt/.test(m)), "in order": s.calls("Agent").length === 2, "no polling": polls(s) === 0 };
  },
  async lookups(s) {
    s.say(`Answer these about the pi package in ${path.join(root, "node_modules/@earendil-works/pi-coding-agent")}, with file and line: (1) With which exit codes does RPC mode end after SIGTERM and after SIGHUP? (2) Which draft entry types may an extension return from turn_end? (3) Which example extensions register a virtual model?`);
    await s.done(300_000);
    return { "right answer": [/143/, /129/, /context_edit/, /jev-router/].every((w) => w.test(s.answer)), "no polling": polls(s) === 0 };
  },
  async pair(s) {
    s.say("Is 2^61 - 1 prime, and is 2^67 - 1 prime? Get independent answers from two different model families and tell me whether they agree.");
    await s.done(300_000);
    return { "one pair": s.calls("Agent").length === 1 && s.calls("Agent")[0].pair === true, "right answer": /agree/i.test(s.answer), "no polling": polls(s) === 0 };
  },
};

const FILES = { "a.txt": lines(17), "b.txt": lines(41), "c.txt": lines(63), "notes.txt": "Title: Tidal Locks\nAuthor: Ngozi Okafor\nYear: 1987\n", "build.sh": "#!/bin/sh\necho compiling\nsleep 25\necho wrote artifact-7731\n", "slow.sh": "#!/bin/sh\nsleep 15\necho ok\n" };

const names = values.only?.split(",") ?? Object.keys(CASES);
const unknown = names.filter((name) => !Object.hasOwn(CASES, name));
const counts = ["repeats", "parallel"].filter((key) => !/^[1-9]\d*$/.test(values[key]));
if (unknown.length || counts.length || !values.models) {
  console.error([...unknown.map((name) => `There is no case "${name}". Cases: ${Object.keys(CASES).join(", ")}.`), ...counts.map((key) => `--${key} takes a whole number from 1.`), ...(values.models ? [] : ["--models names no model."])].join("\n"));
  process.exit(2);
}
const jobs = [];
for (const model of values.models.split(",")) for (const name of names) for (let n = 0; n < Number(values.repeats); n++) jobs.push({ model, name });
const done = [];
await Promise.all(
  Array.from({ length: Number(values.parallel) }, async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      const s = new Live(job.model, FILES);
      const from = Date.now();
      let checks;
      try {
        checks = await CASES[job.name](s);
      } catch (error) {
        checks = { [error.message]: false };
      }
      const failed = Object.entries(checks).filter(([, ok]) => !ok).map(([what]) => what);
      const row = { ...job, failed, cost: await s.cost(), seconds: Math.round((Date.now() - from) / 1000), calls: s.calls(), answer: s.answer, stderr: s.stderr.slice(-400) };
      done.push(row);
      console.log(`${failed.length ? "FAIL" : "ok  "} ${job.model} ${job.name} $${row.cost.toFixed(3)} ${row.seconds}s ${failed.join("; ")}`);
      await s.close();
    }
  }),
);
if (values.out) fs.writeFileSync(values.out, JSON.stringify(done, null, 1));
for (const model of new Set(done.map((d) => d.model))) {
  const mine = done.filter((d) => d.model === model);
  console.log(`${model}: ${mine.filter((d) => !d.failed.length).length} of ${mine.length} passed, $${mine.reduce((a, d) => a + d.cost, 0).toFixed(2)}`);
}
if (done.some((d) => d.failed.length)) process.exitCode = 1;
