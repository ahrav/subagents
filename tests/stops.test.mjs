import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { stopWords } from "../src/stops.ts";
import { Session, agent, call, run, script, sleep, until } from "./support/session.mjs";

const STOP = "Provider stopped with: content_filtered";
/** Holds a session behind a stop, as an extension that guards stops does: it takes each message, and it aborts each run that starts all the same. */
const GUARD = `export default (pi) => {
  const held = (ctx) => ctx.sessionManager.getBranch().filter((e) => e.type === "message" && e.message.role === "assistant" && e.message.stopReason !== "aborted").at(-1)?.message.stopReason === "error";
  pi.on("input", (_e, ctx) => (held(ctx) ? { action: "handled" } : undefined));
  for (const name of ["agent_start", "turn_start"]) pi.on(name, (_e, ctx) => void (held(ctx) && ctx.abort()));
};`;
const guarded = { extensions: { "guard.ts": GUARD }, roles: { lead: "---\ndescription: delegates\ntools: bash, Agent\n---\nDelegate." } };
/** Sends a child's request again behind a stop, as an extension that moves to the next model does. */
const AGAIN = `export default (pi) => pi.on("agent_before_settle", (e, ctx) => process.env.PI_SUBAGENTS_DEPTH && ctx.sessionManager.getBranch().at(-1)?.message?.errorMessage?.includes("content_filtered") ? { entries: [...e.entries, { type: "custom_message", customType: "again", content: "again", display: false }], continue: true } : undefined);`;
/** A child that a made stop ends at once. */
const stopped = script({ error: STOP });
const now = { run_in_background: false };

test("a provider's stop is told from an ordinary fault", () => {
  const error = (errorMessage, rawStopReason) => ({ stopReason: "error", errorMessage, rawStopReason });
  for (const text of [STOP, "Provider finish_reason: content_filter", "Provider stopped with: a_new_reason", "Response incomplete: content_filter", "Validation error: Output blocked by content filtering policy", "rate limit; stop_reason: MODEL____ARMOR", "The model refused to complete the request", "boom [Stopped by the provider for the request's content]"])
    assert.equal(stopWords(error(text)), text);
  assert.equal(stopWords(error("an explanation", "refusal")), "an explanation");
  assert.equal(stopWords(error("", "refusal")), "it ended with the stop reason refusal");
  for (const text of ["boom", "429 rate limit", "connect ECONNREFUSED 127.0.0.1:9", "NGHTTP2_REFUSED_STREAM", "Provider finish_reason: network_error", "Provider stopped with: malformed_function_call", "Request ended without a stop reason", "Validation error: field names are case-sensitive", undefined])
    assert.equal(stopWords(error(text, "end_turn")), undefined, text);
  assert.equal(stopWords({ stopReason: "stop", errorMessage: STOP }), undefined);
  assert.equal(stopWords({ stopReason: "aborted", errorMessage: "This operation was aborted" }), undefined);
});

await run("a stop stays the reason where a waiting message or a grandchild wakes the child behind it", guarded, async (s) => {
  s.lost = ["told 1", "parent 1"];
  const slow = script({ error: STOP, delayMs: 4000 });
  await s.prompt({ tools: [
    { name: "Agent", arguments: { description: "c", prompt: slow, name: "told" } },
    { name: "Agent", arguments: { description: "c", prompt: script(agent(script({ text: "late", delayMs: 1500 })), { error: STOP }), name: "parent", subagent_type: "lead" } },
  ] }, { text: "ok" });
  await until(() => s.requests(1).length >= 2, "the first requests");
  await s.prompt(call("steer_subagent", { agent_id: "told", message: "one more thing" }), { text: "ok" });
  await until(() => s.results("steer_subagent").length === 1, "the message");
  assert.match(s.results("steer_subagent")[0].text, /reads the message at its next step/);
  await until(() => s.notices().join("").match(/<subagent /g)?.length === 2, "both results");
  const said = s.notices().join("\n");
  for (const name of ["told", "parent"]) assert.match(said, new RegExp(`name="${name}" state="failed"[^>]*>\\nIt failed: ${STOP}\\.`));
  assert.doesNotMatch(said, /aborted/);
  assert.equal(s.requests(2).length, 1, "the grandchild ran");
});

await run("behind a stop the result asks for no message, and a message that is taken leaves the words of the stop", guarded, async (s) => {
  s.lost = ["kid 1", "kid 2", "other 1"];
  await s.prompt(agent(stopped, { name: "kid", ...now }), call("steer_subagent", { agent_id: "kid", message: "go on" }), call("get_subagent_result", { agent_id: "kid", wait: true }), agent(script({ error: "boom" }), { name: "other", ...now }), { text: "ok" });
  await s.settled(1, 40_000);
  const [first, other] = s.results("Agent").map((r) => r.text);
  const after = s.results("get_subagent_result")[0].text;
  assert.match(first, new RegExp(`It failed: ${STOP}\\.\\n`));
  assert.match(after, new RegExp(`It failed: ${STOP}\\. After that: an extension of its session took the message, and no request went out\\.\\n`));
  for (const text of [first, after]) assert.doesNotMatch(text, /continues its session/);
  assert.match(other, /It failed: boom\. A message to it continues its session\./);
  const file = fs.readFileSync((await s.rpc({ type: "get_state" })).data.sessionFile, "utf8");
  const last = file.split("\n").filter((l) => l.includes('"customType":"subagents"') && l.includes('"name":"kid"')).map((l) => JSON.parse(l).data).at(-1);
  assert.equal(last.stop, STOP);
  assert.match(last.error, /content_filtered[^]*took the message/);
});

await run("a brief that a stop has ended does not go out again under any name, role or way", {}, async (s) => {
  s.lost = ["kid 1"];
  const other = script({ text: "fine" }, { text: "fine too" });
  await s.prompt(
    agent(stopped, { name: "kid", ...now }),
    agent(stopped, { name: "kid", ...now }),
    agent(` ${stopped}\n`, { name: "another", subagent_type: "scout", model: "gpt-one", ...now }),
    agent(stopped, { pair: true, ...now }),
    agent(other, { name: "good", ...now }),
    agent(stopped, { resume: "good", ...now }),
    call("steer_subagent", { agent_id: "good", message: stopped }),
    { text: "ok" },
  );
  await s.settled(1, 40_000);
  const results = s.results("Agent");
  for (const { text, isError } of [results[1], results[2], results[3], results[5], ...s.results("steer_subagent")]) {
    assert.ok(isError);
    assert.match(text, /Nothing went out: the provider stopped this same brief in "kid" \(Provider stopped with: content_filtered\)/);
  }
  assert.match(results[4].text, /state="done"/);
  assert.equal(s.requests(1).length, 2, "one request for the stopped brief and one for the other");
  s.fails(5, /^Nothing went out/);
});

await run("a child that starts children does not send what was stopped above it", { roles: guarded.roles }, async (s) => {
  s.lost = ["kid 1"];
  const fine = script({ text: "fine" });
  await s.prompt(agent(stopped, { name: "kid", ...now }), agent(script(agent(stopped, now), agent(fine, now), { text: "told" }), { subagent_type: "lead", ...now }), { text: "ok" });
  await s.settled(1, 40_000);
  assert.match(s.requests(1).at(-2).last, /Nothing went out: the provider stopped this same brief in "kid"/);
  assert.match(s.requests(1).at(-1).last, /state="done"[^]*fine/);
  assert.equal(s.requests(2).length, 1, "the other brief alone");
  s.fails(1, /^Nothing went out/);
});

await run("a brief goes out again behind an ordinary fault, and behind a stop that an answer followed", { extensions: { "again.ts": AGAIN } }, async (s) => {
  s.lost = ["worker-3 1", "worker-4 1"];
  const fault = script({ error: "boom" });
  const cured = script({ error: STOP, times: 1 }, { text: "answered" });
  await s.prompt(agent(cured, now), agent(cured, now), agent(fault, now), agent(fault, now), { text: "ok" });
  await s.settled(1, 40_000);
  const results = s.results("Agent").map((r) => r.text);
  for (const text of results.slice(0, 2)) assert.match(text, /state="done"[^]*answered/);
  for (const text of results.slice(2)) assert.match(text, /It failed: boom/);
});

/** Holds the session still behind each message to a child, so that pi's word on the message and what came of it arrive in one piece. */
const STILL = `import { Socket } from "node:net"; export default () => {
  if (process.env.PI_SUBAGENTS_DEPTH) return;
  const { write } = Socket.prototype;
  Socket.prototype.write = function (data, ...rest) {
    const done = write.call(this, data, ...rest);
    if (String(data).includes('"streamingBehavior":"steer"')) for (const end = Date.now() + 1500; Date.now() < end; );
    return done;
  };
};`;

await run("a message counts for a stop that arrives together with pi's word on it", { extensions: { "still.ts": STILL } }, async (s) => {
  s.lost = ["at-work 1"];
  const told = script({ error: "Provider stopped with: a_new_reason" });
  await s.prompt(
    agent(script(call("bash", { command: "until [ -e go ]; do sleep 0.05; done; sleep 0.3" }), { text: "answered" }), { name: "at-work" }),
    call("bash", { command: "until grep -q '\"depth\":1' \"$SCRIPT_LOG\"; do sleep 0.05; done; sleep 0.5; touch go" }),
    call("steer_subagent", { agent_id: "at-work", message: told }),
    call("get_subagent_result", { agent_id: "at-work", wait: true }),
    agent(told, { name: "newer", ...now }),
    { text: "ok" },
  );
  await s.settled(1, 60_000);
  assert.match(s.results("steer_subagent")[0].text, /reads the message at its next step/);
  assert.match(s.results("get_subagent_result")[0].text, /It failed: Provider stopped with: a_new_reason/);
  assert.match(s.results("Agent")[1].text, /stopped this same brief in "at-work"/);
  s.fails(1, /stopped this same brief/);
});

/** Holds a message back on its way until the child's first request is out, and that request until the message is on its way. */
const LATE = `import * as fs from "node:fs"; import { Socket } from "node:net"; export default (pi) => {
  const on = (file, then) => { const look = setInterval(() => { if (fs.existsSync(file) && fs.readFileSync(file, "utf8").includes('"depth":1')) { clearInterval(look); then(); } }, 20); };
  const sent = process.env.SCRIPT_LOG + ".sent";
  if (process.env.PI_SUBAGENTS_DEPTH) return pi.on("before_agent_start", () => { fs.writeFileSync("up", ""); return new Promise((resolve) => on(sent, () => resolve(undefined))); });
  const { write } = Socket.prototype;
  Socket.prototype.write = function (data, ...rest) {
    if (!String(data).includes('"streamingBehavior":"steer"')) return write.call(this, data, ...rest);
    fs.writeFileSync(sent, '"depth":1');
    on(process.env.SCRIPT_LOG, () => write.call(this, data, ...rest));
    return true;
  };
};`;

await run("a child that reads its brief has not read the message behind it", { extensions: { "late.ts": LATE } }, async (s) => {
  s.lost = ["early 1"];
  const told = script({ error: "Provider stopped with: a_new_reason" });
  await s.prompt(
    agent(script({ ...call("bash", { command: "until [ -e go ]; do sleep 0.05; done" }), delayMs: 1500 }, { text: "answered" }), { name: "early" }),
    call("bash", { command: "until [ -e up ]; do sleep 0.05; done" }),
    call("steer_subagent", { agent_id: "early", message: told }),
    call("bash", { command: "until grep -q '\"depth\":1' \"$SCRIPT_LOG\"; do sleep 0.05; done; sleep 2.5; touch go" }),
    call("get_subagent_result", { agent_id: "early", wait: true }),
    agent(told, { name: "again", ...now }),
    { text: "ok" },
  );
  await s.settled(1, 60_000);
  assert.match(s.results("get_subagent_result")[0].text, /turns="2"[^]*It failed: Provider stopped with: a_new_reason/);
  assert.match(s.results("Agent")[1].text, /stopped this same brief in "early"/);
  s.fails(1, /stopped this same brief/);
});

await run("a stopped message bars that message and not the brief that was answered before it", guarded, async (s) => {
  s.lost = ["kid 2", "kid 3", "at-work 1"];
  const brief = script({ text: "answered" });
  const slow = script(call("bash", { command: "sleep 3" }), { text: "answered" });
  const told = script({ error: "Provider stopped with: a_new_reason" });
  await s.prompt(
    agent(brief, { name: "kid", ...now }),
    agent(stopped, { resume: "kid", ...now }),
    call("steer_subagent", { agent_id: "kid", message: "go on" }),
    call("get_subagent_result", { agent_id: "kid", wait: true }),
    agent(brief, { name: "same", ...now }),
    agent(stopped, { name: "new", ...now }),
    call("steer_subagent", { agent_id: "same", message: "go on" }),
    agent(slow, { name: "at-work" }),
    call("bash", { command: "sleep 1.5" }),
    call("steer_subagent", { agent_id: "at-work", message: stopped }),
    call("steer_subagent", { agent_id: "at-work", message: told }),
    call("get_subagent_result", { agent_id: "at-work", wait: true }),
    agent(told, { name: "newer", ...now }),
    { text: "ok" },
  );
  await s.settled(1, 60_000);
  const [first, message, same, fresh, , newer] = s.results("Agent");
  const [, good, barred, read] = s.results("steer_subagent");
  assert.match(first.text, /state="done"/);
  assert.match(message.text, /It failed: Provider stopped with: content_filtered/);
  assert.match(same.text, /state="done"/, "the brief was answered");
  assert.match(fresh.text, /stopped this same brief in "kid"/);
  assert.match(good.text, /goes on in its session/, "nobody stopped this message");
  assert.match(barred.text, /stopped this same brief in "kid"/, "a child at work does not get it either");
  assert.match(read.text, /reads the message at its next step/);
  assert.match(s.results("get_subagent_result")[1].text, /It failed: Provider stopped with: a_new_reason/);
  assert.match(newer.text, /stopped this same brief in "at-work"/);
  s.fails(3, /^Nothing went out/);
});

await run("a message that was answered bars nobody behind a later stop, and one that no answer followed does", guarded, async (s) => {
  s.lost = ["kid 2", "at-work 1", "asked-early 1"];
  const step = call("bash", { command: "true" });
  const other = script({ text: "fine" }, { text: "went on" }, { text: "went on again" });
  const waits = (agent_id) => call("get_subagent_result", { agent_id, wait: true });
  const tell = (agent_id, message) => call("steer_subagent", { agent_id, message });
  await s.prompt(
    agent(script({ text: "answered" }, step, { error: STOP }), { name: "kid", ...now }),
    tell("kid", "Please go on."),
    waits("kid"),
    agent(script(call("bash", { command: "sleep 3" }), step, { error: STOP }), { name: "at-work" }),
    call("bash", { command: "sleep 1.5" }),
    tell("at-work", "How far are you?"),
    waits("at-work"),
    agent(script({ ...step, delayMs: 3000 }, { error: STOP }), { name: "asked-early" }),
    call("bash", { command: "sleep 1.5" }),
    tell("asked-early", "One thing more."),
    waits("asked-early"),
    agent(other, { name: "other", ...now }),
    tell("other", "Please go on."),
    waits("other"),
    tell("other", "How far are you?"),
    waits("other"),
    tell("other", "One thing more."),
    { text: "ok" },
  );
  await s.settled(1, 60_000);
  const results = s.results("get_subagent_result").map((r) => r.text);
  for (const text of results.slice(0, 3)) assert.match(text, /It failed: Provider stopped with: content_filtered/);
  assert.match(results[3], /state="done"[^]*went on/);
  assert.match(results[4], /state="done"[^]*went on again/);
  const told = s.results("steer_subagent").map((r) => r.text);
  for (const text of told.slice(1, 3)) assert.match(text, /reads the message at its next step/);
  assert.match(told[5], /stopped this same brief in "asked-early"/);
  s.fails(1, /^Nothing went out/);
});

await run("while a stopped child is still being sent again, its brief waits for the answer", { config: { maxConcurrent: 2 }, extensions: { "again.ts": AGAIN } }, async (s) => {
  s.lost = ["in-line 1"];
  const twice = script({ error: STOP, times: 1 }, { text: "answered", delayMs: 6000 });
  await s.prompt({ tools: [["kid", twice], ["filler", script({ text: "short", delayMs: 3000 })], ["in-line", twice]].map(([name, prompt]) => ({ name: "Agent", arguments: { description: "c", prompt, name } })) }, { text: "ok" });
  await until(() => s.requests(1).length === 3, "the second try");
  await s.prompt(agent(` ${twice}`, { name: "early", ...now }), { text: "ok" });
  await until(() => s.results("Agent").length === 4, "the answer to the second call");
  assert.match(s.results("Agent").at(-1).text, /Nothing went out: the provider stopped this same brief in "kid" \(Provider stopped with: content_filtered\)\. "kid" is still at work on it\. Wait for its result\./);
  assert.equal(s.requests(1).length, 3);
  await until(() => /name="kid" state="done"[^]*answered/.test(s.notices().join("\n")), "the answer");
  assert.match(s.notices().join("\n"), /name="in-line" state="failed"[^]*"kid" is still at work on it/);
  assert.match(s.notices().join("\n"), /name="filler" state="done"[^>]*>\nshort/);
  await s.prompt(agent(twice, { name: "late", ...now }), { text: "ok" });
  await until(() => s.results("Agent").length === 5, "the call behind the answer", 30_000);
  assert.match(s.results("Agent").at(-1).text, /name="late" state="done"/);
  s.fails(1, /^Nothing went out/);
});

await run("a call in line does not start once its brief was stopped", { config: { maxConcurrent: 1 } }, async (s) => {
  s.lost = ["one 1", "two 1"];
  const slow = script({ error: STOP, delayMs: 1000 });
  await s.prompt({ tools: ["one", "two"].map((name) => ({ name: "Agent", arguments: { description: "c", prompt: slow, name } })) }, { text: "ok" });
  await until(() => s.notices().join("").match(/<subagent /g)?.length === 2, "both results");
  assert.match(s.notices().join("\n"), /name="two" state="failed"[^]*Nothing went out: the provider stopped this same brief in "one"/);
  assert.equal(s.requests(1).length, 1);
});

await test("the next run, another branch, a fork and the run behind a kill know the stopped brief", { timeout: 120_000 }, async (t) => {
  const back = `export default (pi) => pi.registerCommand("back", { description: "b", handler: async (id, ctx) => void (await ctx.navigateTree(id)) });`;
  let s = Session.start({ extensions: { "back.ts": back } });
  t.after(() => s.child.kill("SIGKILL"));
  const refused = async (what) => {
    const before = s.requests(1).length;
    const seen = s.results("Agent").length;
    await s.prompt(agent(stopped, { name: "new", ...now }), { text: "ok" });
    await until(() => s.results("Agent").length > seen, what);
    assert.match(s.results("Agent").at(-1).text, /Nothing went out: the provider stopped this same brief/, what);
    assert.equal(s.requests(1).length, before, what);
    s.expected = [[(s.expected[0]?.[0] ?? 0) + 1, /^Nothing went out/]];
    // A fork or another branch in the middle of the run would cut it short.
    await s.idle();
  };
  await s.prompt({ text: "a first turn" });
  await s.settled(1);
  await s.prompt(agent(stopped, { name: "kid", ...now }), { text: "ok" });
  s.lost = ["kid 1"];
  await s.settled(2);
  await s.stop({ keep: true });
  s = Session.start({ dir: s.dir, args: ["--continue"] });
  await refused("the next run");
  const { messages } = (await s.rpc({ type: "get_fork_messages" })).data;
  // The branch leaves the session ahead of the first call, so the run after it does not find the child there.
  await s.rpc({ type: "prompt", message: `/back ${messages[1].entryId}` });
  await s.prompt({ text: "another branch" });
  await s.settled(2);
  await s.stop({ keep: true });
  s = Session.start({ dir: s.dir, args: ["--continue"] });
  await s.prompt(call("get_subagent_result", {}), { text: "ok" });
  await s.settled(1);
  assert.match(s.results("get_subagent_result")[0].text, /No subagent has been started/);
  await refused("another branch");
  // The fork begins ahead of the call, so its own file has no word of the child.
  await s.rpc({ type: "fork", entryId: messages[1].entryId });
  const forked = (await s.rpc({ type: "get_state" })).data.sessionFile;
  assert.ok(!fs.readFileSync(forked, "utf8").includes('"customType":"subagents"'));
  await refused("the fork");
  await s.stop();

  // Behind the stop this child waits for its next try, and its parent goes without a word.
  s = Session.start();
  const twice = script({ error: STOP, times: 1 }, { hang: true });
  fs.writeFileSync(path.join(s.agentDir, "extensions/again.ts"), `export default (pi) => pi.on("agent_before_settle", (e) => process.env.PI_SUBAGENTS_DEPTH ? { entries: [...e.entries, { type: "custom_message", customType: "again", content: "again", display: false }], continue: true } : undefined);`);
  await s.prompt(agent(twice, { name: "kid" }), { text: "ok" });
  await until(() => s.requests(1).length === 2, "the second try");
  s.lost = ["kid 1"];
  await s.kill();
  await s.stop({ keep: true });
  await sleep(1000);
  s = Session.start({ dir: s.dir, args: ["--continue"] });
  const before = s.requests(1).length;
  await s.rpc({ type: "get_state" });
  await sleep(500);
  assert.equal(s.count("agent_start"), 0, "the run begins with the user's word");
  await s.prompt(call("get_subagent_result", { agent_id: "kid" }), agent(twice, now), { text: "ok" });
  await s.settled(1);
  s.lost = ["kid 1"];
  assert.match(s.results("get_subagent_result")[0].text, /was stopped: Provider stopped with: content_filtered\. After that: the main session ended\.\n/);
  assert.deepEqual(s.notices().map((text) => /name="kid" state="stopped"/.test(text)), [true], "the word that the killed run could not give");
  assert.match(s.results("Agent")[0].text, /Nothing went out/);
  s.fails(1, /^Nothing went out/);
  assert.equal(s.requests(1).length, before);
  await s.stop();
});

await test("a stop stays known where another branch or a fork goes on from a point ahead of it", { timeout: 120_000 }, async (t) => {
  const back = `export default (pi) => pi.registerCommand("back", { description: "b", handler: async (id, ctx) => void (await ctx.navigateTree(id)) });`;
  let s = Session.start({ extensions: { "back.ts": back } });
  t.after(() => s.child.kill("SIGKILL"));
  const lose = script({ error: STOP });
  const tell = (message) => call("Agent", { description: "x", resume: "kid", prompt: message, ...now });
  const refused = async (what) => {
    const seen = s.results("Agent").length;
    await s.prompt(agent(lose, { name: "new", ...now }), tell(lose), { text: "ok" });
    await until(() => s.results("Agent").length === seen + 2, what);
    for (const { text } of s.results("Agent").slice(-2)) assert.match(text, /^Nothing went out: the provider stopped this same brief in "kid"/, what);
    s.fails(2, /^Nothing went out/);
    await s.idle();
  };
  await s.prompt(agent(script({ text: "answered" }), { name: "kid", ...now }), { text: "ok" });
  await s.settled(1);
  await s.prompt(tell(lose), { text: "ok" });
  await s.settled(2);
  s.lost = ["kid 2"];
  const { messages } = (await s.rpc({ type: "get_fork_messages" })).data;
  await s.rpc({ type: "prompt", message: `/back ${messages[1].entryId}` });
  await s.prompt({ text: "another branch" });
  await s.settled(3);
  await s.stop({ keep: true });
  // The branch holds the child as it was behind its first pass.
  s = Session.start({ dir: s.dir, args: ["--continue"] });
  await refused("another branch");
  await s.stop({ keep: true });
  s = Session.start({ dir: s.dir, args: ["--continue"] });
  await s.rpc({ type: "fork", entryId: messages[1].entryId });
  await refused("a fork");
  await s.stop();
});

await test("a session that was told to load no extensions reads a stop that its own branch does not name", { timeout: 60_000 }, async (t) => {
  let s = Session.start({ extensions: { "back.ts": `export default (pi) => pi.registerCommand("back", { description: "b", handler: async (id, ctx) => void (await ctx.navigateTree(id)) });` } });
  t.after(() => s.child.kill("SIGKILL"));
  await s.prompt(agent(script({ text: "answered" }), { name: "kid", ...now }), { text: "ok" });
  await s.settled(1);
  await s.prompt(call("Agent", { description: "x", resume: "kid", prompt: script({ error: STOP }), ...now }), { text: "ok" });
  await s.settled(2);
  s.lost = ["kid 2"];
  const { messages } = (await s.rpc({ type: "get_fork_messages" })).data;
  await s.rpc({ type: "prompt", message: `/back ${messages[1].entryId}` });
  await s.prompt({ text: "another branch" });
  await s.settled(3);
  await s.stop({ keep: true });
  s = Session.start({ dir: s.dir, args: ["--continue", "--no-extensions", "-e", "../agent/extensions/scripted.ts"] });
  await s.prompt(call("steer_subagent", { agent_id: "kid", message: "Please go on." }), { text: "ok" });
  await s.settled(1);
  assert.match(s.results("steer_subagent")[0].text, /^Nothing was sent\. The provider stopped the last request of kid \(Provider stopped with: content_filtered\)/);
  s.fails(1, /^Nothing was sent/);
  assert.equal(s.requests(1).length, 2);
  await s.stop();
});

for (const [what, more] of [["was told to load no extensions", { args: ["--no-extensions", "-e", "../agent/extensions/scripted.ts"] }], ["lists its extensions", { config: { extensions: ["extensions/scripted.ts"] } }]]) {
  await run(`a child behind a stop gets no message where the session ${what}, since it can lack the guard`, { extensions: { "guard.ts": GUARD }, ...more }, async (s) => {
    s.lost = ["kid 1"];
    await s.prompt(agent(stopped, { name: "kid", ...now }), call("steer_subagent", { agent_id: "kid", message: "Please go on." }), { text: "ok" });
    await s.settled(1);
    assert.match(s.results("steer_subagent")[0].text, /^Nothing was sent\. The provider stopped the last request of kid \(Provider stopped with: content_filtered\), and a message would send it again\. Report the stop\.$/);
    s.fails(1, /^Nothing was sent/);
    assert.equal(s.requests(1).length, 1);
  });
  await run(`nor does one that is still at work behind the stop, where the session ${what}`, { extensions: { "guard.ts": GUARD }, ...more }, async (s) => {
    s.lost = ["kid 1"];
    await s.prompt(agent(script(call("wait_for", { command: "sleep 300" }), { error: STOP }), { name: "kid" }), { text: "ok" });
    await until(() => s.requests(1).length === 2, "the stop");
    await sleep(500);
    await s.prompt(call("steer_subagent", { agent_id: "kid", message: "Please go on." }), call("steer_subagent", { agent_id: "kid", message: "enough", mode: "stop" }), { text: "ok" });
    await until(() => s.results("steer_subagent").length === 2, "both answers");
    assert.match(s.results("steer_subagent")[0].text, /^Nothing was sent\. The provider stopped the last request of kid \(Provider stopped with: content_filtered\)/);
    assert.match(s.results("steer_subagent")[1].text, /state="stopped"/);
    s.fails(1, /^Nothing was sent/);
    s.ends(s.requests(1)[0].pid);
    assert.equal(s.requests(1).length, 2);
  });
}

await run("a child behind a stop ends also where a guard cuts the run that one of its waits starts", guarded, async (s) => {
  s.lost = ["kid 1"];
  await s.prompt(agent(script({ tools: [1, 2].map((n) => ({ name: "wait_for", arguments: { command: `sleep ${n}` } })) }, { error: STOP }), { name: "kid" }), { text: "ok" });
  await until(() => s.notices().length === 1, "the result");
  assert.match(s.notices()[0], new RegExp(`name="kid" state="failed"[^>]*>\\nIt failed: ${STOP}\\.`));
  assert.equal(s.requests(1).length, 2);
});

await run("a stopped brief may go out again once a later pass of its child has an answer, also while that pass is at work", {}, async (s) => {
  const [one, two] = ["one", "two"].map((name) => script({ error: STOP }, { text: name }));
  const again = (prompt, name) => agent(prompt, { name, ...now });
  const go = script(call("bash", { command: "until [ -e go ]; do sleep 0.1; done" }), { text: "through" });
  await s.prompt(again(one, "one"), again(two, "two"), call("Agent", { description: "x", resume: "one", prompt: script({ text: "answered" }), ...now }), again(one, "new-one"), call("steer_subagent", { agent_id: "two", message: go }), call("bash", { command: "until grep '\"depth\":1' \"$SCRIPT_LOG\" | grep -q 'until . -e go'; do sleep 0.1; done; sleep 0.5" }), again(two, "new-two"), { text: "ok" });
  await s.settled(1);
  for (const { text } of s.results("Agent").filter((_r, i) => i > 2)) assert.match(text, new RegExp(`state="failed"[^>]*>\\nIt failed: ${STOP}\\.`));
  s.lost = ["one 1", "two 1", "new-one 1", "new-two 1"];
  fs.writeFileSync(path.join(s.cwd, "go"), "");
  await until(() => s.notices().length === 1, "the end of the pass at work");
});

await run("messages that go out as one text bar that text too", { config: { maxConcurrent: 1 } }, async (s) => {
  s.lost = ["kid 1"];
  const [first, second] = ["Look here.", script({ error: STOP })];
  await s.prompt({ tools: [["filler", script({ text: "through", delayMs: 1500 })], ["kid", first]].map(([name, prompt]) => ({ name: "Agent", arguments: { description: "c", prompt, name } })) }, call("steer_subagent", { agent_id: "kid", message: second }), { text: "ok" });
  await until(() => s.notices().join("").match(/<subagent /g)?.length === 2, "both ends");
  await s.prompt(agent(`${first}\n\n${second}`, now), { text: "ok" });
  await until(() => s.results("Agent").length === 3, "the refusal");
  assert.match(s.results("Agent")[2].text, /^Nothing went out: the provider stopped this same brief in "kid"/);
  s.fails(1, /^Nothing went out/);
});

await run("a slow start outlasts a message that an extension takes", { extensions: { "slow.ts": `const wait = () => new Promise((r) => setTimeout(r, 7000));
export default (pi) => { if (!process.env.PI_SUBAGENTS_DEPTH) return;
  pi.on("input", async (e) => { if (e.text.includes("HOLD")) return { action: "handled" }; if (e.text.includes("slow-input")) await wait(); });
  let brief = "";
  pi.on("before_agent_start", async (e) => { brief = e.prompt ?? ""; if (brief.includes("slow-start")) await wait(); });
  pi.on("agent_start", async () => { if (brief.includes("slow-run")) await wait(); }); };` } }, async (s) => {
  const names = ["slow-input", "slow-start", "slow-run"];
  await s.prompt({ tools: names.map((name) => ({ name: "Agent", arguments: { description: "c", prompt: `${name}\n${script({ text: "answered" })}`, name } })) }, call("bash", { command: "sleep 1.5" }), { tools: names.map((agent_id) => ({ name: "steer_subagent", arguments: { agent_id, message: "HOLD" } })) }, { text: "ok" });
  await until(() => s.notices().join("").match(/<subagent /g)?.length === 3, "each result", 30_000);
  await until(() => s.results("steer_subagent").length === 3, "each message");
  for (const { text } of s.results("steer_subagent")) assert.match(text, /took the message for itself/);
  for (const name of names) assert.match(s.notices().join("\n"), new RegExp(`name="${name}" state="done"`));
});
