import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { Session, agent, call, run, script, sleep, until } from "./support/session.mjs";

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
  const flag = path.join(s.dir, "flag");
  const wait = (args) => ({ name: "wait_for", arguments: args });
  await s.prompt({ tools: [wait({ command: `cat ${flag}`, label: "check", every: 5 }), wait({ command: `ls ${s.dir} | wc -l`, label: "watch", every: 5, until: "change" }), wait({ command: "sleep 60", label: "limit", minutes: 0.02 })] }, { text: "waiting" });
  await until(() => s.notices().some((n) => n.includes('label="limit"')), "the limit");
  assert.equal(s.notices().length, 1);
  assert.match(s.notices()[0], /time limit of 0\.02/);
  fs.writeFileSync(flag, "ready");
  await until(() => s.notices().join("").match(/<wait /g)?.length === 3, "both others");
  assert.match(s.notices().join("\n"), /label="check"[^]*?succeeded at run 2:[^]*?ready/);
  assert.match(s.notices().join("\n"), /label="watch"[^]*?changed at run 2/);
});

await run("a wait passes the guards of bash and can be cancelled", { extensions: { "guard.ts": `export default (pi) => pi.on("tool_call", (e) => e.toolName === "bash" && e.input.command.includes("forbidden") ? { block: true, reason: "guard says no" } : undefined);` } }, async (s) => {
  await s.prompt({ tools: [{ name: "wait_for", arguments: { command: "echo forbidden" } }, { name: "wait_for", arguments: { command: "sleep 30" } }] }, call("wait_for", { cancel: "wait-2" }), { text: "ok" });
  await until(() => s.notices().length === 1, "the refusal");
  assert.match(s.notices()[0], /failed:[^]*guard says no/);
  await until(() => s.results("wait_for").length === 3, "the cancellation");
  assert.match(s.results("wait_for")[2].text, /wait-2 is cancelled/);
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
  const { data } = await s.rpc({ type: "get_session_stats" });
  await s.settled(2);
  assert.ok(data.cost >= 0.06 - 1e-9, `two parent calls, three child calls, one grandchild call: ${data.cost}`);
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
  const launch = (more) => ({ name: "Agent", arguments: { description: "x", prompt: script({ text: "k" }), subagent_type: "fixed", ...more } });
  await s.prompt({ tools: [launch({}), launch({ model: "claude-two:high" }), launch({ model: "claude-two", thinking: "max" }), launch({ model: "claude" }), launch({ model: "gemini" })] }, { text: "ok" });
  await until(() => s.notices().join("").match(/<subagent /g)?.length === 3, "three results");
  const told = s.results("Agent").map((r) => r.text);
  assert.ok(told.some((t) => /gpt-one, low/.test(t)) && told.some((t) => /claude-two, high/.test(t)));
  assert.ok(told.some((t) => /claude-two, xhigh[^]*has no level max; it runs at xhigh/.test(t)), told.join("\n"));
  assert.equal(s.results("Agent").filter((r) => r.isError).length, 2);
  assert.deepEqual(s.requests(1).map((r) => `${r.model} ${r.effort}`).sort(), ["claude-two high", "claude-two xhigh", "gpt-one low"]);
});

await run("a check runs outside the author's family", {}, async (s) => {
  await s.prompt(
    agent(script({ text: "work" }), { name: "author", model: "gpt-one", run_in_background: false }),
    agent(script({ text: "seen" }), { subagent_type: "reviewer", against: "author", run_in_background: false }),
    agent(script({ text: "seen" }), { subagent_type: "reviewer", run_in_background: false }),
    { text: "ok" },
  );
  await s.settled(1);
  assert.deepEqual(s.requests(1).map((r) => r.model), ["gpt-one", "claude-one", "gpt-one"]);
});

await run("without a list of models, a second family that nobody names is one of the session's own provider", {
  settings: { enabledModels: undefined },
  extensions: { "a-elsewhere.ts": `export default (pi) => pi.registerProvider("elsewhere", { name: "elsewhere", apiKey: "x", baseUrl: "http://127.0.0.1:9", api: "openai-completions", models: [{ id: "gemini-x", name: "gemini-x", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 9000, maxTokens: 900 }] });` },
}, async (s) => {
  const { models } = (await s.rpc({ type: "get_available_models" })).data;
  assert.ok(models.some((m) => m.provider === "elsewhere"));
  await s.prompt(agent(script({ text: "seen" }), { subagent_type: "reviewer", run_in_background: false }), { text: "ok" });
  await s.settled(1);
  assert.match(s.results("Agent")[0].text, /None of the role's models is usable here, so it runs on scripted\/gpt-one[^]*state="done" role="reviewer" model="scripted\/gpt-one"/);
});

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
  assert.deepEqual(s.requests(1)[0].tools, ["extra"]);
  assert.match(s.results("Agent")[0].text, /lacks missing/);
  assert.ok(!fs.existsSync(`${s.log}.other`));
});
