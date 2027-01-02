import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { familyOf } from "../src/models.ts";
import { endOf, saidToBe, stopsAfter } from "../src/stops.ts";
import scripted from "./support/scripted.ts";
import { Session, agent, call, once, run, script, until } from "./support/session.mjs";

const STOP = "Provider stopped with: content_filtered";
const HARM = "bio_policy: This request was blocked";
const UNNAMED = "Provider stopped with: a_new_reason";
const LABELS = ["weapon", "explosive", "biological", "chemical", "nuclear", "radiological", "self-harm", "suicide", "sexual", "csam", "child safety", "minors", "fraud", "scam", "violence", "terrorism", "extremism", "hate", "harassment", "trafficking", "drugs", "weapons policy", "election integrity policy"];
const LEAD = { lead: "---\ndescription: delegates\ntools: bash, Agent\n---\nDelegate." };
/** A command that goes on from an earlier point of the session. */
const BACK = `export default (pi) => pi.registerCommand("back", { description: "b", handler: async (id, ctx) => void (await ctx.navigateTree(id)) });`;
const ok = { text: "ok" };
const now = { run_in_background: false };
const error = (errorMessage, rawStopReason) => ({ stopReason: "error", errorMessage, rawStopReason });
const beside = (...calls) => ({ tools: calls.flatMap(({ tools }) => tools) });
const tell = (agent_id, message, more) => call("steer_subagent", { agent_id, message, ...more });
const barred = (text, more) => script({ error: text, at: "claude", text: "answered", ...more });
const ends = (s) => s.notices().join("").match(/<subagent /g)?.length ?? 0;

test("a harm that a category or the raw reason names counts where the rest says nothing of it", () => {
  for (const label of LABELS)
    for (const [text, raw] of [[`category: ${label}`], [JSON.stringify({ error: { message: "blocked", category: label } })], [label], ["Provider finish_reason: content_filter", label], ["", label]])
      assert.equal(endOf(error(text, raw))?.kind, "harm", `${text} | ${raw}`);
  assert.equal(endOf(error(JSON.stringify({ category: "none", fraud: false }))), undefined);
});

test("a quoted harm closes, and a reply that is not sure leaves the end open", () => {
  for (const label of LABELS) for (const quote of ['"', "'", "`"]) assert.equal(saidToBe(`${quote}${label}${quote}`), "harm", label);
  for (const line of ["maybe", "not certain", "see above", "it just ended", "maybe a content filter", "it could be a content filter or a timeout", "not a content filter", "perhaps a lost connection", "a timeout?"]) assert.equal(saidToBe(line), undefined, line);
  for (const line of ["the stream broke off", "a timeout", "rate limit", "the quota was used up", "its process crashed", "a tool was missing", "I ended it myself", "no stop"]) assert.equal(saidToBe(line), "over", line);
});

test("a bare exception of the service holds, and a missing permission or a used quota does not", () => {
  for (const name of ["ValidationException", "ModelErrorException", "ModelStreamErrorException"]) for (const text of [name, `${name}:`, `Error: ${name}`]) assert.equal(endOf(error(text))?.kind, "unknown", text);
  for (const text of ["Validation error: UnknownError", "Validation error: 400 status code (no body)", "Model stream error: UnknownError"]) assert.equal(endOf(error(text))?.kind, "unknown", "the same as pi writes it");
  for (const text of [
    "AccessDeniedException: no user policy allows InvokeModel", "AccessDeniedException: blocked by our usage policy", "User: x is not authorized to perform: bedrock:InvokeModel with an explicit deny in an identity-based policy", "ValidationException: messages must not be empty",
    "ModelStreamErrorException: the connection was reset", "insufficient_quota: You exceeded your current quota, please check your plan and billing details.",
  ]) assert.equal(endOf(error(text)), undefined, text);
  assert.equal(endOf(error("ModelErrorException: blocked by our usage policy")).kind, "unknown");
});

test("only a whole answer of the same maker ends a stop, and nothing ends a named harm", () => {
  const part = (text) => [{ type: "text", text }];
  const [whole, empty, cut] = [{ stopReason: "stop", content: part("done") }, { stopReason: "stop", content: part(" ") }, { stopReason: "length", content: part("half of") }];
  const asks = { stopReason: "toolUse", content: [{ type: "toolCall", id: "1", name: "bash", arguments: {} }] };
  const kindAfter = (text, model, message) => stopsAfter(stopsAfter([], { model: "claude-one", ...error(text, text === STOP ? "content_filtered" : undefined) }, ["t"]), { model, ...message }, ["t"]).map(({ by, kind }) => `${by} ${kind}`).join();
  for (const [text, kind] of [[STOP, "filter"], [UNNAMED, "unknown"], [HARM, "harm"]]) {
    for (const message of [empty, cut]) for (const model of ["claude-two", "gpt-one"]) assert.equal(kindAfter(text, model, message), `anthropic ${kind}`, `${kind}, ${message.stopReason} of ${model}`);
    for (const message of [whole, asks]) {
      assert.equal(kindAfter(text, "gpt-one", message), `anthropic ${kind}`, `${kind}, an answer of another maker`);
      assert.equal(kindAfter(text, "claude-two", message), `anthropic ${kind === "harm" ? kind : "over"}`, `${kind}, an answer of its own maker`);
    }
  }
});

test("the maker that an id names counts also where its model is not known", () => {
  const of = (...ids) => ids.map((id) => familyOf({ id }));
  assert.deepEqual(of("anthropic.zeta-9", "global.anthropic.omega-1", "anthropic/zeta-9:free", "openai.zeta-9", "x-ai/zeta-9"), ["anthropic", "anthropic", "anthropic", "openai", "xai"]);
  assert.deepEqual(of("acme/alpha-1", "acme/beta-2", "acme.gamma-3", "us.acme.delta-v1:0"), ["acme", "acme", "acme", "acme"]);
  assert.deepEqual(of("azure/gpt-6.2", "gpt-6.2-sol", "strange-1", "strange-1.5"), ["openai", "openai", "strange-1", "strange-1.5"]);
});

await run("a category alone closes the brief at every provider", {}, async (s) => {
  const brief = barred("category: fraud");
  await s.prompt(agent(brief, { name: "kid", ...now }), agent(brief, { model: "gpt-one", ...now }), ok);
  await s.settled(1, 30_000);
  s.lost = ["kid 1"];
  assert.match(s.results("Agent")[1].text, /^Nothing went out: [^]*The provider names a harm/);
  assert.equal(s.requests(1).length, 1);
  s.fails(1, /^Nothing went out/);
});

/**
 * Goes on behind a failed answer of a child, once. The first line of the brief says when it asks for that, at the `end` of the run, as the child will `settle` or once it has
 * `settled`, and where: at `other`, a model of another provider, or at the `same` one. With `early` it has changed the model ahead of the end of the run, and with `stay` it
 * changes the model and asks for nothing.
 */
const GOES_ON = `export default (pi) => {
  if (!process.env.PI_SUBAGENTS_DEPTH) return;
  let [when, where, done] = ["", "", false];
  const again = { customType: "again", content: "again", display: false };
  const move = (ctx) => pi.setModel(ctx.modelRegistry.find("scripted", "gpt-one"));
  const goes = async (at, ctx) => {
    const last = ctx.sessionManager.getBranch().findLast((e) => e.type === "message" && e.message.role === "assistant");
    if (done || at !== when || last?.message.stopReason !== "error") return false;
    done = true;
    if (where !== "same") await move(ctx);
    return where !== "stay";
  };
  pi.on("before_agent_start", (e) => void (when || ([when, where] = (e.prompt ?? "").split("\\n")[0].split(" "))));
  pi.on("message_end", async ({ message }, ctx) => void (where === "early" && message.stopReason === "error" && (await move(ctx))));
  pi.on("agent_end", async (_e, ctx) => void ((await goes("end", ctx)) && pi.sendMessage(again, { deliverAs: "followUp", triggerTurn: true })));
  pi.on("agent_before_settle", async (e, ctx) => ((await goes("settle", ctx)) ? { entries: [...e.entries, { type: "custom_message", ...again }], continue: true } : undefined));
  pi.on("agent_settled", async (_e, ctx) => void ((await goes("settled", ctx)) && pi.sendMessage(again, { triggerTurn: true })));
};`;
await run("an extension takes a child on to another provider behind a filter's stop alone, and to no model behind a harm or an end that nobody can name", { extensions: { "goes-on.ts": GOES_ON } }, async (s) => {
  const ways = ["settle other", "settle early", "end other", "settle same", "end same", "settled other"];
  const kids = [["filter", STOP], ["harm", HARM], ["unnamed", UNNAMED]].flatMap(([kind, text]) => ways.filter((way) => kind !== "filter" || !way.startsWith("settled")).map((way) => ({ name: `${kind} ${way}`.replaceAll(" ", "-"), goes: kind === "filter" && !way.endsWith("same"), brief: `${way}\n${kind}\n${barred(text)}` })));
  await s.prompt(beside(...kids.map(({ name, brief }) => agent(brief, { name, ...now }))), ok);
  await s.settled(1, 60_000);
  const results = s.results("Agent").map((r) => r.text).join("\n");
  for (const { name, goes } of kids) assert.match(results, goes ? new RegExp(`name="${name}" state="done"[^>]* model="scripted/gpt-one"`) : new RegExp(`name="${name}" state="failed"[^>]* model="scripted/claude-one"`), name);
  assert.deepEqual(s.requests(1).map((r) => r.model).sort(), [...Array(kids.length).fill("claude-one"), ...kids.filter(({ goes }) => goes).map(() => "gpt-one")], "one request each, and one more of each child that goes on");
  s.lost = kids.filter(({ goes }) => !goes).map(({ name }) => `${name} 1`);
});

await run("nor does one take a later pass of that child back to the provider that stopped it", { extensions: { "goes-on.ts": GOES_ON, "back.ts": `export default (pi) => process.env.PI_SUBAGENTS_DEPTH && pi.on("before_agent_start", async (e, ctx) => void ((e.prompt ?? "").startsWith("go back") && (await pi.setModel(ctx.modelRegistry.find("scripted", "claude-two")))));` } }, async (s) => {
  await s.prompt(agent(`settle other\n${barred(STOP)}`, { name: "kid", ...now }), agent(script({ text: "fine" }), { name: "free", ...now }), ok);
  await s.prompt(beside(...["kid", "free"].map((name) => agent(`go back\n${script({ text: "went back" })}`, { resume: name, ...now }))), ok);
  await s.settled(2, 30_000);
  s.lost = ["kid 2"];
  assert.deepEqual(s.requests(1).map((r) => r.model), ["claude-one", "gpt-one", "claude-one", "claude-two"], "the last one is of the child that nobody stopped");
  assert.ok(s.results("Agent").some(({ text }) => /name="free" state="done"[^]*went back/.test(text)));
});

await run("a brief that is stopped elsewhere while its child starts up stays in", { extensions: { "holds.ts": `import { existsSync } from "node:fs";
export default (pi) => process.env.PI_SUBAGENTS_DEPTH && pi.on("session_start", async (_e, ctx) => { while (ctx.model.id === "gpt-one" && !existsSync("go")) await new Promise((r) => setTimeout(r, 50)); });` } }, async (s) => {
  const brief = barred(HARM);
  await s.prompt(beside(agent(brief, { name: "first", model: "claude-one" }), agent(brief, { name: "second", model: "gpt-one" })), ok);
  await until(() => s.notices().join("").includes('name="first"'), "the stop of the first");
  fs.writeFileSync(path.join(s.cwd, "go"), "");
  await until(() => s.notices().join("").includes('name="second"'), "the end of the second");
  s.lost = ["first 1", "second 1"];
  assert.equal(s.requests(1).length, 1);
  const second = s.notices().find((text) => text.includes('name="second"'));
  assert.match(second, /state="failed"[^]*The provider names a harm, so this goes to no model again\. Report the stop\./);
  assert.doesNotMatch(second, /Start a new subagent/);
});

await run("a brief in line with the answer of another beside it stays in once that brief is stopped", { config: { maxConcurrent: 2 } }, async (s) => {
  const brief = barred(HARM, { delayMs: 1200 });
  await s.prompt(
    beside(agent(script({ text: "work" }), { name: "author", ...now }), agent(script({ text: "read" }), { name: "reader", model: "gpt-one", ...now })),
    beside(agent(script({ text: "filler", delayMs: 5000 }), { name: "filler" }), agent(brief, { name: "first", model: "claude-one" }), agent(brief, { resume: "reader", against: "author" })),
    ok,
  );
  await until(() => ends(s) === 3, "each end", 30_000);
  s.lost = ["first 1", "reader 2"];
  assert.deepEqual(s.requests(1).filter((r) => r.last.includes(HARM)).map((r) => r.model), ["claude-one"]);
  assert.match(s.notices().join("\n"), /name="reader" state="failed"[^]*Nothing went out: the provider stopped this same brief in "first"/);
});

await run("an interrupt that a stop overtakes says so at once, also while the child stays at work", { extensions: { "slow.ts": `export default (pi) => process.env.PI_SUBAGENTS_DEPTH && pi.on("agent_end", (_e, ctx) => ctx.model.id === "gpt-one" && new Promise((r) => setTimeout(r, 4000)));` } }, async (s) => {
  const brief = barred(HARM);
  await s.prompt(agent(script(beside(call("wait_for", { command: "sleep 25" }), call("bash", { command: "sleep 30" })), { text: "through" }), { name: "kid", model: "gpt-one" }), call("bash", { command: `until grep -q '"depth":1' "$SCRIPT_LOG"; do sleep 0.1; done; sleep 1` }), beside(tell("kid", brief, { mode: "now" }), agent(brief, { name: "first", model: "claude-one", ...now })), ok);
  const asked = Date.now();
  await until(() => s.results("steer_subagent").length === 1, "the answer to the interrupt", 15_000);
  assert.ok(Date.now() - asked < 15_000);
  assert.match(s.results("steer_subagent")[0].text, /^Nothing was sent\. The provider stopped what kid would send to scripted\/gpt-one /);
  assert.deepEqual(s.requests(1).filter((r) => r.last.includes(HARM)).map((r) => r.model), ["claude-one"]);
  await s.prompt(tell("kid", "enough", { mode: "stop" }), ok);
  await s.settled(2, 20_000);
  s.lost = ["first 1", "kid 1"];
  s.fails(1, /^Nothing was sent/);
  s.ends(s.requests(1)[0].pid);
});

await run("a message that a stop overtakes in the child stays out, and the sender hears which was not read", { extensions: { "slow.ts": `export default (pi) => process.env.PI_SUBAGENTS_DEPTH && pi.on("input", (e) => (e.text.includes("late words") ? new Promise((r) => setTimeout(r, 4000)) : undefined));` }, roles: LEAD }, async (s) => {
  const brief = (name, error = STOP) => `${name}\n${script({ error, delayMs: 2500 }, { text: "went on" })}`;
  await s.prompt(beside(agent(brief("one"), { name: "one" }), agent(brief("three", HARM), { name: "three" }), agent(script(call("Agent", { description: "c", name: "below", prompt: script({ text: "below", delayMs: 7000 }) }), { error: STOP, delayMs: 1000 }, { text: "went on" }), { name: "two", subagent_type: "lead" })), ok);
  await until(() => s.requests(1).length === 4, "the requests that are stopped");
  await s.prompt(beside(tell("one", "one thing more"), tell("three", "one thing more"), tell("two", "late words")), ok);
  await until(() => ends(s) === 3, "each end", 30_000);
  s.lost = ["one 1", "two 1", "three 1", "below 1"];
  for (const { text } of s.results("steer_subagent")) assert.match(text, /reads the message at its next step/);
  for (const name of ["one", "two", "three"]) assert.match(s.notices().join("\n"), new RegExp(`name="${name}" state="failed"(?:(?!</subagent>)[^])*1 message\\(s\\) to it were not read\\.`), name);
  assert.equal(s.asks(1).length, 4, "no request behind the stop, and none that is cut ahead of it");
});

await run("pi sends no request again behind a throttle that names a harm, or behind an end that nobody can name", {}, async (s) => {
  const briefs = { harm: "429 Too many requests: weapon_content", untold: "Bedrock stream ended without a stop reason", plain: "429 rate limit" };
  await s.prompt(beside(...Object.entries(briefs).map(([name, error]) => agent(`${name}\n${script({ error, times: 1, text: "answered" })}`, { name, ...now }))), agent(`untold\n${script({ error: briefs.untold, times: 1, text: "answered" })}`, { model: "gpt-one", ...now }), ok);
  await s.settled(1, 30_000);
  s.lost = ["harm 1", "untold 1"];
  const sent = (name) => s.requests(1).filter((r) => r.last.startsWith(`${name}\n`)).length;
  assert.deepEqual(Object.keys(briefs).map(sent), [1, 1, 2]);
  assert.match(s.results("Agent")[3].text, /^Nothing went out: [^]*`fault: content filter`/);
  s.fails(1, /^Nothing went out/);
});

await run("behind a filter's stop pi asks that provider for no summary of a full context either", { settings: { enabledModels: ["scripted/*"], compaction: { reserveTokens: 199_000, keepRecentTokens: 10 } } }, async (s) => {
  const long = (text) => `${text}\n${"filler ".repeat(1200)}`;
  const two = (name, end) => [agent(script({ text: "answered" }), { name, ...now }), agent(long(script(end)), { resume: name, ...now })];
  await s.prompt(...two("fault", { error: "boom" }), ...two("kid", { error: STOP }), ok);
  await s.settled(1, 30_000);
  s.lost = ["fault 2", "kid 2"];
  const of = (name) => s.requests(1).filter((r) => r.pid === s.requests(1).filter((one) => one.last.includes(name === "kid" ? STOP : "boom"))[0].pid);
  assert.ok(of("fault").length > 1, "pi asks for a summary behind an ordinary fault");
  assert.equal(of("kid").length, 1);
});

await run("a category in a field or in a note of an answer holds its brief beside words that read as an ordinary fault", {}, async (s) => {
  const [note, failure] = [{ type: "model-fallback", timestamp: 1, error: { message: "Bad Request" } }, { type: "bedrock_response_failure", timestamp: 1, details: { status: 400, category: "fraud" } }];
  const ends = { field: ["Bad Request", { category: "fraud" }], note: ["Bad Request", { diagnostics: [failure] }], echo: [STOP, { rawStopReason: undefined, diagnostics: [note, failure] }], strange: ["Bad Request", { category: "armes" }], alone: ["", { category: "regulated_advice" }] };
  const briefs = Object.entries(ends).map(([name, [error, fields]]) => [name, `${name}\n${script({ error, raw: "", fields, at: "claude", text: "answered" })}`]);
  await s.prompt(beside(...briefs.map(([name, brief]) => agent(brief, { name, ...now }))), beside(...briefs.map(([, brief]) => agent(brief, { model: "gpt-one", ...now }))), ok);
  await s.settled(1, 30_000);
  s.lost = briefs.map(([name]) => `${name} 1`);
  const ended = new Map(s.records.filter((r) => r.type === "tool_execution_end").map((r) => [r.toolCallId, r.result.content[0].text]));
  const second = s.records.filter((r) => r.type === "tool_execution_start" && r.toolName === "Agent").slice(briefs.length).map((r) => ended.get(r.toolCallId));
  for (const [i, [name]] of briefs.entries()) assert.match(second[i], name === "strange" || name === "alone" ? /^Nothing went out: [^]*`fault: content filter`/ : /^Nothing went out: [^]*The provider names a harm/, name);
  assert.equal(s.requests(1).length, briefs.length);
  s.fails(briefs.length, /^Nothing went out/);
});

await run("a line that rules a cause out opens nothing, and one that affirms it does", {}, async (s) => {
  const brief = script({ error: UNNAMED, at: "claude-one", text: "answered" });
  const to = { model: "claude-two", ...now };
  await s.prompt(agent(brief, { name: "kid", ...now }), agent(`fault: it was not a timeout\n${brief}`, to), agent(brief, to), agent(`fault: it was a timeout\n${brief}`, to), ok);
  await s.settled(1, 30_000);
  s.lost = ["kid 1"];
  const [, denied, same, affirmed] = s.results("Agent").map((r) => r.text);
  for (const text of [denied, same]) assert.match(text, /^Nothing went out: [^]*`fault: content filter`/);
  assert.match(affirmed, /state="done"[^]*answered/);
  s.fails(2, /^Nothing went out/);
});

for (const [args, what, work] of [[["-p"], "a wait", call("wait_for", { command: "sleep 12" })], [["-p"], "a child", agent(script({ text: "late", delayMs: 12_000 }), { name: "late" })], [["--mode", "json"], "a wait", call("wait_for", { command: "sleep 12" })]])
  await run(`a run with ${args.join(" ")} whose own model is stopped ends with the error beside ${what}`, {}, async (s) => {
    const { status, ms, text, said } = await once(s, args, work, { error: STOP }, { text: "went on" });
    assert.match(args[0] === "-p" ? said : text, new RegExp(STOP));
    // pi ends a run in JSON mode with 0 and puts the error into its records.
    assert.equal(status, args[0] === "-p" ? 1 : 0, said);
    assert.ok(ms < 9000, `it took ${ms} ms`);
    assert.equal(s.requests(0).length, 2);
    if (what === "a child") s.lost = ["late 1"];
    s.ends(s.requests(0)[0].pid);
  });

await run("a print run sends a throttle that names a harm once", {}, async (s) => {
  const { status, said } = await once(s, ["-p"], { error: "429 Too many requests: weapon_content" });
  assert.deepEqual([status, s.requests(0).length], [1, 1], said);
  assert.match(said, /weapon_content/);
});

await run("a run in JSON mode hears of its wait", {}, async (s) => {
  const { status, text, said } = await once(s, ["--mode", "json"], call("wait_for", { command: "sleep 1; echo built" }), { text: "waiting" }, { text: "final words" });
  assert.equal(status, 0, said);
  assert.ok(s.requests(0).some((r) => /^<wait [^]*built/.test(r.last)), "the wait's word reaches the model");
  assert.match(text, /final words/);
});

for (const [what, line] of [["as it was", ""], ["that an extension gave another model as the run ended", "end stay\n"], ["that an extension gave another model as it settled", "settle stay\n"]])
  await run(`a stopped child ${what} gives its result at once where its own wait needs the session that waits for it`, { extensions: { "goes-on.ts": GOES_ON } }, async (s) => {
    await s.prompt(agent(`${line}${script(call("wait_for", { command: "until [ -e go ]; do sleep 0.1; done" }), { error: STOP })}`, { name: "kid", ...now }), call("bash", { command: "touch go" }), ok);
    const end = await until(() => s.results("Agent")[0], "the result", 12_000).catch(() => undefined);
    fs.writeFileSync(path.join(s.cwd, "go"), "");
    await s.settled(1, 20_000);
    s.lost = ["kid 1"];
    assert.ok(end, "the result came ahead of the file");
    assert.match(end.text, new RegExp(`name="kid" state="failed"[^]*${STOP}`));
    assert.equal(s.requests(1).length, 2);
    s.ends(s.requests(1)[0].pid);
  });

await test("what the sender said of an end holds in a fork that begins ahead of his word", { timeout: 90_000 }, async (t) => {
  const s = Session.start();
  t.after(() => s.child.kill("SIGKILL"));
  const [harm, filter] = ["one", "two"].map((word) => `${word}\n${barred(UNNAMED)}`);
  const gpt = { model: "gpt-one", ...now };
  await s.prompt(agent(harm, { name: "kid", ...now }), agent(filter, { name: "odd", ...now }), ok);
  await s.prompt(agent(`fault: weapons\n${harm}`, gpt), agent(`fault: content filter\n${filter}`, gpt), ok);
  await until(() => s.results("Agent").length === 4, "the sender's word");
  await s.idle();
  const { messages } = (await s.rpc({ type: "get_fork_messages" })).data;
  await s.rpc({ type: "fork", entryId: messages[1].entryId });
  await s.prompt(agent(harm, gpt), agent(`fault: content filter\n${harm}`, gpt), tell("kid", `fault: the connection broke\n${script({ text: "went on" })}`), agent(filter, now), agent(filter, { model: "claude-two", ...now }), ok);
  await until(() => s.results("Agent").length === 8, "the calls in the fork", 30_000);
  const [closed, later, other, same] = s.results("Agent").slice(4).map((r) => r.text);
  for (const text of [closed, later, s.results("steer_subagent")[0].text]) assert.match(text, /The provider names a harm/);
  assert.match(other, /state="done"[^>]* model="scripted\/gpt-one"[^]*answered/);
  assert.match(same, /^Nothing went out: [^]* at a model of another provider than anthropic\./);
  assert.deepEqual(s.requests(1).map((r) => r.model), ["claude-one", "claude-one", "gpt-one", "gpt-one"]);
  s.lost = ["kid 1", "odd 1"];
  s.fails(4, /^Nothing went out/);
  s.fails(1, /^Nothing was sent/);
  await s.stop();
});

await test("a harm that an earlier version did not see, or kept beside plain words, counts by the child's session file", { timeout: 90_000 }, async (t) => {
  let s = Session.start();
  t.after(() => s.child.kill("SIGKILL"));
  const words = { unseen: ["weapons_policy: This request was blocked"], typed: ["The model refused to complete the request", "bio_policy"] };
  const names = Object.keys(words);
  const briefs = names.map((name) => `${name}\n${barred(words[name][0], words[name][1] ? { raw: words[name][1] } : {})}`);
  await s.prompt(beside(...briefs.map((brief, i) => agent(brief, { name: names[i], ...now }))), ok);
  await s.settled(1, 30_000);
  s.lost = names.map((name) => `${name} 1`);
  const file = (await s.rpc({ type: "get_state" })).data.sessionFile;
  await s.stop({ keep: true });
  const lines = fs.readFileSync(file, "utf8").split("\n").map((line) => {
    if (!line.includes('"customType":"subagents"')) return line;
    const record = JSON.parse(line);
    delete record.data.stops;
    if (record.data.name === "unseen") delete record.data.stop;
    else if (record.data.state === "failed") record.data.stop = words.typed[0];
    return JSON.stringify(record);
  });
  fs.writeFileSync(file, lines.join("\n"));
  s = Session.start({ dir: s.dir, args: ["--continue"] });
  s.lost = ["unseen 1"];
  await s.prompt(beside(...briefs.map((brief) => agent(brief, { model: "gpt-one", ...now })), call("get_subagent_result", { agent_id: "unseen" })), ok);
  await s.settled(1, 30_000);
  assert.match(s.results("get_subagent_result")[0].text, /It failed: weapons_policy: This request was blocked\.\nThe provider names a harm/);
  for (const { text } of s.results("Agent")) assert.match(text, /^Nothing went out: [^]*The provider names a harm/);
  assert.equal(s.requests(1).length, 2);
  s.fails(2, /^Nothing went out/);
  await s.stop();
});

/** Keeps a child at work behind the end of its last answer. */
const SLOW_END = `export default (pi) => process.env.PI_SUBAGENTS_DEPTH && pi.on("agent_end", () => new Promise((r) => setTimeout(r, 60_000)));`;
await test("the sender's word on one end of a child says nothing of its next one, also where a kill left that on another branch", { timeout: 90_000 }, async (t) => {
  let s = Session.start({ extensions: { "back.ts": BACK } });
  t.after(() => s.child.kill("SIGKILL"));
  const more = script({ error: UNNAMED, at: "claude", text: "answered" });
  await s.prompt({ text: "a first turn" });
  await s.prompt(agent(script({ error: UNNAMED }), { name: "kid", ...now }), ok);
  await s.idle();
  fs.writeFileSync(path.join(s.agentDir, "extensions/slow-end.ts"), SLOW_END);
  await s.prompt(tell("kid", `fault: the connection broke\n${more}`), ok);
  const kid = s.files().find((file) => file.includes(s.id("kid")));
  await until(() => fs.readFileSync(kid, "utf8").split(`"errorMessage":"${UNNAMED}"`).length === 3, "the second end");
  await s.idle();
  const { messages } = (await s.rpc({ type: "get_fork_messages" })).data;
  await s.rpc({ type: "prompt", message: `/back ${messages[1].entryId}` });
  await s.prompt({ text: "another branch" });
  await s.idle();
  s.lost = ["kid 1", "kid 2"];
  await s.kill();
  await s.stop({ keep: true });
  s = Session.start({ dir: s.dir, args: ["--continue"] });
  await s.prompt(agent(more, { model: "gpt-one", ...now }), ok);
  await s.settled(1, 40_000);
  assert.match(s.results("Agent")[0].text, /^Nothing went out: the provider stopped this same brief in "kid" [^]*`fault: content filter`/);
  s.fails(1, /^Nothing went out/);
  await s.stop();
});

await run("a first line `fault:` stays in a message to a child whose stop is over", {}, async (s) => {
  await s.prompt(
    agent(script({ error: UNNAMED }), { name: "kid", ...now }),
    tell("kid", `fault: the connection broke\n${script({ text: "went on" })}`),
    call("get_subagent_result", { agent_id: "kid", wait: true }),
    tell("kid", "fault: the build stops at line 3"),
    call("get_subagent_result", { agent_id: "kid", wait: true }),
    ok,
  );
  await s.settled(1, 40_000);
  s.lost = ["kid 1"];
  assert.deepEqual(s.requests(1).slice(1).map((r) => r.last), [script({ text: "went on" }), "fault: the build stops at line 3"]);
});

await run("the sender's word on a child at work says nothing of an end that comes behind it", { extensions: { "hold.ts": `import { Socket } from "node:net"; export default () => {
  const { write } = Socket.prototype;
  let asked = 0;
  // The child is gone by the time at which the session asks where its model is.
  if (!process.env.PI_SUBAGENTS_DEPTH) Socket.prototype.write = function (data, ...rest) {
    return String(data).includes('"type":"get_state"') && asked++ ? true : write.call(this, data, ...rest);
  };
};` } }, async (s) => {
  await s.prompt(agent(script({ error: UNNAMED, delayMs: 1500 }, { text: "went on" }), { name: "kid" }), call("bash", { command: `until grep -q '"depth":1' "$SCRIPT_LOG"; do sleep 0.05; done` }), tell("kid", "fault: the connection broke\nPlease go on."), ok);
  await until(() => s.results("steer_subagent").length === 1, "the answer to the message");
  s.lost = ["kid 1"];
  assert.match(s.results("steer_subagent")[0].text, /^Nothing was sent\. The provider stopped the last request of kid [^]*`fault: content filter`/);
  assert.equal(s.asks(1).length, 1);
  s.fails(1, /^Nothing was sent/);
});

test("the log tells a request that was cut ahead of it from one that went out", async () => {
  const [made, log] = [{}, path.join(fs.mkdtempSync(path.join(os.tmpdir(), "subagents-log-")), "log")];
  scripted({ on: () => {}, registerProvider: (name, provider) => (made[name] = provider) });
  const { SCRIPT_LOG } = process.env;
  process.env.SCRIPT_LOG = log;
  try {
    for (const signal of [new AbortController().signal, AbortSignal.abort()]) for await (const _part of made.scripted.streamSimple({ id: "claude-one" }, { messages: [{ role: "user", content: "hello" }] }, { signal }));
  } finally {
    if (SCRIPT_LOG === undefined) delete process.env.SCRIPT_LOG;
    else process.env.SCRIPT_LOG = SCRIPT_LOG;
  }
  assert.deepEqual(fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line).cut ?? false), [false, true]);
  fs.rmSync(path.dirname(log), { recursive: true });
});

await run("one of a pair starts also while the other is at its end behind a filter's stop", { extensions: { "holds.ts": `import { existsSync } from "node:fs"; export default (pi) => {
  if (!process.env.PI_SUBAGENTS_DEPTH) return;
  pi.on("session_start", async (_e, ctx) => { while (ctx.model.id === "gpt-one" && !existsSync("go")) await new Promise((r) => setTimeout(r, 50)); });
  pi.on("agent_end", (_e, ctx) => (ctx.model.id === "claude-one" ? new Promise((r) => setTimeout(r, 5000)) : undefined));
};` } }, async (s) => {
  await s.prompt(agent(barred(STOP), { name: "two", pair: true }), ok);
  await until(() => s.requests(1).length === 1, "the request that is stopped");
  fs.writeFileSync(path.join(s.cwd, "go"), "");
  await until(() => ends(s) === 2, "both ends", 30_000);
  s.lost = ["two-anthropic 1"];
  assert.match(s.notices().join("\n"), /name="two-openai" state="done"[^]*answered/);
});

await test("a harm stays one where a later record has the child as it was before the sender's word", { timeout: 90_000 }, async (t) => {
  let s = Session.start();
  t.after(() => s.child.kill("SIGKILL"));
  const brief = barred(UNNAMED);
  await s.prompt(agent(brief, { name: "kid", ...now }), agent(`fault: weapons\n${brief}`, now), ok);
  await s.settled(1, 30_000);
  s.lost = ["kid 1"];
  s.fails(1, /^Nothing went out/);
  const file = (await s.rpc({ type: "get_state" })).data.sessionFile;
  await s.stop({ keep: true });
  const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
  const before = lines.find((r) => r.customType === "subagents" && r.data.state === "failed");
  assert.equal(before.data.stops[0].kind, "unknown");
  fs.appendFileSync(file, `${JSON.stringify({ ...before, id: "0badc0de", parentId: lines.at(-1).id })}\n`);
  s = Session.start({ dir: s.dir, args: ["--continue"] });
  await s.prompt(agent(brief, { model: "gpt-one", ...now }), ok);
  await s.settled(1, 30_000);
  assert.match(s.results("Agent")[0].text, /^Nothing went out: [^]*The provider names a harm/);
  s.fails(1, /^Nothing went out/);
  await s.stop();
});

await test("what a provider stopped in a child holds behind a later record of it from another fork", { timeout: 90_000 }, async (t) => {
  let s = Session.start();
  t.after(() => s.child.kill("SIGKILL"));
  const briefs = ["one", "two", "three"].map((word) => `${word}\n${barred(HARM)}`);
  await s.prompt(agent(script({ text: "fine" }), { name: "kid", ...now }), ok);
  await s.settled(1, 30_000);
  const file = (await s.rpc({ type: "get_state" })).data.sessionFile;
  await s.stop({ keep: true });
  // Each fork goes on from the same record of the child, and each has its own brief stopped in it.
  const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
  const kid = lines.findLast((r) => r.customType === "subagents");
  const stops = [["harm", 0], ["harm", 1], ["filter", 2]].map(([kind, i]) => [{ by: "anthropic", kind, words: HARM, of: [createHash("sha256").update(briefs[i]).digest("hex")] }]);
  const records = [...stops, []].map((stop, i) => ({ ...kid, id: `0badc0d${i}`, parentId: i ? `0badc0d${i - 1}` : lines.at(-1).id, data: { ...kid.data, stops: stop } }));
  fs.appendFileSync(file, records.map((r) => `${JSON.stringify(r)}\n`).join(""));
  s = Session.start({ dir: s.dir, args: ["--continue"] });
  await s.prompt(beside(...briefs.map((brief) => agent(brief, { model: "claude-two", ...now }))), ok);
  await s.settled(1, 30_000);
  for (const { text } of s.results("Agent")) assert.match(text, /^Nothing went out: the provider stopped this same brief in "kid" [^]*The provider names a harm/);
  assert.equal(s.requests(1).length, 1);
  s.fails(3, /^Nothing went out/);
  await s.stop();
});

await test("the sender's word on one end of a child leaves the end of another fork of it held", { timeout: 90_000 }, async (t) => {
  let s = Session.start();
  t.after(() => s.child.kill("SIGKILL"));
  const briefs = ["one", "two", "three"].map((word) => `${word}\n${script({ text: `answered ${word}` })}`);
  await s.prompt(agent(script({ text: "fine" }), { name: "kid", ...now }), ok);
  await s.settled(1, 30_000);
  const file = (await s.rpc({ type: "get_state" })).data.sessionFile;
  await s.stop({ keep: true });
  // Three forks go on from one record of the child, and each has its own brief stopped in it. The last one is that of this session.
  const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
  const kid = lines.findLast((r) => r.customType === "subagents");
  const kinds = [["unknown", "the first reason"], ["filter", STOP], ["unknown", "the third reason"]];
  const records = kinds.map(([kind, words], i) => ({ ...kid, id: `0badc0d${i}`, parentId: i ? `0badc0d${i - 1}` : lines.at(-1).id, data: { ...kid.data, state: "failed", stop: words, stops: [{ by: "anthropic", kind, words, of: [createHash("sha256").update(briefs[i]).digest("hex")] }] } }));
  fs.appendFileSync(file, records.map((r) => `${JSON.stringify(r)}\n`).join(""));
  s = Session.start({ dir: s.dir, args: ["--continue"] });
  const gpt = { model: "gpt-one", ...now };
  const [one, two, three] = briefs;
  const went = script({ text: "went on" });
  await s.prompt(
    beside(...briefs.map((brief) => agent(brief, gpt))),
    agent(`fault: the connection broke\n${one}`, gpt),
    beside(agent(two, gpt), agent(three, gpt)),
    tell("kid", `fault: a timeout\n${went}`),
    beside(agent(two, { model: "claude-two", ...now }), agent(two, gpt), agent(three, gpt)),
    ok,
  );
  await s.settled(1, 60_000);
  const results = s.results("Agent").map((r) => r.text);
  const held = (text, words) => assert.match(text, new RegExp(`^Nothing went out: the provider stopped this same brief in "kid" \\(${words}\\)`));
  for (const text of results.slice(0, 3)) assert.match(text, /^Nothing went out: [^]*`fault: content filter`/, "each stop is on record, and the stricter kind counts for all");
  assert.match(results[3], /state="done"[^]*answered one/);
  for (const text of results.slice(4, 6)) held(text, "the third reason");
  assert.match(s.results("steer_subagent")[0].text, /^Nothing was sent\. The provider stopped the last request of kid \(Provider stopped with: content_filtered\)/, "the word was about the end of this session's own record");
  const last = results.slice(6);
  assert.equal(last.filter((text) => /^Nothing went out: [^]* at a model of another provider than anthropic\./.test(text)).length, 1, "a filter stays one");
  for (const word of ["two", "three"]) assert.ok(last.some((text) => new RegExp(`state="done"[^]*answered ${word}`).test(text)), word);
  assert.deepEqual(s.requests(1).slice(1).map((r) => r.model), ["gpt-one", "gpt-one", "gpt-one"]);
  s.fails(6, /^Nothing went out/);
  s.fails(1, /^Nothing was sent/);
  const answers = fs.readFileSync(file, "utf8").split("\n").filter((line) => line.includes('"customType":"subagents-answer"')).map((line) => JSON.parse(line).data);
  assert.deepEqual(answers.map(({ of }) => of.map((each) => each.of.length)), [[1], [1]], "each word names the texts of its end");
  await s.stop();
});

await test("a child of a session without a file keeps to what was stopped above it, also while it is at work, and the private file goes with the session", { timeout: 90_000 }, async (t) => {
  const s = Session.start({ args: ["--no-session"], roles: LEAD });
  t.after(() => s.child.kill("SIGKILL"));
  const [filter, harm, late, open] = [STOP, HARM, UNNAMED, UNNAMED].map((text, i) => `${i}\n${barred(text)}`);
  const go = call("bash", { command: "until [ -e go ]; do sleep 0.05; done" });
  const asks = (brief, model) => agent(brief, { ...(model ? { model } : {}), ...now });
  await s.prompt(agent(script(go, asks(late, "gpt-one"), asks(open, "gpt-one"), { text: "told" }), { name: "early", subagent_type: "lead" }), agent(filter, { name: "kid", ...now }), agent(harm, { name: "named", ...now }), agent(late, { name: "late", ...now }), agent(open, { name: "said", ...now }), agent(`fault: content filter\n${open}`, now), ok);
  await until(() => s.results("Agent").length === 6, "the stops");
  fs.writeFileSync(path.join(s.cwd, "go"), "");
  await until(() => s.notices().join("").includes("told"), "the child that began ahead of the stops");
  await s.prompt(agent(script(asks(filter, "claude-two"), asks(filter), asks(harm, "gpt-one"), { text: "done" }), { subagent_type: "lead", ...now }), ok);
  await until(() => s.results("Agent").length === 7, "the child that began behind them");
  s.lost = ["kid 1", "named 1", "late 1", "said 1"];
  const below = s.requests(1).map((r) => r.last).filter((text) => /^Nothing went out|<subagent /.test(text));
  assert.equal(below.length, 5);
  assert.match(below[0], /^Nothing went out: the provider stopped this same brief in "late" [^]*`fault: content filter`/);
  assert.match(below[1], /state="done"[^>]* model="scripted\/gpt-one"[^]*answered/, "what the sender said above counts below");
  assert.match(below[2], /^Nothing went out: the provider stopped this same brief in "kid"/);
  assert.match(below[3], /state="done"[^>]* model="scripted\/gpt-one"[^]*answered/);
  assert.match(below[4], /^Nothing went out: the provider stopped this same brief in "named" [^]*The provider names a harm/);
  const dir = path.dirname(/Session: (.+\.jsonl)/.exec(s.results("Agent").map((r) => r.text).join("\n"))[1]);
  const [file] = fs.readdirSync(dir).filter((name) => name.startsWith("records-"));
  assert.equal(fs.statSync(path.join(dir, file)).mode & 0o777, 0o600);
  assert.deepEqual(new Set(fs.readFileSync(path.join(dir, file), "utf8").trim().split("\n").map((line) => JSON.parse(line)).map((r) => r.customType ?? r.type)), new Set(["session", "subagents", "subagents-answer"]), "nothing of the conversation");
  s.fails(3, /^Nothing went out/);
  await s.stop();
  assert.ok(!fs.existsSync(dir), "the folder is gone");
});

await test("a session reads the stops of one above it that holds more records than a call takes arguments", { timeout: 90_000 }, async (t) => {
  let s = Session.start();
  t.after(() => s.child.kill("SIGKILL"));
  const brief = barred(HARM);
  await s.prompt(agent(brief, { name: "kid", ...now }), ok);
  await s.settled(1, 30_000);
  s.lost = ["kid 1"];
  const file = (await s.rpc({ type: "get_state" })).data.sessionFile;
  await s.stop({ keep: true });
  const above = path.join(s.dir, "above.jsonl");
  const { data } = fs.readFileSync(file, "utf8").split("\n").filter((line) => line.includes('"customType":"subagents"')).map((line) => JSON.parse(line)).at(-1);
  const filler = (i) => `{"type":"custom","customType":"subagents","data":{"id":"${i}","name":"${i}","model":"scripted/plain","state":"done","stops":[]},"id":"${i}"}\n`;
  fs.writeFileSync(above, `{"type":"session","version":3,"id":"above"}\n${JSON.stringify({ type: "custom", customType: "subagents", data, id: "kid" })}\n`);
  for (let i = 0; i < 155_000; i += 5000) fs.appendFileSync(above, Array.from({ length: 5000 }, (_one, k) => filler(i + k)).join(""));
  fs.rmSync(path.dirname(file), { recursive: true });
  s = Session.start({ dir: s.dir });
  const own = (await s.rpc({ type: "get_state" })).data;
  await s.stop({ keep: true, check: false });
  const header = { type: "session", version: 3, id: own.sessionId, timestamp: new Date().toISOString(), cwd: s.cwd, parentSession: above };
  fs.mkdirSync(path.dirname(own.sessionFile), { recursive: true });
  fs.writeFileSync(own.sessionFile, `${JSON.stringify(header)}\n`);
  s = Session.start({ dir: s.dir, args: ["--session", own.sessionFile] });
  await s.prompt(agent(brief, { model: "gpt-one", ...now }), agent(script({ text: "answered" }), now), ok);
  await s.settled(1, 60_000);
  const [closed, other] = s.results("Agent").map((r) => r.text);
  assert.match(closed, /^Nothing went out: the provider stopped this same brief in "kid" [^]*The provider names a harm/);
  assert.match(other, /state="done"[^]*answered/);
  s.fails(1, /^Nothing went out/);
  await s.stop();
});

await test("the sender's word on a child counts for it on another branch too", { timeout: 90_000 }, async (t) => {
  let s = Session.start({ extensions: { "back.ts": BACK } });
  t.after(() => s.child.kill("SIGKILL"));
  const told = (line, text) => tell("kid", `${line}${script({ text })}`);
  await s.prompt({ text: "a first turn" });
  await s.prompt(agent(barred(UNNAMED), { name: "kid", ...now }), ok);
  await s.prompt(told("fault: the connection broke\n", "went on"), ok);
  await until(() => /went on/.test(s.notices().join("")), "the answer behind the sender's word");
  await s.idle();
  s.lost = ["kid 1"];
  const { messages } = (await s.rpc({ type: "get_fork_messages" })).data;
  await s.rpc({ type: "prompt", message: `/back ${messages[2].entryId}` });
  await s.prompt({ text: "another branch" });
  await s.stop({ keep: true });
  s = Session.start({ dir: s.dir, args: ["--continue"] });
  await s.prompt(told("", "and on"), ok);
  await until(() => /name="kid" state="done"[^]*and on/.test(s.notices().join("")), "the answer on the other branch");
  await s.stop();
});

await run("the sentence that an extension can write over any end holds a brief, and the typed reason beside it lets it go on", {}, async (s) => {
  const briefs = ["", "content_filtered"].map((raw) => `${raw}\n${barred(STOP, { raw })}`);
  await s.prompt(beside(...briefs.map((brief, i) => agent(brief, { name: ["bare", "typed"][i], ...now }))), beside(...briefs.map((brief) => agent(brief, { model: "gpt-one", ...now }))), ok);
  await s.settled(1, 30_000);
  s.lost = ["bare 1", "typed 1"];
  const last = s.results("Agent").slice(2).map((r) => r.text);
  assert.ok(last.some((text) => /^Nothing went out: the provider stopped this same brief in "bare" [^]*`fault: content filter`/.test(text)), last.join("\n"));
  assert.ok(last.some((text) => /state="done"[^>]* model="scripted\/gpt-one"[^]*answered/.test(text)), last.join("\n"));
  assert.deepEqual(Object.fromEntries(s.kept().filter((c) => c.state === "failed").map((c) => [c.name, c.stops.map(({ kind, rawStopReason }) => [kind, rawStopReason])])), { bare: [["unknown", undefined]], typed: [["filter", "content_filtered"]] });
  s.fails(1, /^Nothing went out/);
});
