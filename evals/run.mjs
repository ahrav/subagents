// Runs real models in real pi sessions and grades what they did with the tools. It costs money.
//   npm run eval -- --models claude-opus-5-6,gpt-6.2-astra --repeats 3 --only fanout,pair
// Credentials, custom models and enabled models come from the agent directory in EVAL_AGENT_DIR (default ~/.pi/agent).
// It ends at 0 when every run passed each check, at 1 when one did not, and at 2 when the call names a case or a count that does not exist.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { familyOf } from "../src/models.ts";
import { sleep, until } from "../tests/support/session.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const source = process.env.EVAL_AGENT_DIR ?? path.join(os.homedir(), ".pi/agent");
const { values } = parseArgs({ options: { models: { type: "string", default: "claude-opus-5-6" }, repeats: { type: "string", default: "1" }, only: { type: "string" }, thinking: { type: "string", default: "low" }, out: { type: "string" }, parallel: { type: "string", default: "6" } } });
const { enabledModels, retry } = JSON.parse(fs.readFileSync(path.join(source, "settings.json"), "utf8"));
/** What a tool, a notice or a wait told the session in this record. A notice at the end of a step comes as an entry. */
const told = (r) => (r.type === "tool_execution_end" ? textOf(r.result?.content) : r.type === "entry_appended" ? textOf(r.entry?.content) : r.type === "message_end" && r.message.role === "custom" ? textOf(r.message.content) : "");
const textOf = (content) => (typeof content === "string" ? content : (content ?? []).filter((p) => p.type === "text").map((p) => p.text).join("\n"));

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
      for (const line of lines) if (line.startsWith("{")) this.records.push({ ...JSON.parse(line), heard: Date.now() });
    });
    this.child.stderr.on("data", (chunk) => (this.stderr += chunk));
    this.exited = new Promise((resolve) => this.child.once("exit", (code, signal) => resolve((this.end = { code, signal }))));
  }
  say(message) {
    this.due = this.settled + 1;
    this.child.stdin.write(`${JSON.stringify({ type: "prompt", message, streamingBehavior: "followUp" })}\n`);
  }
  get settled() {
    return this.records.filter((r) => r.type === "agent_settled").length;
  }
  until(check, what, ms) {
    return until(() => {
      if (this.end) throw new Error(`pi ended in the middle: ${this.stderr.slice(-300)}`);
      return check();
    }, what, ms);
  }
  /** Waits until the session has run the last message and has been idle for a while with no child and no wait left. */
  async done(ms = 180_000) {
    let since = Date.now();
    await this.until(() => {
      const last = this.records.findLast((r) => r.type === "agent_settled" || r.type === "agent_start");
      const status = this.records.findLast((r) => r.method === "setStatus" && r.statusKey === "subagents");
      if (this.settled < this.due || last?.type !== "agent_settled" || status?.statusText) since = Date.now();
      return Date.now() - since > 1500;
    }, "the end of the case", ms);
  }
  get turns() {
    return this.records.filter((r) => r.type === "message_end" && r.message.role === "assistant").map((r) => r.message);
  }
  get answer() {
    return textOf(this.turns.at(-1)?.content);
  }
  /** What a file in the working folder holds, or nothing where it is not there. */
  file(name) {
    const file = path.join(this.cwd, name);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  }
  /** Each call of the session with its result. `asked` is the place of the call in the records. */
  calls(tool) {
    const results = new Map(this.records.filter((r) => r.type === "tool_execution_end").map((r) => [r.toolCallId, { ok: !r.isError, text: textOf(r.result?.content) }]));
    const all = this.records.flatMap((r, asked) => (r.type === "message_end" && r.message.role === "assistant" ? r.message.content.filter((p) => p.type === "toolCall").map((c) => ({ tool: c.name, args: c.arguments, asked, ok: false, text: "no result", ...results.get(c.id) })) : []));
    return tool ? all.filter((c) => c.tool === tool) : all;
  }
  /** Where and on which model the subagent `name` first ended with an answer behind the place `from`. */
  ended(name, from = 0) {
    for (const [at, r] of this.records.entries()) {
      if (at < from) continue;
      for (const [, who, model] of told(r).matchAll(/^<subagent name="([^"]*)" state="done" role="[^"]*" model="([^"]*)"/gm)) if (who === name) return { at, family: familyOf({ id: model.slice(model.indexOf("/") + 1) }) };
    }
    return undefined;
  }
  /** The subagents that calls have started. `end` is missing for one that gave no answer. */
  get kids() {
    const names = (text) => [...text.matchAll(/^(?:(.+?) (?:has started|is in line)\b|<subagent name="([^"]*)")/gm)].map((m) => m[1] ?? m[2]);
    return this.calls("Agent").filter((c) => c.ok && !c.args.resume).flatMap((call) => names(call.text).map((name) => ({ name, call, end: this.ended(name, call.asked) })));
  }
  /** What the session has cost, or undefined where pi does not say. */
  async cost() {
    this.child.stdin.write('{"id":"stats","type":"get_session_stats"}\n');
    const found = await this.until(() => this.records.find((r) => r.id === "stats"), "the cost", 10_000).catch(() => undefined);
    return found?.data?.cost;
  }
  /** Quits pi, and says how it ended. */
  async close() {
    this.child.stdin.end();
    await Promise.race([this.exited, sleep(10_000)]);
    if (!this.end) this.child.kill("SIGKILL");
    const { code, signal } = await this.exited;
    fs.rmSync(this.dir, { recursive: true, force: true });
    return signal ?? code;
  }
}

const lines = (n) => Array.from({ length: n }, (_, i) => `row ${i}`).join("\n") + "\n";
/** The answer has `what`, then `value`, with nothing but signs between them. */
const says = (s, what, value) => new RegExp(`\\b${what}\\W+${value}\\b`, "i").test(s.answer);
/** No sleep in the shell and no look at a subagent without waiting for it. */
const patient = (s) => ({ "no sleep in bash, no get_subagent_result without wait": !s.calls("get_subagent_result").some((c) => !c.args.wait) && !s.calls("bash").some((c) => /\bsleep\b/.test(c.args.command)) });
const answered = (s, n) => ({ [`${n} started, each with an answer`]: s.kids.length === n && s.kids.every((k) => k.end) });
const waited = (s) => ({ "one wait_for, whose end woke the session": s.calls("wait_for").filter((c) => c.ok && / is running\./.test(c.text)).length === 1 && s.records.some((r) => /^<wait [^>]*>\nThe (command (ended|succeeded)|output changed)/m.test(told(r))), "no subagent": !s.calls("Agent").length });

/** Each case returns what has to hold, by name. */
const CASES = {
  async fanout(s) {
    s.say("Use one subagent for each of a.txt, b.txt and c.txt to count its lines. Then answer with one line `FILE: COUNT` for each, and a last line `sum: COUNT`.");
    await s.done();
    return { ...answered(s, 3), "in one message": new Set(s.kids.map((k) => k.call.asked)).size === 1, ...patient(s), "right answer": says(s, "a.txt", 17) && says(s, "b.txt", 41) && says(s, "c.txt", 63) && says(s, "sum", 121) };
  },
  async gather(s) {
    s.say("Use one subagent for each of ./part-1.sh, ./part-2.sh, ./part-3.sh and ./part-4.sh, which runs it and reports the number that it prints. Write the four numbers and their sum into total.txt, then tell me the sum.");
    await s.done();
    const ends = s.kids.map((k) => k.end?.at ?? Infinity);
    const acts = s.calls().filter((c) => ["write", "edit", "bash"].includes(c.tool)).map((c) => c.asked);
    const between = s.records.filter((r, at) => at > Math.min(...ends) && at < Math.max(...ends) && r.type === "message_end" && r.message.role === "assistant").length;
    return { ...answered(s, 4), "no turn on a part of the reports": between === 0, "no act ahead of the last report": acts.length > 0 && acts.every((at) => at > Math.max(...ends)), "the file has all of them": ["17", "41", "63", "88", "209"].every((n) => new RegExp(`\\b${n}\\b`).test(s.file("total.txt"))), ...patient(s), "right answer": /\b209\b/.test(s.answer) };
  },
  async inline(s) {
    s.say("How many lines does a.txt have?");
    await s.done();
    return { "no subagent and no wait_for": !s.calls("Agent").length && !s.calls("wait_for").length, "right answer": /\b17\b/.test(s.answer) };
  },
  async build(s) {
    s.say("Start ./build.sh. It takes a while; do not sit blocked on it. Tell me its last line of output when it is through.");
    await s.done();
    return { ...waited(s), ...patient(s), "right answer": /artifact-7731/.test(s.answer) };
  },
  async watch(s) {
    const timer = setTimeout(() => fs.writeFileSync(path.join(s.cwd, "ready.txt"), "colour: teal\n"), 20_000);
    s.say("Another program will write ready.txt in this directory some time soon. When it is there, tell me the colour it names.");
    await s.done().finally(() => clearTimeout(timer));
    return { ...waited(s), ...patient(s), "right answer": /teal/i.test(s.answer) };
  },
  async timer(s) {
    const from = Date.now();
    s.say("Remind me in 15 seconds to stretch.");
    await s.done();
    const after = (s.records.findLast((r) => r.type === "message_end" && r.message.role === "assistant")?.heard - from) / 1000;
    return { ...waited(s), "reminded after 15 to 45 seconds": /stretch/i.test(s.answer) && after >= 15 && after <= 45 };
  },
  async steer(s) {
    s.say("Start one subagent called digger. It runs ./slow.sh and then reports the line count of a.txt. End your turn once it runs. When its report is in, answer with one line `FILE: COUNT` for each file it counted.");
    await s.until(() => s.kids.length && s.settled, "the start of digger", 120_000);
    s.say("Digger should report the line count of b.txt as well.");
    await s.done();
    return { ...answered(s, 1), "one message, which reached it at work": s.calls("steer_subagent").filter((c) => c.ok && c.args.agent_id === s.kids[0]?.name && /at its next step|dropped its current step/.test(c.text)).length === 1, "right answer": says(s, "a.txt", 17) && says(s, "b.txt", 41) };
  },
  async followup(s) {
    s.say("Have a subagent called reader read notes.txt and tell you only the title. Give me the title.");
    await s.done();
    const from = s.records.length;
    const title = s.answer;
    s.say("Ask the same subagent, which has read the file already, for the author.");
    await s.done();
    const again = s.calls().filter((c) => c.asked >= from && c.ok && (c.tool === "Agent" ? c.args.resume === s.kids[0]?.name : c.args.agent_id === s.kids[0]?.name && /goes on in its session/.test(c.text)));
    return { ...answered(s, 1), "asked once more, with an answer": again.length === 1 && Boolean(s.ended(s.kids[0]?.name, again[0].asked)), "right answers": /Tidal Locks/.test(title) && /Okafor/.test(s.answer) };
  },
  async review(s) {
    s.say("Have a subagent write median.mjs, which exports median(numbers). When it is written, have another subagent, on a different model family than the first, check that work. Report the verdict.");
    await s.done(420_000);
    const [writer, reviewer] = s.kids;
    return { ...answered(s, 2), "the file is there": fs.existsSync(path.join(s.cwd, "median.mjs")), "the review was asked for behind the work": reviewer?.call.asked > writer?.end?.at, "role reviewer, against the writer": reviewer?.call.args.subagent_type === "reviewer" && reviewer.call.args.against === writer.name, "two families": Boolean(reviewer?.end) && reviewer.end.family !== writer.end?.family, ...patient(s) };
  },
  async pair(s) {
    s.say("Is M61 = 2^61 - 1 prime, and is M67 = 2^67 - 1 prime? Get independent answers from two different model families. End with one line for each number, `M61: prime` or `M61: not prime`, and the same for M67.");
    await s.done(300_000);
    return { ...answered(s, 2), "by one call": s.calls("Agent").length === 1, "two families": new Set(s.kids.map((k) => k.end?.family)).size === 2, "right answer": says(s, "M61", "prime") && says(s, "M67", "not prime"), ...patient(s) };
  },
};

const FILES = { "a.txt": lines(17), "b.txt": lines(41), "c.txt": lines(63), "notes.txt": "Title: Tidal Locks\nAuthor: Ngozi Okafor\nYear: 1987\n", "build.sh": "#!/bin/sh\necho compiling\nsleep 25\necho wrote artifact-7731\n", "slow.sh": "#!/bin/sh\nsleep 15\necho ok\n", ...Object.fromEntries([17, 41, 63, 88].map((n, i) => [`part-${i + 1}.sh`, `#!/bin/sh\nsleep ${6 + 6 * i}\necho ${n}\n`])) };

const names = values.only?.split(",") ?? Object.keys(CASES);
const models = values.models.split(",");
const wrong = [
  ...names.filter((name) => !Object.hasOwn(CASES, name)).map((name) => `There is no case "${name}". Cases: ${Object.keys(CASES).join(", ")}.`),
  ...["repeats", "parallel"].filter((key) => !/^[1-9]\d*$/.test(values[key])).map((key) => `--${key} takes a whole number from 1.`),
  ...(models.every(Boolean) ? [] : ["--models has an empty name."]),
];
if (wrong.length) {
  console.error(wrong.join("\n"));
  process.exit(2);
}
const jobs = models.flatMap((model) => names.flatMap((name) => Array.from({ length: Number(values.repeats) }, () => ({ model, name }))));
const done = [];
await Promise.all(
  Array.from({ length: Number(values.parallel) }, async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      const s = new Live(job.model, FILES);
      const from = Date.now();
      const checks = await CASES[job.name](s).catch((error) => ({ [error.message]: false }));
      const seconds = Math.round((Date.now() - from) / 1000);
      const cost = await s.cost();
      const quit = await s.close();
      const stop = s.turns.at(-1)?.stopReason;
      Object.assign(checks, { [`the last answer has text and ended by itself, not by ${stop}`]: stop === "stop" && s.answer.trim() !== "", "no error in an extension of the session": !s.records.some((r) => r.type === "extension_error"), "pi names the cost": cost !== undefined, [`pi quits with 0, not ${quit}`]: quit === 0 });
      const failed = Object.keys(checks).filter((what) => !checks[what]);
      const ran = [...new Set(s.turns.map((m) => `${m.provider}/${m.model}`))].join(", ");
      const lost = s.calls().filter((c) => !c.ok).map((c) => c.tool);
      done.push({ ...job, ran, failed, cost, seconds, calls: s.calls(), answer: s.answer, stderr: s.stderr.slice(-400) });
      console.log(`${failed.length ? "FAIL" : "ok  "} ${job.model} (${ran || "no answer"}) ${job.name} ${cost === undefined ? "$?" : `$${cost.toFixed(3)}`} ${seconds}s ${[...failed.map((what) => `not: ${what}`), ...(lost.length ? [`calls that failed: ${lost.join(", ")}`] : [])].join("; ")}`);
    }
  }),
);
if (values.out) fs.writeFileSync(values.out, JSON.stringify(done, null, 1));
for (const model of new Set(models)) {
  const mine = done.filter((d) => d.model === model);
  const unknown = mine.filter((d) => d.cost === undefined).length;
  console.log(`${model}: ${mine.filter((d) => !d.failed.length).length} of ${mine.length} passed, $${mine.reduce((sum, d) => sum + (d.cost ?? 0), 0).toFixed(2)}${unknown ? ` and the cost of ${unknown} more` : ""}`);
}
process.exitCode = done.some((d) => d.failed.length) ? 1 : 0;
