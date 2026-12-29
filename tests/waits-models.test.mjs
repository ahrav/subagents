import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { Session, agent, alive, call, run, script, sleep, until } from "./support/session.mjs";

await run("a wait wakes the session once with the output", {}, async (s) => {
  await s.prompt(call("wait_for", { command: "sleep 1; echo built", label: "the build" }), { text: "waiting" });
  await s.settled(1);
  assert.equal(s.notices().length, 0);
  await s.settled(2);
  assert.match(s.notices()[0], /label="the build"[^]*The command ended:[^]*built/);
  await sleep(300);
  assert.equal(s.count("agent_settled"), 2);
});

await run("a repeated check wakes at its first success, a watch at its first change, a limit when time is up", {}, async (s) => {
  const wait = (args) => ({ name: "wait_for", arguments: args });
  const from = Date.now();
  await s.prompt({ tools: [wait({ command: "cat flag", label: "check", every: 5 }), wait({ command: "ls | wc -l", label: "watch", every: 5, until: "change" }), wait({ command: "sleep 60", label: "limit", minutes: 0.02 })] }, { text: "waiting" });
  await until(() => s.notices().some((n) => n.includes('label="limit"')), "the limit");
  assert.ok(Date.now() - from >= 1200);
  assert.equal(s.notices().length, 1);
  assert.match(s.notices()[0], /time limit of 0\.02/);
  fs.writeFileSync(path.join(s.cwd, "flag"), "ready");
  await until(() => s.notices().join("").match(/<wait /g)?.length === 3, "both others");
  assert.match(s.notices().join("\n"), /label="check"[^]*?succeeded at run 2:[^]*?ready/);
  assert.match(s.notices().join("\n"), /label="watch"[^]*?changed at run 2/);
});

await run("a wait passes the guards of bash and can be cancelled", { extensions: { "guard.ts": `export default (pi) => pi.on("tool_call", (e) => e.toolName === "bash" && e.input.command.includes("forbidden") ? { block: true, reason: "guard says no" } : undefined);` } }, async (s) => {
  const pid = path.join(s.cwd, "pid");
  await s.prompt({ tools: [{ name: "wait_for", arguments: { command: "echo forbidden" } }, { name: "wait_for", arguments: { command: "echo $$ > pid; exec sleep 30" } }] }, { text: "ok" });
  await until(() => fs.existsSync(pid) && fs.readFileSync(pid, "utf8").trim(), "the command");
  await s.prompt(call("wait_for", { cancel: "wait-2" }), call("wait_for", { command: "true", every: 2_592_000 }), { text: "ok" });
  await until(() => s.notices().length === 1, "the refusal");
  assert.match(s.notices()[0], /failed:[^]*guard says no/);
  await until(() => s.results("wait_for").length === 4, "the cancellation");
  assert.match(s.results("wait_for")[2].text, /wait-2 is cancelled/);
  await until(() => !alive(Number(fs.readFileSync(pid, "utf8"))), "the end of the command", 7000);
  assert.match(s.results("wait_for")[3].text, /24 days at most/);
});

await run("a child that waits is not finished until it has been woken", {}, async (s) => {
  await s.prompt(agent(script(call("wait_for", { command: "sleep 2; echo ripe" }), { text: "not yet" }, { text: "picked" })), { text: "ok" });
  await until(() => s.notices().length === 1, "the result");
  assert.match(s.notices()[0], /picked/);
  assert.match(s.requests(1).at(-1).last, /The command ended:[^]*ripe/);
});

await run("a child may start a child; its result and cost come up; a third level has no Agent tool", { roles: { boss: "---\ndescription: delegates\ntools: bash, Agent\n---\nDelegate." } }, async (s) => {
  const inner = agent(script({ text: "from below" }), { subagent_type: "boss" });
  await s.prompt(agent(script(inner, { text: "delegated" }, { text: "all in" }), { subagent_type: "boss" }), { text: "ok" });
  await until(() => s.notices().length === 1, "the result");
  assert.match(s.notices()[0], /all in/);
  assert.match(s.requests(1).at(-1).last, /state="done"[^]*from below/);
  assert.deepEqual(s.requests(2)[0].tools, ["bash"]);
  await s.settled(2);
  const { data } = await s.rpc({ type: "get_session_stats" });
  assert.deepEqual([0, 1, 2].map((depth) => s.requests(depth).length), [3, 3, 1]);
  assert.ok(Math.abs(data.cost - 0.07) < 1e-9, `each of seven requests once: ${data.cost}`);
});

const fixed = "---\ndescription: fixed\nmodel: gpt-one\nthinking: low\ntools: bash\n---\nWork.";

await run("Agent refuses what it cannot do, starts nothing, and names the way", {}, async (s) => {
  const ask = (more) => agent(script({ text: "ran" }), { run_in_background: false, ...more });
  await s.prompt(ask({ schedule: "every 1h" }), ask({ isolated: true }), ask({ max_turns: 3 }), ask({ isolated: false, max_turns: 0, schedule: "" }), { text: "ok" });
  await s.settled(1);
  const [schedule, isolated, turns, nothing] = s.results("Agent").map((r) => r.text);
  assert.match(schedule, /No subagent was started[^]*no schedule[^]*wait_for/);
  assert.match(isolated, /No subagent was started[^]*no isolated[^]*short tools list/);
  assert.match(turns, /No subagent was started[^]*no max_turns[^]*mode stop/);
  assert.match(nothing, /state="done"[^]*ran/);
  assert.equal(s.requests(1).length, 1);
});

await run("general-purpose runs on the session's model and level; a role stands in .agents/agents too", { args: ["--approve", "--thinking", "low"], files: { ".agents/agents/shared.md": "---\ndescription: shared\ntools: read\n---\nGo." } }, async (s) => {
  await s.prompt(...["general-purpose", "shared"].map((subagent_type) => agent(script({ text: "ran" }), { subagent_type, run_in_background: false })), { text: "ok" });
  await s.settled(1);
  const [general, shared] = s.results("Agent").map((r) => r.text);
  assert.match(general, /state="done" role="general-purpose" model="scripted\/claude-one" effort="low"/);
  assert.doesNotMatch(general, /None of the role's models/);
  assert.match(shared, /state="done" role="shared"/);
});

await run("the call's model and level win over the role's; a bad model fails the launch", { roles: { fixed } }, async (s) => {
  const launch = (more) => agent(script({ text: "k" }), { subagent_type: "fixed", run_in_background: false, ...more });
  await s.prompt(launch({}), launch({ model: "claude-two:high" }), launch({ model: "claude-two", thinking: "max" }), launch({ model: "claude" }), launch({ model: "gemini" }), { text: "ok" });
  await s.settled(1);
  const [plain, high, max, several, none] = s.results("Agent");
  assert.match(plain.text, /state="done" role="fixed" model="scripted\/gpt-one" effort="low"/);
  assert.match(high.text, /state="done" role="fixed" model="scripted\/claude-two" effort="high"/);
  assert.match(max.text, /has no level max; it runs at xhigh[^]*state="done" role="fixed" model="scripted\/claude-two" effort="xhigh"/);
  assert.ok(several.isError && none.isError);
  assert.deepEqual(s.requests(1).map((r) => `${r.model} ${r.effort}`), ["gpt-one low", "claude-two high", "claude-two xhigh"]);
});

await run("a check runs outside the author's family", {}, async (s) => {
  await s.prompt(
    agent(script({ text: "work" }), { name: "author", model: "gpt-one", run_in_background: false }),
    agent(script({ text: "seen" }), { subagent_type: "reviewer", against: "author", run_in_background: false }),
    agent(script({ text: "seen" }), { subagent_type: "reviewer", run_in_background: false }),
    { text: "ok" },
  );
  await s.settled(1);
  for (const { text } of s.results("Agent")) assert.match(text, /state="done"/);
  assert.deepEqual(s.requests(1).map((r) => r.model), ["gpt-one", "claude-one", "gpt-one"]);
});

await run("without a list of models, a choice that names no provider keeps to the session's", {
  settings: { enabledModels: undefined },
  extensions: { "a-elsewhere.ts": `export default (pi) => pi.registerProvider("elsewhere", { name: "elsewhere", apiKey: "x", baseUrl: "http://127.0.0.1:9", api: "openai-completions", models: ["gemini-x", "claude-opus-5-6"].map((id) => ({ id, name: id, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 9000, maxTokens: 900 })) });` },
}, async (s) => {
  const { models } = (await s.rpc({ type: "get_available_models" })).data;
  assert.equal(models.filter((m) => m.provider === "elsewhere").length, 2);
  const ask = (more) => agent(script({ text: "seen" }), { run_in_background: false, ...more });
  await s.prompt(ask({}), ask({ subagent_type: "reviewer" }), ask({ model: "claude-opus-5-6" }), { text: "ok" });
  await s.settled(1);
  const [worker, reviewer, named] = s.results("Agent").map((r) => r.text);
  assert.match(worker, /None of the role's models is there at scripted, so it runs on this session's model\.[^]*state="done" role="worker" model="scripted\/claude-one"/);
  assert.match(reviewer, /None of the role's models is usable here, so it runs on scripted\/gpt-one[^]*state="done" role="reviewer" model="scripted\/gpt-one"/);
  assert.match(named, /"claude-opus-5-6" is unavailable here\. Available: [^]*elsewhere\/claude-opus-5-6/);
});

await test("a child whose model has left the user's list does not go on", { timeout: 60_000 }, async (t) => {
  let s = Session.start();
  t.after(() => s.child.kill("SIGKILL"));
  await s.prompt(agent(script({ text: "first" }), { name: "kid", model: "gpt-one", run_in_background: false }), { text: "ok" });
  await s.settled(1);
  await s.stop({ keep: true });
  s = Session.start({ dir: s.dir, args: ["--continue"], settings: { enabledModels: ["scripted/claude-one"] } });
  await s.prompt(call("Agent", { description: "x", resume: "kid", prompt: "go on" }), call("steer_subagent", { agent_id: "kid", message: "go on" }), { text: "ok" });
  await s.settled(1);
  for (const tool of ["Agent", "steer_subagent"]) assert.match(s.results(tool)[0].text, /Nothing was sent\. kid ran on scripted\/gpt-one, and this session can no longer use that model\./);
  assert.equal(s.requests(1).length, 1);
  await s.stop();
});

await run("a result names an extension that failed in the child, and a role's list of extensions has no effect", {
  roles: { lists: "---\ndescription: d\nextensions: a.ts, b.ts\n---\nGo." },
  extensions: { "bad.ts": `export default (pi) => pi.on("agent_start", () => { if (process.env.PI_SUBAGENTS_DEPTH) throw new Error("made"); });` },
}, async (s) => {
  s.faulty = true;
  await s.prompt(agent(script({ text: "ran" }), { subagent_type: "lists", run_in_background: false }), { text: "ok" });
  await s.settled(1);
  assert.match(s.results("Agent")[0].text, /^The role's list of extensions has no effect here\.[^]*state="done"[^]*An extension of its session failed once: bad\.ts, agent_start: made/);
});

const mark = (name) => `import * as fs from "node:fs"; export default () => { if (process.env.PI_SUBAGENTS_DEPTH) fs.appendFileSync(process.env.SCRIPT_LOG + ".loaded", ${JSON.stringify(`${name} `)}); };`;

for (const [what, flags, loaded] of [["a child loads what the session's command line names", [], "found named "], ["and nothing else where the session was told not to look", ["--no-extensions", "-e", "../agent/extensions/scripted.ts"], "named "]]) {
  await run(what, { files: { "named.ts": mark("named") }, extensions: { "found.ts": mark("found") }, args: [...flags, "-e", "named.ts"] }, async (s) => {
    fs.mkdirSync(path.join(s.cwd, "below"), { recursive: true });
    await s.prompt(agent(script({ text: "ran" }), { cwd: "below", run_in_background: false }), { text: "ok" });
    await s.settled(1);
    assert.match(s.results("Agent")[0].text, /state="done"/);
    assert.equal(fs.readFileSync(`${s.log}.loaded`, "utf8").trim().split(" ").sort().join(" ") + " ", loaded);
  });
}

await run("a child goes on as it was started: another model, folder or a pair is refused, and the rest is named", {}, async (s) => {
  const go = (more) => call("Agent", { description: "x", resume: "kid", prompt: script({ text: "went on" }), run_in_background: false, ...more });
  await s.prompt(
    agent(script({ text: "first" }), { name: "kid", model: "claude-two", thinking: "low", run_in_background: false }),
    go({ model: "gpt-one" }), go({ model: "gemini" }), go({ cwd: ".." }), go({ pair: true }),
    go({ model: "scripted/claude-two", cwd: ".", subagent_type: "worker", thinking: "low", name: "kid" }),
    go({ subagent_type: "scout", model: "claude-two:high", name: "other" }),
    { text: "ok" },
  );
  await s.settled(1);
  const [, model, none, cwd, pair, same, rest] = s.results("Agent").map((r) => r.text);
  assert.match(model, /Nothing was sent\. kid goes on on scripted\/claude-two, as it was started\. Start a new subagent/);
  assert.match(none, /"gemini" is unavailable here/);
  assert.match(cwd, /Nothing was sent\. kid goes on in \/.*\/work,/);
  assert.match(pair, /Nothing was sent\. kid goes on alone,/);
  assert.match(same, /^<subagent name="kid" state="done"[^]*went on/);
  assert.match(rest, /^kid keeps what it was started with: role worker, level low, name kid\.\n<subagent name="kid" state="done"/);
  assert.deepEqual(s.requests(1).map((r) => `${r.model} ${r.effort}`), Array(3).fill("claude-two low"));
});

await run("a child loads only the listed extensions and those its tools need", {
  config: { extensions: ["extensions/scripted.ts"] },
  extensions: { "extra.ts": `export default (pi) => { pi.registerTool({ name: "extra", label: "e", description: "e", parameters: { type: "object", properties: {} }, async execute() { return { content: [{ type: "text", text: "x" }], details: {} }; } }); };`, "other.ts": `import * as fs from "node:fs"; export default () => { if (process.env.PI_SUBAGENTS_DEPTH) fs.appendFileSync(process.env.SCRIPT_LOG + ".other", "loaded"); };` },
  roles: { user: "---\ndescription: uses extra\ntools: extra, missing\n---\nGo." },
}, async (s) => {
  await s.prompt(agent(script({ text: "k" }), { subagent_type: "user" }), { text: "ok" });
  await until(() => s.notices().length === 1, "the result");
  assert.match(s.notices()[0], /state="done"/);
  assert.deepEqual(s.requests(1)[0].tools, ["extra"]);
  assert.match(s.results("Agent")[0].text, /lacks missing/);
  assert.ok(!fs.existsSync(`${s.log}.other`));
});
