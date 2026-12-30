import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { Inbox } from "../src/inbox.ts";
import { agent, alive, call, entry, pi, run, script, sleep, until } from "./support/session.mjs";

/** Three seconds for one command. */
const SHORT = { config: { commandMinutes: 0.05 } };
const bash = (command) => call("bash", { command });
const HANGS = "until [ -e go ]; do sleep 0.1; done";
const WORD = /state="running"[^]*It has been in one command for \d+\.\d minutes: bash /;
const go = (s) => fs.writeFileSync(path.join(s.cwd, "go"), "");

await run("the session hears once of a command that takes long, and the command goes on", SHORT, async (s) => {
  await s.prompt(agent(script(bash(HANGS), bash("sleep 1"), { text: "through" }), { name: "kid" }), { text: "ok" });
  await until(() => s.requests(1).length === 1, "the child's command");
  await until(() => s.notices().length === 1, "the word", 9000);
  assert.match(s.notices()[0], WORD);
  assert.match(s.notices()[0], /: bash until \[ -e go \]; do sleep 0\.1; done\. The command goes on\./);
  await sleep(4500);
  assert.equal(s.notices().length, 1, "it is said once");
  assert.equal(s.requests(1).length, 1);
  go(s);
  await until(() => s.notices().length === 2, "the result");
  assert.match(s.notices()[1], /state="done"[^]*through/);
});

await run("a foreground call gives way to that word, and a wait behind it goes on to the result", SHORT, async (s) => {
  await s.prompt(agent(script(bash(HANGS), { text: "through" }), { name: "kid", run_in_background: false }), call("get_subagent_result", { agent_id: "kid", wait: true }), { text: "ok" });
  await until(() => s.results("Agent").length === 1, "the end of the foreground call", 10_000);
  const [first] = s.results("Agent").map((r) => r.text);
  assert.match(first, WORD);
  assert.match(first, /kid is still at work\. The result will arrive as a message\./);
  await sleep(4500);
  assert.equal(s.results("get_subagent_result").length, 0, "a wait on a command that the session knows of goes on");
  go(s);
  await s.settled(1);
  assert.match(s.results("get_subagent_result")[0].text, /state="done"[^]*through/);
  assert.equal(s.notices().length, 0);
});

await run("every call of the session that waits gives way, also one that waits for another child or for a pair", SHORT, async (s) => {
  const child = (name, steps, more) => ({ name: "Agent", arguments: { description: "x", name, prompt: script(...steps), ...more } });
  const busy = Array.from({ length: 12 }, () => bash("sleep 1"));
  await s.prompt({ tools: [child("stuck", [bash(HANGS), { text: "free" }]), child("busy", [...busy, { text: "busy is through" }], { run_in_background: false }), child("two", [...busy, { text: "a twin is through" }], { pair: true, run_in_background: false })] }, { text: "ok" });
  await until(() => s.results("Agent").length === 3, "the end of each call", 10_000);
  const late = s.results("Agent").map((r) => r.text).filter((text) => /still at work/.test(text));
  assert.equal(late.length, 2);
  assert.match(late.join("\n"), /busy is still at work\. The result will arrive as a message\./);
  assert.match(late.join("\n"), /two-anthropic and two-openai are still at work\. The results of both will arrive as a message\./);
  await until(() => s.notices().length === 1, "the word, at the end of the same step");
  assert.match(s.notices()[0], /name="stuck" state="running"[^]*in one command/);
  go(s);
  await until(() => ["free", "busy is through"].every((text) => s.notices().join("").includes(text)) && s.notices().join("").match(/a twin is through/g)?.length === 2, "every result");
  assert.equal(s.notices().join("").match(/in one command/g).length, 1);
});

await run("the word is withdrawn when the command ends ahead of it, and each long command has one of its own", { config: { commandMinutes: 0.02 } }, async (s) => {
  await s.prompt(agent(script(bash("sleep 4.5"), bash(HANGS), { text: "through" }), { name: "kid" }), bash("until [ $(grep -c '\"depth\":1' \"$SCRIPT_LOG\") = 2 ]; do sleep 0.05; done"), { text: "ok" });
  await until(() => s.requests(1).length === 2, "the child's second command");
  await s.settled(1);
  assert.equal(s.notices().length, 0, "the first command was over as the session's step ended");
  await until(() => s.notices().length === 1, "the word on the second command");
  assert.match(s.notices()[0], /bash until/);
  assert.doesNotMatch(s.notices()[0], /sleep 4\.5/);
  go(s);
  await until(() => s.notices().length === 2, "the result");
});

await run("a child hears of its own child, a child's wait counts as a command, and a call that waits for a child does not", { ...SHORT, roles: { boss: "---\ndescription: delegates\ntools: bash, Agent, wait_for\n---\nDelegate." } }, async (s) => {
  const inner = agent(script(...Array.from({ length: 6 }, () => bash("sleep 1")), bash(HANGS), { text: "from below" }), { name: "below", run_in_background: false });
  await s.prompt(agent(script(inner, call("wait_for", { command: "until [ -e further ]; do sleep 0.1; done; echo ripe" }), { text: "I wait" }, { text: "all in" }, { text: "all in" }), { subagent_type: "boss", name: "boss" }), { text: "ok" });
  await until(() => s.requests(1).length >= 2, "the word to the child", 20_000);
  assert.match(s.requests(1)[1].last, /name="below" state="running"[^]*in one command[^]*below is still at work/);
  assert.equal(s.notices().length, 0, "the child waited for its own child the whole time, and that is no command");
  await until(() => s.notices().length === 1, "the word on the wait");
  assert.match(s.notices()[0], /name="boss" state="running"[^]*in one command for \d\.\d minutes: bash until \[ -e further \]/);
  go(s);
  fs.writeFileSync(path.join(s.cwd, "further"), "");
  await until(() => s.notices().length === 2, "the result");
  assert.match(s.notices()[1], /name="boss" state="done"[^]*all in/);
});

const RELOAD = `import * as fs from "node:fs"; export default (pi) => {
  pi.registerCommand("again", { description: "reload", handler: async (_a, ctx) => { await ctx.reload(); } });
  pi.on("session_start", (e) => { if (e.reason === "reload") fs.writeFileSync(process.env.SCRIPT_LOG + ".reloaded", ""); });
};`;

await run("the word waits behind an abort, is not said again behind a reload, and comes in a later pass too", { ...SHORT, extensions: { "again.ts": RELOAD } }, async (s) => {
  await s.prompt(agent(script(bash(HANGS), { text: "one" }), { name: "kid" }), { hang: true });
  await until(() => s.requests(0).length === 2 && s.requests(1).length === 1, "the hanging request and the child's");
  await s.rpc({ type: "abort" });
  s.broken = ["aborted"];
  await s.settled(1);
  await sleep(7000);
  assert.deepEqual([s.requests(0).length, s.notices().length], [2, 0], "nothing woke the session");
  await s.prompt({ text: "back" });
  await s.settled(2);
  assert.equal(s.notices().length, 1);
  assert.match(s.notices()[0], WORD);
  await s.rpc({ type: "prompt", message: "/again" });
  await until(() => fs.existsSync(`${s.log}.reloaded`), "the reload");
  await sleep(4000);
  assert.equal(s.notices().length, 1);
  go(s);
  await until(() => s.notices().length === 2, "the result");
  assert.match(s.notices()[1], /state="done"[^]*one/);
  fs.rmSync(path.join(s.cwd, "go"));
  await s.idle();
  await s.prompt(call("steer_subagent", { agent_id: "kid", message: script(bash(HANGS), { text: "two" }) }), { text: "ok" });
  await until(() => s.notices().length === 3, "the word in the second pass");
  assert.match(s.notices()[2], WORD);
  go(s);
  await until(() => s.notices().length === 4, "the second result");
});

await run("a print run ends once the session has stopped a child whose command does not end", SHORT, async (s) => {
  const from = Date.now();
  const steps = script(agent(script(bash("echo $$ > pid; exec sleep 300")), { name: "kid" }), { text: "launched" }, call("steer_subagent", { agent_id: "kid", message: "it hangs", mode: "stop" }), { text: "final words" });
  const child = spawn(process.execPath, [pi, "-p", "-e", entry, "--model", "scripted/claude-one", steps], { cwd: s.cwd, env: s.env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  const code = await Promise.race([new Promise((resolve) => child.once("close", resolve)), sleep(30_000).then(() => (child.kill("SIGKILL"), "no end within 30 seconds"))]);
  assert.equal(code, 0);
  assert.match(out, /final words/);
  assert.ok(Date.now() - from < 20_000);
  assert.match(s.requests(0)[2].last, WORD);
  await until(() => !alive(Number(fs.readFileSync(path.join(s.cwd, "pid"), "utf8"))), "the end of the command", 7000);
  s.ends(s.requests(1)[0].pid);
  s.lost = ["kid 1"];
});

/** Tools for a child: one that makes other calls, and one that nothing else runs beside. */
const TOOLS = `const any = { type: "object", properties: {}, additionalProperties: true };
export default (pi) => {
  const tool = (name, more, execute) => pi.registerTool({ name, label: name, description: name, parameters: any, ...more, execute: async (_id, args, signal, _u, ctx) => { await execute(args, ctx, signal); return { content: [{ type: "text", text: "ok" }], details: {} }; } });
  tool("alone", { executionMode: "sequential" }, async () => {});
  tool("script", {}, async ({ loop, calls }, ctx) => {
    for (let i = 0; i < (loop ?? 0); i += 1) await ctx.executeTool("bash", { command: "sleep 0.2" });
    await Promise.all((calls ?? []).map(async ([after, name, args]) => { await new Promise((r) => setTimeout(r, after)); await ctx.executeTool(name, args); }));
  });
};`;
const SCRIPTED = { ...SHORT, extensions: { "tools.ts": TOOLS }, roles: { hand: "---\ndescription: d\ntools: bash, write, script, Agent\n---\nGo." } };
const words = (s) => s.notices().join("\n").match(/It has been in one command for [^\n]*/g) ?? [];

await run("a script counts from its start, but not while it waits for children, and each command in it has one word", SCRIPTED, async (s) => {
  const child = (name, args) => agent(script(call("script", args), { text: "through" }), { name, subagent_type: "hand" }).tools[0];
  const slow = { description: "x", prompt: script(...Array.from({ length: 6 }, () => bash("sleep 1")), { text: "k" }), run_in_background: false };
  // A look at the commands comes every three seconds, so each script lasts long enough for one that finds it late.
  const overlap = Array.from({ length: 18 }, (_, i) => [i * 500, "bash", { command: `: laps; sleep 2` }]);
  await s.prompt({ tools: [child("many", { loop: 45 }), child("laps", { calls: overlap }), child("waits", { calls: [[0, "Agent", slow]] }), child("two", { calls: [[0, "bash", { command: `: first; ${HANGS}` }], [5000, "bash", { command: `: second; ${HANGS}` }]] })] }, { text: "ok" });
  await until(() => s.notices().join("").match(/through/g)?.length === 3, "the first three", 60_000);
  await until(() => /second/.test(words(s).join("")), "the word on the second command");
  assert.deepEqual(words(s).map((w) => w.match(/minutes: (script|bash : \w+)/)[1]).sort(), ["bash : first", "bash : second", "script", "script"], "none of the one that waited for a child");
  assert.match(s.notices().join("\n"), /name="many" state="running"/);
  go(s);
  await until(() => s.notices().join("").match(/through/g)?.length === 4, "the last");
});

await run("a write that does not end counts too", SCRIPTED, async (s) => {
  await s.prompt(agent(script(bash("mkfifo pipe"), call("write", { path: "pipe", content: 'a "b"\\ '.repeat(100_000) }), { text: "through" }), { name: "kid" }), { text: "ok" });
  await until(() => s.notices().length === 1, "the word");
  assert.match(words(s)[0], /minutes: write pipe\. The command goes on\.$/);
  fs.readFileSync(path.join(s.cwd, "pipe"));
  await until(() => s.notices().length === 2, "the result");
});

await run("a word that a script of the session has read still comes, a word stands while its command runs, and an odd call harms nothing", { ...SCRIPTED, files: { a: "a" } }, async (s) => {
  const [first, second] = ["one", "two"].map((name) => `until [ -e ${name} ]; do sleep 0.1; done`);
  await s.prompt(call("script", { calls: [[0, "Agent", { description: "x", name: "kid", run_in_background: false, prompt: script({ tools: [first, second, "true"].map((command) => ({ name: "bash", arguments: { command } })) }, call("read", { path: "C:\\u" }), call("read", { path: `${"é".repeat(150)}${"\\u".repeat(120)}` }), { text: "through" }) }]] }), call("get_subagent_result", { agent_id: "kid" }), { text: "ok" });
  await s.settled(1);
  assert.equal(words(s).length, 2, "both commands");
  const told = s.results("get_subagent_result")[0].text;
  assert.equal(told.match(/in one command/g).length, 2, "a look tells it again");
  await s.prompt({ tools: [{ name: "bash", arguments: { command: "touch one; sleep 1" } }] }, call("get_subagent_result", { agent_id: "kid", wait: true }), { text: "ok" });
  await until(() => s.count("tool_execution_start") >= 4, "the wait");
  await sleep(1500);
  assert.equal(s.results("get_subagent_result").length, 1, "in a later step it goes on");
  fs.writeFileSync(path.join(s.cwd, "two"), "");
  await s.settled(2);
  assert.match(s.results("get_subagent_result")[1].text, /state="done"[^]*through/);
  s.fails(2, /ENOENT|ENAMETOOLONG/);
});

await run("calls that run one behind the other all give way, and the answers of a pair stay together", { config: { ...SHORT.config, maxConcurrent: 1 }, extensions: { "tools.ts": TOOLS } }, async (s) => {
  const child = (name, ...steps) => agent(script(...steps), { name, run_in_background: false }).tools[0];
  await s.prompt({ tools: [child("stuck", bash(HANGS), { text: "free" }), { name: "alone", arguments: {} }, child("behind", { text: "it ran" })] }, { text: "ok" });
  await s.settled(1);
  assert.match(s.requests(0)[1].last, /behind is still at work/);
  assert.equal(s.requests(0).length, 2);
  assert.equal(words(s).length, 0, "the first call has told it");
  go(s);
  await until(() => ["free", "it ran"].every((text) => s.notices().join("").includes(text)), "both results");
  await s.idle();
  fs.rmSync(path.join(s.cwd, "go"));
  const before = s.notices().length;
  await s.prompt(agent(script(bash(`if mkdir ../one 2>/dev/null; then echo quick; else ${HANGS}; fi`), { text: "a view" }), { name: "two", pair: true, run_in_background: false }), { text: "ok" });
  await until(() => s.results("Agent").length === 3, "the end of the call on the pair");
  const text = s.results("Agent").at(-1).text;
  assert.doesNotMatch(text, /a view/);
  assert.match(text, /is still at work\. The results of both will arrive as a message\./);
  go(s);
  await until(() => s.notices().length > before, "the answers");
  assert.equal(s.notices().at(-1).match(/a view/g).length, 2);
});

test("a wait behind a notice that is there gives way after a moment, and one that the user's word frees does too", async () => {
  const inbox = new Inbox();
  const urgent = { id: "a command", urgent: true, render: () => "", about: () => ({ id: "a" }) };
  const wait = (...children) => {
    const from = performance.now();
    return new Promise((resolve) => {
      const undo = inbox.whenUrgent(children, () => (undo?.(), resolve(performance.now() - from)));
    });
  };
  const waiting = wait("b");
  inbox.add(urgent);
  assert.ok((await waiting) < 100);
  assert.ok((await wait("b")) > 900, "a script in a loop does not spin");
  inbox.tell("a command");
  assert.ok((await wait("b")) > 900, "the session has not read the result that tells it");
  inbox.stepEnded();
  assert.equal(await Promise.race([wait("b"), sleep(1200)]), undefined);
  inbox.hold();
  const held = wait("b");
  const own = wait("a", "c");
  inbox.add(urgent);
  assert.ok((await own) < 100);
  assert.equal(await Promise.race([held, sleep(50)]), undefined);
  inbox.userSpoke();
  assert.ok((await held) < 1000);
  inbox.withdraw("a command");
});
