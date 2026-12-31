import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { freeId } from "../src/manager.ts";
import { finish, terminate } from "../src/proctree.ts";
import { givenBy, isPi, piCommand } from "../src/process.ts";
import { Session, agent, alive, call, entry, pi, run, script, sleep, until } from "./support/session.mjs";

const RELOAD = `import * as fs from "node:fs"; export default (pi) => {
  pi.registerCommand("again", { description: "reload", handler: async (_a, ctx) => { await ctx.reload(); } });
  pi.on("session_start", (e) => { if (e.reason === "reload") fs.writeFileSync(process.env.SCRIPT_LOG + ".reloaded", ""); });
};`;
/** The version that a reload brings cannot take over what the one before it parked. */
const OLDER = `export default (pi) => pi.on("session_shutdown", () => { const key = Symbol.for("subagents.parked"); const older = (value) => value && { ...value, version: 0 }; let slot = older(globalThis[key]); Object.defineProperty(globalThis, key, { configurable: true, get: () => slot, set: (value) => void (slot = older(value)) }); });`;
const childText = (s) => s.requests(1).map((r) => r.last);

test("a child starts from the pi that runs the session, also where another program runs that pi inside", (t) => {
  const own = process.argv[1];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-program-"));
  t.after(() => ((process.argv[1] = own), fs.rmSync(dir, { recursive: true })));
  const from = (script) => ((process.argv[1] = script), [isPi(), piCommand(["x"])]);
  assert.deepEqual(from(pi), [true, { command: process.execPath, args: [pi, "x"] }]);
  const home = path.resolve(path.dirname(pi), "..");
  const { bin } = JSON.parse(fs.readFileSync(path.join(home, "package.json"), "utf8"));
  const inside = [false, { command: process.execPath, args: [path.join(fs.realpathSync(home), bin.pi), "x"] }];
  // A package with a command `pi` of its own is another program all the same.
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ bin: { pi: "other.js" } }));
  fs.writeFileSync(path.join(dir, "program.js"), "");
  assert.deepEqual(from(path.join(dir, "program.js")), inside);
  assert.deepEqual(from(undefined), inside);
  assert.deepEqual(from(path.join(home, "dist/index.js")), inside, "a script of pi's package that is not its command");
  assert.deepEqual(from(inside[1].args[0]), [true, inside[1]]);
  // pi counts the folder of a program that is built into one file as its own.
  const { execPath } = process;
  t.after(() => ((process.execPath = execPath), delete process.env.PI_PACKAGE_DIR));
  process.env.PI_PACKAGE_DIR = dir;
  for (const name of ["workbench", "pi"]) fs.writeFileSync(path.join(dir, name), "");
  process.execPath = path.join(dir, "workbench");
  assert.equal(isPi(), false);
  assert.throws(() => piCommand(["x"]), /has no command that this program can start/);
  process.execPath = path.join(dir, "pi");
  assert.deepEqual([isPi(), piCommand(["x"])], [true, { command: process.execPath, args: ["x"] }]);
});

test("a command line is read as pi reads it, and a file gets its whole path, also when it is gone", () => {
  const none = { files: [], alone: false, excluded: [], off: [] };
  assert.deepEqual(givenBy(["-e", "gone.ts", "x", "--extension", "/a/b.ts", "-e", "npm:some", "-e"]), { ...none, files: [path.resolve("gone.ts"), "/a/b.ts", "npm:some"] });
  assert.deepEqual(givenBy(["--append-system-prompt", "-e", "text", "-n", "-ne", "--", "-nc"]), none, "values and messages are no options");
  assert.deepEqual(givenBy(["-xt", "bash, write", "-ns", "-p", "--exclude-tools", "read", "-nc"]), { ...none, excluded: ["bash", "write", "read"], off: ["--no-skills", "--no-context-files"] });
  for (const flag of ["-ne", "--no-extensions"]) assert.deepEqual(givenBy([flag]), { ...none, alone: true });
});

test("without a process table a signal goes to the group only while the child holds its number", () => {
  const sent = [];
  for (const holds of [true, false]) {
    const child = { pid: 7, holdsPid: () => holds };
    terminate(undefined, child, (pid, signal) => sent.push([holds, pid, signal]));
    finish(undefined, child, [], (pid, signal) => sent.push([holds, pid, signal]));
  }
  assert.deepEqual(sent, [[true, -7, "SIGTERM"], [true, -7, "SIGKILL"]]);
});

test("a new child takes the id of no session that is there", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-ids-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  fs.writeFileSync(path.join(dir, "2026_a.jsonl"), "");
  const words = ["a", "b", "c"];
  assert.equal(freeId(dir, (id) => id === "b", () => words.shift()), "c");
  assert.match(freeId(dir, () => false), /^[0-9a-f]{16}$/);
});

await run("a background result arrives once, by itself, with its cost", {}, async (s) => {
  await s.prompt(agent(script({ text: "child answer" })), { text: "launched" });
  await s.settled(2);
  await sleep(300);
  assert.equal(s.notices().length, 1);
  assert.match(s.notices()[0], /state="done"[^]*child answer/);
  const stats = await s.rpc({ type: "get_session_stats" });
  assert.ok(Math.abs(stats.data.cost - 0.04) < 1e-9, `three parent calls and one child call, got ${stats.data.cost}`);
});

await run("a foreground call returns the result and sends no notice", {}, async (s) => {
  await s.prompt(agent(script({ text: "inline" }), { run_in_background: false }), { text: "ok" });
  await s.settled(1);
  await sleep(300);
  assert.match(s.results("Agent")[0].text, /state="done"[^]*inline/);
  assert.equal(s.notices().length, 0);
});

await run("foreground calls of one message run side by side and come back in one step", {}, async (s) => {
  // Each child waits for the other three, so one after the other they would never end.
  const meet = call("bash", { command: "mkdir ../met 2>/dev/null; touch ../met/$$; until [ $(ls ../met | wc -l) = 4 ]; do sleep 0.1; done" });
  const one = (i) => agent(script(meet, { text: `report ${i}`, delayMs: 200 * i }), { name: `part-${i}`, run_in_background: false }).tools[0];
  await s.prompt({ tools: [3, 1, 4, 2].map(one) }, { text: "ok" });
  await s.settled(1);
  assert.deepEqual(s.results("Agent").map((r) => r.text.match(/report \d/)[0]).sort(), ["report 1", "report 2", "report 3", "report 4"]);
  assert.equal(s.requests(0).length, 2, "the step that starts them, and one with all of their results");
  assert.equal(s.notices().length, 0);
});

await run("one failing child leaves its siblings running, and a failure keeps the partial text", {}, async (s) => {
  s.lost = ["bad 1", "mute 1"];
  const launch = (name, prompt) => ({ name: "Agent", arguments: { description: "x", name, prompt } });
  await s.prompt({
    tools: [
      launch("good", script({ ...call("bash", { command: "sleep 1" }) }, { text: "good answer" })),
      launch("bad", script({ text: "half way", ...call("bash", { command: "true" }) }, { error: "invalid request: broken" })),
      launch("mute", script({ text: "" })),
    ],
  });
  await until(() => s.notices().join("").match(/<subagent /g)?.length === 3, "three results");
  const all = s.notices().join("\n");
  assert.match(all, /name="good" state="done"[^]*good answer/);
  assert.match(all, /name="bad" state="failed"[^]*invalid request: broken[^]*half way/);
  assert.match(all, /name="mute" state="failed"[^]*its last message was empty/);
});

await run("a result that comes during a tool step is read at the next step", {}, async (s) => {
  await s.prompt(agent(script({ text: "early bird" })), call("bash", { command: "sleep 2" }), { text: "end" });
  await s.settled(1);
  const parent = s.requests(0);
  assert.equal(parent.length, 3);
  assert.match(parent[2].last, /state="done"[^]*early bird/);
});

await run("steering reaches a child at its next step", {}, async (s) => {
  await s.prompt(agent(script(call("bash", { command: "sleep 1.5" }), { text: "first" }), { name: "kid" }), { text: "ok" });
  await until(() => s.requests(1).length === 1, "the child's first request");
  await s.prompt(call("steer_subagent", { agent_id: "kid", message: "also look left" }), { text: "sent" });
  await until(() => s.notices().length === 1, "the result");
  assert.match(s.results("steer_subagent")[0].text, /reads the message at its next step/);
  assert.ok(childText(s).some((t) => t.includes("also look left")));
});

await run("a message to a child that is still starting comes behind its brief", {}, async (s) => {
  await s.prompt(agent(script({ text: "first", delayMs: 500 }, { text: "second" }), { name: "kid" }), call("steer_subagent", { agent_id: "kid", message: "also look left" }), { text: "ok" });
  await until(() => s.notices().length === 1, "the result");
  assert.match(s.results("steer_subagent")[0].text, /reads the message at its next step/);
  assert.match(s.notices()[0], /state="done"/);
  const given = fs.readFileSync(s.files().find((f) => f.endsWith(`_${s.id("kid")}.jsonl`)), "utf8").split("\n").filter((l) => l.includes('"role":"user"')).map((l) => JSON.stringify(JSON.parse(l).message.content));
  assert.equal(given.length, 2);
  assert.match(given[0], /SCRIPT:/);
  assert.match(given[1], /also look left/);
});

await run("mode now cuts the current step short", {}, async (s) => {
  await s.prompt(agent(script(call("bash", { command: "sleep 60" })), { name: "kid" }), { text: "ok" });
  await until(() => s.requests(1).length === 1, "the child's first request");
  await sleep(300);
  const from = Date.now();
  await s.prompt(call("steer_subagent", { agent_id: "kid", message: script({ text: "turned round" }), mode: "now" }), { text: "sent" });
  await until(() => s.notices().length === 1, "the result");
  assert.ok(Date.now() - from < 8000);
  assert.match(s.notices()[0], /state="done"[^]*turned round/);
  s.fails(1, /^Command aborted/);
});

await run("a message to a finished child goes on in its session", {}, async (s) => {
  await s.prompt(agent(script({ text: "pass one" }), { name: "kid" }), { text: "ok" });
  await until(() => s.notices().length === 1, "the first result");
  await s.settled(2);
  await s.prompt(call("steer_subagent", { agent_id: "kid", message: script({ text: "pass two" }) }), { text: "ok" });
  await until(() => s.notices().length === 2, "the second result");
  assert.match(s.notices()[1], /pass two/);
  const dir = path.dirname(s.records.find((r) => r.type === "response" && r.data?.sessionFile)?.data.sessionFile ?? (await s.rpc({ type: "get_state" })).data.sessionFile);
  const files = fs.readdirSync(dir, { recursive: true }).filter((f) => f.endsWith(".jsonl") && f.includes("/"));
  assert.deepEqual(files.map((f) => f.endsWith(`_${s.id("kid")}.jsonl`)), [true]);
  const text = fs.readFileSync(path.join(dir, files[0]), "utf8");
  assert.ok(text.includes("pass one") && text.includes("pass two"));
});

const HOLD = `export default (pi) => pi.on("input", (e) => process.env.PI_SUBAGENTS_DEPTH && e.text.includes("HOLD") ? { action: "handled" } : undefined);`;

await run("the parent hears of a message that an extension of the child takes in the middle of a run", { extensions: { "hold.ts": HOLD } }, async (s) => {
  await s.prompt(agent(script(call("bash", { command: "sleep 3" }), { text: "end" }), { name: "kid" }), { text: "ok" });
  await until(() => s.requests(1).length === 1, "the child's first request");
  await s.prompt(call("steer_subagent", { agent_id: "kid", message: "HOLD" }), call("get_subagent_result", { agent_id: "kid" }), { text: "sent" });
  await until(() => s.notices().length === 1, "the result");
  assert.match(s.results("steer_subagent")[0].text, /took the message for itself, so its model does not get it/);
  const during = s.results("get_subagent_result")[0].text;
  assert.match(during, /At work/);
  assert.doesNotMatch(during, /not read yet/);
  assert.match(s.notices()[0], /state="done"[^]*end/);
});

await run("a message that an extension of the child takes for itself ends the pass", { extensions: { "hold.ts": HOLD } }, async (s) => {
  s.lost = ["kid 2"];
  await s.prompt(
    agent(script({ text: "first" }), { name: "kid", run_in_background: false }),
    call("steer_subagent", { agent_id: "kid", message: "HOLD" }),
    call("get_subagent_result", { agent_id: "kid", wait: true }),
    { text: "ok" },
  );
  await s.settled(1, 30_000);
  assert.match(s.results("get_subagent_result")[0].text, /state="failed"[^]*took the message, and no request went out/);
  assert.equal(s.requests(1).length, 1);
});

await run("stop ends the child and everything it started", {}, async (s) => {
  const pidFile = path.join(s.dir, "pid");
  await s.prompt(agent(script(call("bash", { command: `sleep 300 & echo $! > ${pidFile}; wait` })), { name: "kid" }), { text: "ok" });
  const pid = Number(await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim(), "the grandchild"));
  assert.ok(alive(pid));
  const from = Date.now();
  await s.prompt(call("steer_subagent", { agent_id: "kid", message: "no longer needed", mode: "stop" }), { text: "ok" });
  await s.settled(2);
  assert.match(s.results("steer_subagent")[0].text, /state="stopped"[^]*no longer needed/);
  await until(() => !alive(pid), "the grandchild's end", 7000);
  assert.ok(Date.now() - from < 4500, "the first signal ended it: the second one comes five seconds later");
  s.ends(s.requests(1)[0].pid);
  s.lost = ["kid 1"];
  assert.equal(s.notices().length, 0);
});

await run("launches above the limit wait in line", { config: { maxConcurrent: 1 } }, async (s) => {
  const launch = (name) => ({ name: "Agent", arguments: { description: "x", name, prompt: script({ text: name, delayMs: 300 }) } });
  await s.prompt({ tools: [launch("one"), launch("two")] }, { text: "ok" });
  await until(() => s.notices().join("").match(/<subagent /g)?.length === 2, "both results");
  assert.match(s.results("Agent")[1].text, /in line/);
  const [first, second] = s.requests(1);
  assert.ok(second.at - first.at > 300);
});

await run("waiting for a result takes it, so no notice follows", {}, async (s) => {
  await s.prompt(agent(script({ text: "waited for", delayMs: 500 }), { name: "kid" }), call("get_subagent_result", { agent_id: "kid", wait: true }), { text: "ok" });
  await s.settled(1);
  await sleep(400);
  assert.match(s.results("get_subagent_result")[0].text, /state="done"[^]*waited for/);
  assert.equal(s.notices().length, 0);
});

await run("after an abort, results wait for the user's next message", {}, async (s) => {
  await s.prompt(agent(script({ text: "late news", delayMs: 800 })), { hang: true });
  await until(() => s.requests(0).length === 2, "the hanging request");
  await s.rpc({ type: "abort" });
  s.broken = ["aborted"];
  await s.settled(1);
  await until(() => s.requests(1).length === 1 && !alive(s.requests(1)[0].pid), "the end of the child");
  await sleep(500);
  assert.deepEqual([s.requests(0).length, s.notices().length], [2, 0], "nothing woke the session");
  await s.prompt({ text: "back" });
  await s.settled(2);
  assert.equal(s.notices().length, 1);
  assert.equal(s.requests(0).length, 3);
});

await run("a child outlives a reload and its result still arrives", { extensions: { "again.ts": RELOAD } }, async (s) => {
  await s.prompt(agent(script(call("bash", { command: "until [ -e go ]; do sleep 0.1; done" }), { text: "still here" }), { name: "kid" }), { text: "ok" });
  await until(() => s.requests(1).length === 1, "the child's first request");
  await s.settled(1);
  const { pid } = s.requests(1)[0];
  await s.rpc({ type: "prompt", message: "/again" });
  await until(() => fs.existsSync(`${s.log}.reloaded`), "the reload");
  assert.ok(alive(pid));
  assert.equal(s.notices().length, 0);
  fs.writeFileSync(path.join(s.cwd, "go"), "");
  await until(() => s.notices().length === 1, "the result after the reload");
  assert.match(s.notices()[0], /still here/);
});

await run("a message in line behind a reload still starts its pass, and what the process knows of a child stays", { config: { maxConcurrent: 1 }, extensions: { "again.ts": RELOAD, "count.ts": `import * as fs from "node:fs"; export default (pi) => { if (!process.env.PI_SUBAGENTS_DEPTH) for (const name of ["begun", "ended"]) pi.events.on("subagents:" + name, (e) => fs.appendFileSync(process.env.SCRIPT_LOG + ".passes", name + " " + e.name + " " + e.pass + "\\n")); };` } }, async (s) => {
  await s.prompt(agent(script({ text: "first" }), { name: "kid", run_in_background: false }), agent(script(call("bash", { command: "until [ -e go ]; do sleep 0.1; done" }), { text: "through" }), { name: "filler" }), call("steer_subagent", { agent_id: "kid", message: script({ text: "second" }) }), { text: "ok" });
  await until(() => s.requests(1).length === 2, "the filler's request");
  await s.settled(1);
  await s.rpc({ type: "prompt", message: "/again" });
  await until(() => fs.existsSync(`${s.log}.reloaded`), "the reload");
  fs.writeFileSync(path.join(s.cwd, "go"), "");
  await until(() => s.notices().join("").match(/<subagent /g)?.length === 2, "both results");
  assert.match(s.notices().join("\n"), /name="kid" state="done"[^]*second/);
  assert.deepEqual(fs.readFileSync(`${s.log}.passes`, "utf8").trim().split("\n"), ["begun kid 1", "ended kid 1", "begun filler 1", "begun kid 2", "ended filler 1", "ended kid 2"]);
});

await run("a reload that brings another version of this package ends a child at work and tells the session", { extensions: { "again.ts": RELOAD, "older.ts": OLDER, "ended.ts": `import * as fs from "node:fs";
export default (pi) => {
  if (process.env.PI_SUBAGENTS_DEPTH) return void pi.on("turn_end", (_e, ctx) => pi.setModel(ctx.modelRegistry.find("scripted", "gpt-one")));
  pi.events.on("subagents:ended", (e) => fs.appendFileSync(process.env.SCRIPT_LOG + ".ends", JSON.stringify([e.name, e.model, e.turns]) + "\\n"));
};` } }, async (s) => {
  await s.prompt(agent(script(call("bash", { command: "true" }), call("bash", { command: "sleep 300" })), { name: "kid" }), { text: "ok" });
  await until(() => s.requests(1).length === 2, "the child's second request");
  await s.settled(1);
  const { pid } = s.requests(1)[0];
  await sleep(300);
  s.ends(pid);
  s.lost = ["kid 1"];
  await s.rpc({ type: "prompt", message: "/again" });
  await until(() => s.notices().length === 1, "the word to the session, which wakes it");
  assert.equal(fs.readFileSync(`${s.log}.ends`, "utf8"), '["kid","scripted/gpt-one",2]\n');
  assert.match(s.notices()[0], /name="kid" state="stopped"[^]*a reload brought another version of this package/);
  await until(() => !alive(pid), "the child's end", 10_000);
  await s.settled(2);
});

await run("what the session has not read yet arrives behind a reload that brings another version", { args: ["--no-session"], extensions: { "again.ts": RELOAD, "older.ts": OLDER } }, async (s) => {
  const long = "word ".repeat(5000);
  await s.prompt(agent(script(call("bash", { command: "until [ -e go ]; do sleep 0.1; done" }), { text: `kept ${long}` }), { name: "kid" }), call("wait_for", { command: "sleep 300", label: "build" }), { hang: true });
  await until(() => s.requests(1).length === 1 && s.requests(0).length === 3, "the child's command and the hanging request");
  await s.rpc({ type: "abort" });
  s.broken = ["aborted"];
  await s.settled(1);
  fs.writeFileSync(path.join(s.cwd, "go"), "");
  await until(() => s.records.findLast((r) => r.method === "setStatus" && r.statusKey === "subagents")?.statusText === "1 wait", "the word to the session that the child is through");
  await s.rpc({ type: "prompt", message: "/again" });
  await until(() => fs.existsSync(`${s.log}.reloaded`), "the reload");
  s.fails(1, /^Command aborted/);
  await sleep(1500);
  assert.equal(s.notices().length, 0, "behind an abort they wait for the user, also across the reload");
  await s.prompt(call("wait_for", { command: "echo new", label: "new" }), { text: "back" });
  await until(() => s.notices().join("").includes("new"), "the end of the new wait");
  const told = s.notices().join("\n");
  assert.equal(told.match(/name="kid" state="done"[^]*?kept word/g)?.length, 1);
  assert.match(told, /label="build"[^]*Stopped: the extensions were reloaded\. Start it again if it still matters: sleep 300/);
  const [file] = told.match(/\/[^\s]*\.jsonl/) ?? [];
  assert.ok(file && fs.existsSync(file), `the session file that the result names: ${file}`);
});

await run("a fork while a child is at work gives one end of its pass, and tells the fork", { extensions: { "count.ts": `import * as fs from "node:fs"; export default (pi) => { if (!process.env.PI_SUBAGENTS_DEPTH) for (const name of ["begun", "ended"]) pi.events.on("subagents:" + name, (e) => fs.appendFileSync(process.env.SCRIPT_LOG + ".passes", name + " " + e.pass + "\\n")); };` } }, async (s) => {
  await s.prompt(agent(script(call("bash", { command: "sleep 300" })), { name: "kid" }), { text: "ok" });
  await until(() => s.requests(1).length === 1, "the child's first request");
  s.ends(s.requests(1)[0].pid);
  s.lost = ["kid 1"];
  await s.prompt({ text: "a later turn" });
  await s.settled(2);
  const { messages } = (await s.rpc({ type: "get_fork_messages" })).data;
  await s.rpc({ type: "fork", entryId: messages[1].entryId });
  await s.prompt({ text: "in the fork" });
  await s.settled(3);
  assert.deepEqual(s.notices().map((text) => /name="kid" state="stopped"/.test(text)), [true]);
  assert.deepEqual(fs.readFileSync(`${s.log}.passes`, "utf8").trim().split("\n"), ["begun 1", "ended 1"]);
});

/** Holds a child's process back for a moment behind its answer. */
const LINGER = (ms) => `export default (pi) => pi.on("session_shutdown", () => (process.env.PI_SUBAGENTS_DEPTH ? new Promise((r) => setTimeout(r, ${ms})) : undefined));`;

await run("messages to a child that is just ending go one behind the other into its session", { extensions: { "linger.ts": LINGER(1500), "count.ts": `import * as fs from "node:fs"; export default (pi) => { if (!process.env.PI_SUBAGENTS_DEPTH) for (const name of ["begun", "ended"]) pi.events.on("subagents:" + name, (e) => fs.appendFileSync(process.env.SCRIPT_LOG + ".passes", name + " " + e.pass + "\\n")); };` } }, async (s) => {
  const tell = (text) => ({ name: "steer_subagent", arguments: { agent_id: "kid", message: text } });
  await s.prompt(agent(script({ text: "first" }), { name: "kid" }), { delayMs: 100, tools: [{ name: "bash", arguments: { command: "until grep -q '\"depth\":1' \"$SCRIPT_LOG\"; do sleep 0.05; done; sleep 0.4" } }] }, { tools: [tell(script({ text: "second", delayMs: 500 })), tell("one more thing")] }, { text: "ok" });
  await until(() => s.results("steer_subagent").length === 2, "both messages");
  assert.deepEqual(s.results("steer_subagent").map((r) => /had finished|reads the message/.exec(r.text)?.[0]).sort(), ["had finished", "reads the message"]);
  await until(() => fs.readFileSync(`${s.log}.passes`, "utf8").includes("ended 2"), "the second end");
  assert.match(s.requests(1).map((r) => r.last).join("\n"), /"text":"second"[^]*one more thing/);
  assert.deepEqual(fs.readFileSync(`${s.log}.passes`, "utf8").trim().split("\n"), ["begun 1", "ended 1", "begun 2", "ended 2"]);
});

await run("a result that the session has not had yet arrives behind a message that starts the next pass", {}, async (s) => {
  await s.prompt(agent(script({ text: "the report" }), { name: "kid" }), { until: "go", tools: [{ name: "steer_subagent", arguments: { agent_id: "kid", message: script({ text: "a second word", delayMs: 500 }) } }] }, { text: "ok" });
  await until(() => s.requests(1).length === 1 && !alive(s.requests(1)[0].pid), "the end of the first pass");
  await sleep(500);
  fs.writeFileSync(path.join(s.cwd, "go"), "");
  await until(() => /a second word/.test(s.notices().join("\n")), "the second result");
  assert.match(s.results("steer_subagent")[0].text, /had finished/);
  assert.equal(s.notices().join("\n").match(/name="kid" state="done"[^>]*>\n(the report|a second word)\n/g).length, 2);
});

await run("a pass that ends ahead of a message says so", {}, async (s) => {
  s.lost = ["kid 1"];
  const tell = (more) => call("steer_subagent", { agent_id: "kid", message: "one more thing", ...more });
  await s.prompt(agent(script(call("bash", { command: "sleep 300" })), { name: "kid" }), call("bash", { command: "until grep -q '\"depth\":1' \"$SCRIPT_LOG\"; do sleep 0.05; done; sleep 0.5" }), tell({}), tell({ mode: "stop" }), { text: "ok" });
  await s.settled(1);
  s.ends(s.requests(1)[0].pid);
  const [first, second] = s.results("steer_subagent").map((r) => r.text);
  assert.match(first, /reads the message at its next step/);
  assert.match(second, /state="stopped"[^]*1 message\(s\) to it were not read\./);
});

await run("a run that an extension of the child starts and cuts off does not end the pass ahead of its brief", { extensions: { "own.ts": `export default (pi) => pi.on("session_start", (_e, ctx) => { if (!process.env.PI_SUBAGENTS_DEPTH) return; pi.sendMessage({ customType: "own", content: "own", display: false }, { triggerTurn: true }); setTimeout(() => ctx.abort(), 0); });` } }, async (s) => {
  await s.prompt(agent(script({ text: "the answer" }), { run_in_background: false }), { text: "ok" });
  await s.settled(1);
  assert.match(s.results("Agent")[0].text, /state="done"[^]*the answer/);
});

await test("a child ends when its parent is killed", { timeout: 60_000 }, async (t) => {
  const s = Session.start();
  t.after(() => s.child.kill("SIGKILL"));
  await s.prompt(agent(script(call("bash", { command: "sleep 300" }))), { text: "ok" });
  await until(() => s.requests(1).length === 1, "the child's first request");
  const { pid } = s.requests(1)[0];
  assert.ok(alive(pid));
  await s.kill();
  await until(() => !alive(pid), "the child's end", 10_000);
  s.ends(pid);
  s.lost = ["worker-1 1"];
  await s.stop();
});

await test("quitting stops children, and the next run of the session can continue them", { timeout: 60_000 }, async (t) => {
  let s = Session.start();
  t.after(() => s.child.kill("SIGKILL"));
  await s.prompt(agent(script(call("bash", { command: "sleep 300" })), { name: "kid" }), { text: "ok" });
  await until(() => s.requests(1).length === 1, "the child's first request");
  const { pid } = s.requests(1)[0];
  assert.ok(alive(pid));
  s.ends(pid);
  s.lost = ["kid 1"];
  await s.stop({ keep: true });
  await until(() => !alive(pid), "the child's end", 7000);
  s = Session.start({ dir: s.dir, args: ["--continue"] });
  await s.prompt(call("get_subagent_result", {}), call("Agent", { description: "go on", resume: "kid", prompt: script({ text: "continued" }) }), { text: "ok" });
  await until(() => s.notices().length === 1, "the result");
  assert.match(s.results("get_subagent_result")[0].text, /kid: stopped/);
  assert.match(s.notices()[0], /continued/);
  assert.equal(s.files().length, 2, "this session's and the child's");
  assert.match(fs.readFileSync(s.files().find((f) => f.endsWith(`_${s.id("kid")}.jsonl`)), "utf8"), /sleep 300[^]*continued/);
  s.ends(pid);
  s.lost = ["kid 1"];
  await s.stop();
});

await run("a silent model is a failure after the stall limit; a long tool run is not", { config: { stallMinutes: 0.1 } }, async (s) => {
  s.lost = ["silent 1"];
  await s.prompt({
    tools: [
      { name: "Agent", arguments: { description: "x", name: "silent", prompt: script({ text: "one", ...call("bash", { command: "true" }) }, { hang: true }) } },
      { name: "Agent", arguments: { description: "x", name: "busy", prompt: script(call("bash", { command: "sleep 8" }), { text: "patience" }) } },
    ],
  });
  await until(() => s.notices().join("").match(/<subagent /g)?.length === 2, "both results");
  assert.match(s.notices().join("\n"), /name="silent" state="failed"[^]*sent nothing/);
  assert.match(s.notices().join("\n"), /name="busy" state="done"[^]*patience/);
  const steps = Object.values(Object.groupBy(s.requests(1), (r) => r.pid)).map((all) => all.map((r) => r.at));
  assert.deepEqual(steps.map((all) => all.length), [2, 2], "each child came to its second request");
  assert.ok(steps.some(([from, to]) => to - from > 7500), "one of them behind a long tool run");
});

await run("three rate limits lower the child's effort by one level", {}, async (s) => {
  const limited = { error: "Throttling error: Too many tokens, please wait before trying again.", times: 3, text: "through" };
  await s.prompt(agent(script(limited), { thinking: "xhigh" }), { text: "ok" });
  await until(() => s.notices().length === 1, "the result");
  assert.match(s.notices()[0], /state="done"/);
  assert.deepEqual(s.requests(1).map((r) => r.effort), ["xhigh", "xhigh", "xhigh", "high"]);
});

await run("a dialog in a child is answered as cancelled", { extensions: { "ask.ts": `export default (pi) => pi.registerTool({ name: "ask", label: "a", description: "a", parameters: { type: "object", properties: {} }, async execute(_i, _p, _s, _u, ctx) { return { content: [{ type: "text", text: "answer: " + (await ctx.ui.confirm("sure?", "x")) }], details: {} }; } });` }, roles: { asker: "---\ndescription: asks\ntools: ask\n---\nAsk." } }, async (s) => {
  await s.prompt(agent(script(call("ask", {}), { text: "asked" }), { subagent_type: "asker" }), { text: "ok" });
  await until(() => s.notices().length === 1, "the result");
  assert.ok(childText(s).some((t) => t.includes("answer: false")));
});

await run("a print run stays until its children are through", {}, async (s) => {
  const out = spawnSync(process.execPath, [pi, "-p", "-e", entry, "--model", "scripted/claude-one", script(agent(script({ text: "child done", delayMs: 500 })), { text: "launched" }, { text: "final words" })], { cwd: s.cwd, encoding: "utf8", timeout: 30_000, env: s.env });
  assert.deepEqual([out.status, out.signal, out.error], [0, null, undefined], out.stderr);
  assert.match(out.stdout, /final words/, out.stderr);
  assert.match(s.requests(0).at(-1).last, /state="done"[^]*child done/);
});

/** An extension that goes on once behind a failed answer, as one that changes the model does. */
const AGAIN = `export default function (pi) {
  let tried = false;
  pi.on("agent_before_settle", (event) => {
    if (tried || event.outcome !== "error") return;
    tried = true;
    return { continue: true, entries: [...event.entries, { type: "custom_message", customType: "again", content: "try again", display: false }] };
  });
}`;
const waiting = (label, seconds) => ({ name: "wait_for", arguments: { command: `sleep ${seconds}`, label } });
for (const [what, work] of [
  ["two waits", { tools: [waiting("build", 12), waiting("tests", 14)] }],
  ["a child at work", agent(script({ text: "child done", delayMs: 12_000 }))],
]) {
  await run(`another extension's next try goes out at once beside ${what} in a print run`, { files: { "again.ts": AGAIN } }, async (s) => {
    // The first call and three tries of pi's own end in the error, and the other extension's try is the fifth.
    const steps = script(work, { error: "503 service unavailable", times: 4, text: "tried again" }, ...Array(4).fill({ text: "final words" }));
    const out = spawnSync(process.execPath, [pi, "-p", "-e", "again.ts", "-e", entry, "--model", "scripted/claude-one", steps], { cwd: s.cwd, encoding: "utf8", timeout: 40_000, env: s.env });
    assert.deepEqual([out.status, out.signal, out.error], [0, null, undefined], out.stderr);
    const sent = s.requests(0);
    assert.ok(sent[5].at - sent[4].at < 6000, `the next try came ${sent[5].at - sent[4].at} ms behind the failed one`);
    assert.ok(sent.slice(6).some((r) => /^<wait |state="done"/.test(r.last)), "the model hears how the work ended");
    assert.match(out.stdout, /final words/, out.stderr);
  });
}

await run("a print run stays for its wait where another extension asks for a request that nothing can answer", { files: { "bare.ts": `export default function (pi) {
  let asked = false;
  pi.on("agent_before_settle", () => (asked ? undefined : ((asked = true), { continue: true })));
}` } }, async (s) => {
  const steps = script({ tools: [waiting("build", 3)] }, { text: "waiting" }, ...Array(3).fill({ text: "final words" }));
  const out = spawnSync(process.execPath, [pi, "-p", "-e", "bare.ts", "-e", entry, "--model", "scripted/claude-one", steps], { cwd: s.cwd, encoding: "utf8", timeout: 40_000, env: s.env });
  assert.deepEqual([out.status, out.signal, out.error], [0, null, undefined], out.stderr);
  assert.ok(s.requests(0).some((r) => r.last.startsWith("<wait ")), "the wait's word reaches the model");
});

await run("a message that another extension queues goes out at once beside a wait in a print run", { files: { "queues.ts": `export default function (pi) {
  let asked = false;
  pi.on("agent_before_settle", () => (asked ? undefined : ((asked = true), pi.sendUserMessage("queued words", { deliverAs: "followUp" }))));
}` } }, async (s) => {
  const steps = script({ tools: [waiting("build", 8)] }, { text: "waiting" }, ...Array(3).fill({ text: "final words" }));
  const out = spawnSync(process.execPath, [pi, "-p", "-e", "queues.ts", "-e", entry, "--model", "scripted/claude-one", steps], { cwd: s.cwd, encoding: "utf8", timeout: 40_000, env: s.env });
  assert.deepEqual([out.status, out.signal, out.error], [0, null, undefined], out.stderr);
  const sent = s.requests(0);
  assert.equal(sent[2].last, "queued words");
  assert.ok(sent[2].at - sent[1].at < 5000, `the queued message went out ${sent[2].at - sent[1].at} ms behind the request before it`);
  assert.ok(sent.some((r) => r.last.startsWith("<wait ")), "the wait's word reaches the model");
});
