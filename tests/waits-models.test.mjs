import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { Session, agent, call, script, sleep, until } from "./support/session.mjs";

async function run(name, options, body) {
  await test(name, { timeout: 90_000 }, async () => {
    const s = Session.start(options);
    try {
      await body(s);
    } catch (error) {
      error.message += `\nnotices: ${JSON.stringify(s.notices()).slice(0, 2500)}\nstderr: ${s.stderr.slice(-1500)}`;
      throw error;
    } finally {
      await s.stop();
    }
  });
}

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
  assert.ok(s.requests(1).at(-1).last.includes("ripe"));
});

await run("a child may start a child; its result and cost come up; a third level has no Agent tool", { roles: { boss: "---\ndescription: delegates\ntools: bash, Agent\n---\nDelegate." } }, async (s) => {
  const inner = agent(script({ text: "from below" }), { subagent_type: "boss" });
  await s.prompt(agent(script(inner, { text: "delegated" }, { text: "all in" }), { subagent_type: "boss" }), { text: "ok" });
  await until(() => s.notices().length === 1, "the result");
  assert.match(s.notices()[0], /all in/);
  assert.ok(s.requests(1).at(-1).last.includes("from below"));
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
