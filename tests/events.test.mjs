import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { Session, agent, call, run, script, sleep, until } from "./support/session.mjs";

const PARTNER = (dir) => `import * as fs from "node:fs";
export default (pi) => {
  if (process.env.PI_SUBAGENTS_DEPTH) return;
  let started = false;
  pi.on("session_start", () => void (started = true));
  pi.events.on("subagents:roles", (dirs) => {
    dirs.push(${JSON.stringify(dir)});
    fs.appendFileSync(process.env.SCRIPT_LOG + ".lookups", JSON.stringify({ at: Date.now(), started, id: dirs.ctx?.sessionManager.getSessionId(), all: Object.values(dirs) }) + "\\n");
  });
  pi.events.on("subagents:ended", (ended) => fs.appendFileSync(process.env.SCRIPT_LOG + ".ended", JSON.stringify(ended) + "\\n"));
  for (const name of ["begun", "told"]) pi.events.on("subagents:" + name, (event) => {
    const log = process.env.SCRIPT_LOG;
    const asked = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\\n").filter((l) => l.includes('"depth":1')).length : 0;
    fs.appendFileSync(log + ".said", JSON.stringify({ is: name, asked, event }) + "\\n");
  });
  const mark = (name) => fs.writeFileSync(process.env.SCRIPT_LOG + name, String(Date.now()));
  pi.on("session_shutdown", (event) => event.reason === "reload" && (mark(".gone"), new Promise((resolve) => setTimeout(resolve, 2500))));
  pi.on("session_start", (event) => void (event.reason === "reload" && mark(".back")));
  pi.registerCommand("again", { description: "reload", handler: async (_args, ctx) => { await ctx.reload(); } });
};`;

test("another extension brings a role and hears of every end, also of one during a reload", { timeout: 60_000 }, async () => {
  const roles = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "subagents-roles-"));
  fs.writeFileSync(path.join(roles, "lane.md"), "---\nname: lane\ndescription: one lane\ntools: bash\nthinking: high\n---\nDo it.");
  const s = Session.start({ extensions: { "partner.ts": PARTNER(roles) } });
  const ended = () => (fs.existsSync(`${s.log}.ended`) ? fs.readFileSync(`${s.log}.ended`, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  try {
    await s.prompt(agent(script({ text: "one" }), { subagent_type: "lane", name: "first" }), { text: "ok" });
    await until(() => s.notices().length === 1, "the first result");
    await s.settled(2);
    const [one] = ended();
    assert.deepEqual([one.name, one.role, one.state, one.model, one.effort, one.pass, one.turns, one.cost], ["first", "lane", "done", "scripted/claude-one", "high", 1, 1, 0.01]);
    assert.ok(one.durationMs > 0 && fs.existsSync(one.sessionFile));

    await s.prompt(agent(script(call("bash", { command: `until [ -e ${s.log}.gone ]; do sleep 0.1; done` }), { text: "two" }), { subagent_type: "lane", name: "second" }), { text: "ok" });
    await until(() => s.requests(1).length === 2, "the second child's request");
    await s.settled(3);
    await s.rpc({ type: "prompt", message: "/again" });
    await until(() => ended().length === 2, "the second end");
    assert.deepEqual([ended()[1].name, ended()[1].state], ["second", "done"]);
    await until(() => s.notices().length === 2, "the second result");
    await sleep(200);
    const { sessionFile: file, sessionId } = (await s.rpc({ type: "get_state" })).data;
    const entries = fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(entries.filter((e) => e.type === "usage").length, 2);
    const { state, endedAt } = entries.findLast((e) => e.customType === "subagents").data;
    const [gone, back] = [".gone", ".back"].map((name) => Number(fs.readFileSync(s.log + name, "utf8")));
    assert.equal(state, "done");
    assert.ok(gone < endedAt && endedAt < back, `the end at ${endedAt} falls into the reload from ${gone} to ${back}`);
    const lookups = fs.readFileSync(`${s.log}.lookups`, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    for (const { id, all } of lookups) assert.deepEqual([id, all], [sessionId, [roles]], "each lookup names the session that asks, and holds directories alone");
    for (const part of [lookups.filter((l) => l.at < gone), lookups.filter((l) => l.at > gone)]) assert.equal(part[0]?.started, false, "the first one comes ahead of the listener's own start");
    await s.stop();
  } finally {
    s.child.kill("SIGKILL");
    fs.rmSync(roles, { recursive: true, force: true });
  }
});

const LOOK = `import * as fs from "node:fs"; export default (pi) => pi.on("agent_start", () => { if (process.env.PI_SUBAGENTS_DEPTH) fs.appendFileSync(process.env.SCRIPT_LOG + ".parents", process.env.PI_SUBAGENT_PARENT_SESSION + "\\n"); });`;

await run("another extension hears of each pass before it starts, and results and notices name their children by id", { config: { maxConcurrent: 1 }, extensions: { "partner.ts": PARTNER("/none"), "look.ts": LOOK } }, async (s) => {
  s.lost = ["never 1"];
  const said = () => fs.readFileSync(`${s.log}.said`, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const ended = () => fs.readFileSync(`${s.log}.ended`, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  /** In the order of the calls. Their ends come in the order in which they are through. */
  const ends = (tool) => s.records.filter((r) => r.type === "tool_execution_end" && r.toolName === tool).sort((a, b) => (a.toolCallId < b.toolCallId ? -1 : 1));
  const told = (tool) => ends(tool).map((r) => r.result.details);
  const noticed = () => s.records.flatMap((r) => (r.type === "message_end" && r.message.customType === "subagents-notice" ? [r.message] : r.type === "entry_appended" && r.entry?.customType === "subagents-notice" ? [r.entry] : [])).flatMap((m) => m.details.children);
  const steer = (agent_id, message, mode) => ({ name: "steer_subagent", arguments: { agent_id, message, ...(mode ? { mode } : {}) } });
  const brief = script(call("bash", { command: "until [ -e go ]; do sleep 0.1; done" }), { text: "one" });

  await s.prompt({ tools: [["kid", brief], ["next", script({ text: "two" })], ["never", script({ text: "no" })]].map(([name, prompt]) => ({ name: "Agent", arguments: { description: `the ${name}`, prompt, name, thinking: "low" } })) }, { text: "ok" });
  await until(() => s.requests(1).length === 1, "the first child's request");
  await s.prompt({ tools: [steer("kid", "look left"), steer("next", "and right"), steer("never", "not needed", "stop"), { name: "get_subagent_result", arguments: {} }] }, { text: "ok" });
  await until(() => ends("steer_subagent").length === 3 && ends("get_subagent_result").length === 1, "the answers");
  const [kid, next, never] = told("Agent").map((d) => d.children[0]);
  assert.deepEqual([kid, next, never].map((c) => [c.name, c.state, c.pass]), [["kid", "running", 1], ["next", "queued", 1], ["never", "queued", 1]]);
  assert.deepEqual(told("steer_subagent").map((d) => [d.children[0].id, d.children[0].state, d.became]), [[kid.id, "running", "read"], [next.id, "queued", "brief"], [never.id, "stopped", "stopped"]]);
  assert.deepEqual(told("get_subagent_result")[0].children.map((c) => c.id), [kid.id, next.id, never.id]);
  assert.deepEqual([ended()[0].id, ended()[0].state, ended()[0].pass], [never.id, "stopped", 1], "a child that ended in line");
  fs.writeFileSync(path.join(s.cwd, "go"), "");
  await until(() => noticed().length === 2, "both results");
  assert.deepEqual(noticed(), [{ ...kid, state: "done" }, { ...next, state: "done" }]);

  const more = script({ text: "three" });
  await s.prompt(call("steer_subagent", { agent_id: "kid", message: more }), { text: "ok" });
  await until(() => noticed().length === 3, "the second pass");
  assert.deepEqual([told("steer_subagent").at(-1).became, noticed()[2]], ["resumed", { ...kid, state: "done", pass: 2 }]);
  await s.idle();
  const words = script({ text: "vier – 4" });
  await s.rpc({ type: "prompt", message: `/subagents tell kid ${words}` });
  await until(() => noticed().length === 4, "the third pass");

  const parent = (await s.rpc({ type: "get_state" })).data;
  const dir = path.join(path.dirname(parent.sessionFile), parent.sessionId);
  const file = path.join(dir, fs.readdirSync(dir).find((f) => f.endsWith(`_${kid.id}.jsonl`)));
  const calls = [...ends("Agent"), ends("steer_subagent").at(-1)].map((r) => r.toolCallId);
  const begun = said().filter((e) => e.is === "begun");
  const about = { role: "worker", model: "scripted/claude-one", effort: "low", cwd: fs.realpathSync(s.cwd), dir };
  assert.deepEqual(begun.slice(0, 3).map((e) => e.asked), [0, 0, 0], "ahead of the first request");
  assert.deepEqual(begun[0].event, { ...about, id: kid.id, name: "kid", label: "the kid", pass: 1, task: brief, call: calls[0] });
  assert.deepEqual(begun.slice(1, 3).map((e) => [e.event.id, e.event.call]), [[next.id, calls[1]], [never.id, calls[2]]]);
  assert.deepEqual(begun[3], { is: "begun", asked: 3, event: { ...about, id: kid.id, name: "kid", label: "the kid", sessionFile: file, pass: 2, task: more, call: calls[3] } });
  assert.deepEqual([begun.length, begun[4].event.pass, begun[4].event.task, "call" in begun[4].event], [5, 3, words, false], "the user's own message");
  assert.deepEqual(said().filter((e) => e.is === "told").map((e) => e.event), [{ id: kid.id, became: "resumed", bytes: Buffer.byteLength(words) }]);
  assert.deepEqual([...new Set(fs.readFileSync(`${s.log}.parents`, "utf8").trim().split("\n"))], [parent.sessionId]);
});
