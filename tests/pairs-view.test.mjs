import assert from "node:assert/strict";
import { test } from "node:test";
import { noticeText, widgetRows } from "../src/view.ts";
import { Session, agent, call, script, sleep, until } from "./support/session.mjs";

async function run(name, options, body) {
  await test(name, { timeout: 90_000 }, async () => {
    const s = Session.start(options);
    try {
      await body(s);
    } catch (error) {
      error.message += `\ntools: ${JSON.stringify(s.results("Agent")).slice(0, 1500)}\nnotices: ${JSON.stringify(s.notices()).slice(0, 2500)}\nstderr: ${s.stderr.slice(-1500)}`;
      throw error;
    } finally {
      await s.stop();
    }
  });
}

await run("a pair runs one brief on two families and both answers arrive together", {}, async (s) => {
  await s.prompt(agent(script({ text: "view", delayMs: 200 }), { name: "check", pair: true }), { text: "ok" });
  await until(() => s.notices().length === 1, "the results");
  await sleep(500);
  assert.equal(s.notices().length, 1);
  assert.match(s.notices()[0], /name="check-(anthropic|openai)"[^]*name="check-(anthropic|openai)"/);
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
  assert.equal(s.requests(1).length, 0);
});

await run("a result names the model that gave it when the child changed models", { extensions: { "switch.ts": `export default (pi) => { if (process.env.PI_SUBAGENTS_DEPTH) pi.on("turn_end", async (_e, ctx) => { await pi.setModel(ctx.modelRegistry.find("scripted", "gpt-one")); }); };` } }, async (s) => {
  await s.prompt(agent(script(call("bash", { command: "true" }), { text: "switched" })), { text: "ok" });
  await until(() => s.notices().length === 1, "the result");
  assert.match(s.notices()[0], /model="scripted\/gpt-one"[^]*started on scripted\/claude-one/);
});

const theme = { fg: (_c, t) => t };

test("the widget lists running children, the line, and waits, and says how many it leaves out", () => {
  const child = (name, state) => ({ name, state, label: "job", model: "p/claude-x", startedAt: Date.now() - 65_000, pass: { progress: { phase: "tools", doing: "bash ls" } } });
  assert.deepEqual(widgetRows([child("b", "queued"), child("a", "running"), child("c", "done")], ["wait-1: x"], theme), ["● a 1m claude-x bash ls", "○ b in line", "◷ wait-1: x"]);
  const many = widgetRows(Array.from({ length: 12 }, (_, i) => child(`n${i}`, "running")), [], theme);
  assert.equal(many.length, 8);
  assert.match(many[7], /and 5 more/);
});

test("a notice shows its first lines until it is expanded", () => {
  const content = `<subagent name="a" state="failed" role="w" model="m" effort="max" minutes="2.0" turns="3">\n${Array.from({ length: 9 }, (_, i) => `l${i}`).join("\n")}\n</subagent>`;
  const options = { expanded: false, keyHint: () => "ctrl+o to expand" };
  assert.equal(noticeText(content, options, theme), "● a failed, 2.0 min\nl0\nl1\nl2\nl3\nl4\n4 more lines, ctrl+o to expand");
  assert.ok(noticeText(content, { ...options, expanded: true }, theme).endsWith("l8"));
});
