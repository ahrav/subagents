import assert from "node:assert/strict";
import { test } from "node:test";
import { callText, noticeText, resultText, strip } from "../src/view.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
import { activity } from "../src/pass.ts";
import { Session, agent, call, run, script, sleep, until } from "./support/session.mjs";

await run("a pair runs one brief on two families and both answers arrive together", {}, async (s) => {
  await s.prompt(agent(script({ text: "view", delayMs: 200 }), { name: "check", pair: true }), { text: "ok" });
  await until(() => s.notices().length === 1, "the results");
  await sleep(500);
  assert.equal(s.notices().length, 1);
  for (const family of ["anthropic", "openai"]) assert.match(s.notices()[0], new RegExp(`name="check-${family}" state="done"[^\n]*>\nview\n</subagent>`));
  assert.deepEqual(s.requests(1).map((r) => r.model.split("-")[0]).sort(), ["claude", "gpt"]);
});

await run("when one of a pair is stopped, the other's answer still arrives", {}, async (s) => {
  await s.prompt(agent(script({ text: "k" }, { text: "k" }), { name: "check", pair: true }), { text: "ok" });
  await until(() => s.notices().length === 1, "both");
  await s.settled(2);
  await s.prompt(agent(script(call("bash", { command: "[ $PPID ] && if mkdir ../first 2>/dev/null; then sleep 60; fi" }), { text: "quick one" }), { name: "race", pair: true }), { text: "ok" });
  await until(() => s.requests(1).length >= 5, "one of them at its second step");
  await sleep(700);
  assert.equal(s.notices().length, 1, "the quick one waits for its twin");
  const slow = s.requests(1).slice(2).filter((r) => r.last.includes("quick one")).map((r) => r.model);
  const quick = s.requests(1).at(-1).model;
  const name = slow.find((m) => m !== quick).startsWith("gpt") ? "race-openai" : "race-anthropic";
  await s.prompt(call("steer_subagent", { agent_id: name, message: "enough", mode: "stop" }), { text: "ok" });
  await until(() => s.notices().length === 2, "the quick one's answer");
  assert.match(s.notices()[1], /quick one/);
  assert.doesNotMatch(s.notices()[1], /enough/);
  s.ends(s.requests(1).slice(2).find((r) => r.model !== quick).pid);
  s.lost = [`${name} 1`];
});

await run("a twin that goes on before the other is through leaves its answer behind", {}, async (s) => {
  await s.prompt(agent(script(call("bash", { command: "if mkdir ../first 2>/dev/null; then until [ -e go ]; do sleep 0.1; done; fi" }), { text: "a view" }), { name: "race", pair: true }), { text: "ok" });
  await until(() => s.requests(1).length === 3, "one of them at its second step");
  await sleep(700);
  assert.equal(s.notices().length, 0);
  const name = s.requests(1).at(-1).model.startsWith("gpt") ? "race-openai" : "race-anthropic";
  await s.prompt(call("steer_subagent", { agent_id: name, message: script({ text: "a second thought" }) }), { text: "ok" });
  await until(() => s.notices().join("").match(/<subagent /g)?.length === 2, "both answers of that twin");
  for (const text of ["a view", "a second thought"]) assert.match(s.notices().join("\n"), new RegExp(`name="${name}" state="done"[^>]*>\\n${text}\\n`));
  await s.idle();
  await s.prompt(call("bash", { command: "touch go" }), { text: "ok" });
  await until(() => s.notices().join("").match(/<subagent /g)?.length === 3, "the other's answer");
});

await run("a challenge hands one child the other's answer", {}, async (s) => {
  await s.prompt(agent(script({ text: "the bridge holds" }), { name: "a", run_in_background: false }), agent(script({ text: "the bridge falls at 40 t" }), { name: "b", run_in_background: false }), call("Agent", { description: "challenge", resume: "a", against: "b", prompt: "Answer this:", run_in_background: false }), { text: "ok" });
  await s.settled(1);
  assert.match(s.requests(1).at(-1).last, /Answer this:\n\nThe answer of b:\nthe bridge falls at 40 t/);
});

await run("a pair fails to start when only one family is there", { settings: { enabledModels: ["scripted/claude-one", "scripted/claude-two"] } }, async (s) => {
  await s.prompt(agent(script({ text: "k" }), { pair: true }), { text: "ok" });
  await s.settled(1);
  assert.match(s.results("Agent")[0].text, /No model outside the family anthropic/);
  s.fails(1, /^No model outside the family anthropic/);
  assert.equal(s.requests(1).length, 0);
});

await run("a result names the model that gave it when the child changed models", { extensions: { "switch.ts": `export default (pi) => { if (process.env.PI_SUBAGENTS_DEPTH) pi.on("turn_end", async (_e, ctx) => { await pi.setModel(ctx.modelRegistry.find("scripted", "gpt-one")); }); };` } }, async (s) => {
  await s.prompt(agent(script(call("bash", { command: "true" }), { text: "switched" })), { text: "ok" });
  await until(() => s.notices().length === 1, "the result");
  assert.match(s.notices()[0], /model="scripted\/gpt-one"[^]*started on scripted\/claude-one/);
});

await test("a later run of the session still knows on which model a child answered", { timeout: 60_000 }, async (t) => {
  let s = Session.start({ extensions: { "switch.ts": `export default (pi) => { if (process.env.PI_SUBAGENTS_DEPTH) pi.on("turn_end", async (_e, ctx) => { if (ctx.model.id === "claude-one") await pi.setModel(ctx.modelRegistry.find("scripted", "gpt-one")); }); };` } });
  t.after(() => s.child.kill("SIGKILL"));
  await s.prompt(agent(script(call("bash", { command: "true" }), { text: "switched" }), { name: "author", model: "claude-one", run_in_background: false }), { text: "ok" });
  await s.settled(1);
  await s.stop({ keep: true });
  s = Session.start({ dir: s.dir, args: ["--continue"] });
  await s.prompt(call("get_subagent_result", { agent_id: "author" }), agent(script({ text: "seen" }), { subagent_type: "reviewer", against: "author", run_in_background: false }), { text: "ok" });
  await s.settled(1);
  assert.match(s.results("get_subagent_result")[0].text, /model="scripted\/gpt-one"/);
  assert.match(s.results("Agent")[0].text, /state="done" role="reviewer" model="scripted\/claude-one"/);
  await s.stop();
});

const theme = { fg: (_c, t) => t };

const NOW = 1_800_000_000_000;
const paint = { fg: (_c, t) => t, bold: (t) => t };
const kid = (name, state = "running", since = 1000) => ({ name, state, label: "job", model: "p/claude-x", startedAt: NOW - 65_000, pass: { spent: { turns: 3 }, progress: { phase: "tools", since: NOW - since, doing: "bash ls -la" } } });
const look = (state, width = 100, rows = 7) => strip({ children: [], waits: [], ready: 0, session: "idle", awaited: [], key: "", now: NOW, ...state }, width, rows, paint);

test("the strip says when the session waits, for whom, and that it goes on by itself", () => {
  assert.deepEqual(look({}), []);
  assert.match(look({ children: [kid("a")] })[0], /^\S Waiting for a {2}This session goes on by itself when it is done\.$/);
  assert.match(look({ children: [kid("a"), kid("b", "queued")], waits: ["wait-1: x"] })[0], /Waiting for 2 subagents and 1 command {2}.* when one is done/);
  assert.match(look({ children: [kid("a"), kid("b")], session: "running" })[0], /^\S 2 subagents at work$/);
  assert.match(look({ children: [kid("a"), kid("b")], session: "running", awaited: [kid("b")] })[0], /Waiting for b$/);
});

test("after an abort the strip says that results wait for the user", () => {
  assert.match(look({ children: [kid("a")], session: "held" })[0], /a still at work {2}You stopped this session\. Results will come with your next message/);
  assert.match(look({ ready: 2, session: "held" })[0], /^● 2 results ready {2}Your next message brings them in/);
  assert.deepEqual(look({ ready: 2 }), [], "an idle session takes them at once");
});

test("the mark of the strip turns with the time", () => {
  const marks = new Set(Array.from({ length: 20 }, (_, i) => look({ children: [kid("a")], now: NOW + i * 120 })[0][0]));
  assert.equal(marks.size, 10);
});

test("the strip fits its rows and columns, lines up, and counts what it leaves out", () => {
  assert.deepEqual(look({ children: [kid("a"), kid("longer", "running", 40_000), kid("q", "queued")], waits: ["wait-1: x"] }, 70).slice(1), [
    "  a       bash ls -la                                  3 turns · 1m05s",
    "  longer  bash ls -la · 40s                            3 turns · 1m05s",
    "  ◷ wait-1: x",
    "  ○ 1 in line",
  ]);
  const many = look({ children: Array.from({ length: 12 }, (_, i) => kid(`n${i}`)), key: "alt+w" }, 90, 4);
  assert.equal(many.length, 4);
  assert.match(many[0], /alt\+w opens$/);
  assert.match(many[3], /○ 10 more/);
  for (const session of ["idle", "running", "held"]) {
    for (const width of [10, 20, 33, 60, 104, 250]) {
      for (const rows of [1, 4, 7]) {
        const lines = look({ children: [kid("漢字-with-a-very-long-name-that-goes-on", "running", 90_000), kid("b"), kid("c", "queued")], waits: [`wait-1: ${"long ".repeat(60)}`], session, key: "alt+w" }, width, rows);
        assert.ok(lines.length <= rows);
        for (const line of lines) assert.ok(visibleWidth(line) <= width, `${session} ${width}x${rows}: ${JSON.stringify(line)}`);
      }
    }
  }
});

test("a notice shows its first lines until it is expanded", () => {
  const content = `<subagent name="a" state="failed" role="w" model="m" effort="max" minutes="2.0" turns="3">\n${Array.from({ length: 9 }, (_, i) => `l${i}`).join("\n")}\n</subagent>`;
  const options = { expanded: false, keyHint: () => "ctrl+o to expand" };
  assert.equal(noticeText(content, options, theme), "● a failed, 2.0 min\nl0\nl1\nl2\nl3\nl4\n4 more lines, ctrl+o to expand");
  assert.ok(noticeText(content, { ...options, expanded: true }, theme).endsWith("l8"));
});

test("calls name who and what for; results leave out what is meant for the model", () => {
  const t = { fg: (_c, v) => v, bold: (v) => v };
  const call = (tool, args, expanded = false) => callText(tool, { args, expanded }, t);
  assert.equal(call("Agent", { name: "fix", description: "Fix it", prompt: "all\nof it" }), "fix Fix it");
  assert.equal(call("Agent", { subagent_type: "judge", description: "Judge", prompt: "all\nof it", pair: true }, true), "judge Judge on two model families\nall\nof it");
  assert.equal(call("steer_subagent", { agent_id: "fix", message: "look\nleft" }), "tell fix look ⏎ left");
  assert.equal(call("wait_for", { command: "make", every: 90 }), "wait for make every 1m30s");
  assert.equal(call("Agent", {}), "worker", "arguments that have not arrived yet");
  const back = { expanded: false, isError: false, keyHint: () => "ctrl+o to expand" };
  assert.equal(resultText("fix has started (worker, m, high).\nThe result will arrive as a message.\nA note.", back, t), "fix has started (worker, m, high).\nA note.");
  assert.equal(resultText("wait-1 is running. You will be woken.", back, t), "");
});

test("a child that thinks says so, with the last thing it did", () => {
  assert.equal(activity({ phase: "tools", doing: "bash make" }), "bash make");
  assert.equal(activity({ phase: "model", doing: "bash make" }), "thinking, after bash make");
  assert.equal(activity({ phase: "model", doing: "" }), "thinking");
  assert.equal(activity(undefined), "starting");
});
