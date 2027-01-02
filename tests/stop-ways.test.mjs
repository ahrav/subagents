import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import subagents from "../src/index.ts";
import { agent, call, run, script, Session, sleep, until } from "./support/session.mjs";

const STOP = "Provider stopped with: content_filtered";
const FILTER = "Provider finish_reason: content_filter";
const now = { run_in_background: false };
const ok = { text: "ok" };
const beside = (...steps) => ({ tools: steps.flatMap(({ tools }) => tools) });
const filler = "filler ".repeat(1200);
const full = { text: `answered ${"at length ".repeat(12)}`, tokens: 5000 };
const settings = { enabledModels: ["scripted/*"], retry: { baseDelayMs: 1500, maxRetries: 3 }, compaction: { reserveTokens: 199_000, keepRecentTokens: 10 } };

const LATER = `import { existsSync, writeFileSync } from "node:fs";
export default (pi) => process.env.PI_SUBAGENTS_DEPTH && pi.on("session_before_compact", (e) => {
  if (existsSync("once") || !JSON.stringify(e.branchEntries).includes("later\\\\nSCRIPT")) return undefined;
  writeFileSync("once", "");
  return { cancel: true };
});`;
await run("a summary that a provider stopped goes out once, and the pass and each later one say so", { settings, extensions: { "later.ts": LATER } }, async (s) => {
  const kids = {
    filter: [full, { error: FILTER }],
    typed: [full, { error: STOP }],
    untold: [full, { error: "Output blocked by content filtering policy" }],
    harm: [full, { error: "429 Too many requests: weapon_content" }],
    overflow: [{ error: "prompt is too long: 250000 tokens > 200000 maximum" }, { error: FILTER }],
    later: [full, { error: FILTER }],
    throttle: [full, { error: "429 rate limit", times: 1, text: "a summary" }],
    fault: [full, { error: "boom" }],
  };
  const steps = { filter: /Give the same brief at once/, typed: /Give the same brief at once/, untold: /These words do not say for what/, harm: /The provider names a harm/, overflow: /Give the same brief at once/ };
  const stopped = Object.keys(steps);
  await s.prompt(beside(...Object.entries(kids).map(([name, [end, summary]]) => agent(`${name}\n${script({ ...end, summary })}\n${filler}`, { name, ...now }))), ok);
  await s.settled(1, 60_000);
  const more = (...names) => beside(...names.map((name) => agent("more", { resume: name, ...now })));
  await s.prompt(more(...stopped, "later"), more("throttle", "fault"), ok);
  await s.settled(2, 60_000);
  s.lost = [...stopped.map((name) => `${name} 1`), "later 2"];
  s.fails(stopped.length, /^Nothing was sent\. The provider stopped the last request of /);
  const results = s.results("Agent").map((r) => r.text);
  const sent = (name) => s.requests(1).filter((r) => r.summary && r.last.includes(`${name}\nSCRIPT:`)).length;
  assert.deepEqual(Object.fromEntries(Object.keys(kids).map((name) => [name, sent(name)])), { filter: 1, typed: 1, untold: 1, harm: 1, overflow: 1, later: 1, throttle: 2, fault: 2 });
  assert.equal(s.requests(1).filter((r) => !r.summary && r.last === "more").length, 2, "the two that no provider stopped");
  assert.match(results.findLast((text) => text.includes(`name="later"`)), /state="failed"[^]*the provider stopped a summary of its session: /);
  for (const name of Object.keys(kids)) {
    const first = results.find((text) => text.includes(`name="${name}"`));
    if (stopped.includes(name)) assert.match(first, new RegExp(`state="failed"[^]*It failed: the provider stopped a summary of its session: [^]*${steps[name].source}${name === "overflow" ? "" : "[^]*Its last words:\\s+answered at length"}`), name);
    else assert.match(first, /state="done"[^]*answered/, name);
  }
});

const MOVES = `export default (pi) => {
  if (!process.env.PI_SUBAGENTS_DEPTH) return;
  const move = (ctx, id) => pi.setModel(ctx.modelRegistry.find("scripted", id));
  pi.on("before_agent_start", async (e, ctx) => {
    const to = /^go to (\\S+)/.exec(e.prompt ?? "")?.[1];
    if (to) await move(ctx, to);
  });
  pi.on("agent_before_settle", async (e, ctx) => {
    if (ctx.model.id !== "claude-one" || !e.entries || !JSON.stringify(ctx.sessionManager.getBranch().at(-1)).includes("content_filtered")) return undefined;
    await move(ctx, "gpt-one");
    return { entries: [...e.entries, { type: "custom_message", customType: "again", content: "again", display: false }], continue: true };
  });
};`;

await run("a stopped summary counts for the provider that stopped it, also where an extension has changed the model", { settings, extensions: { "moves.ts": MOVES } }, async (s) => {
  const brief = `a brief\n${script({ error: STOP, at: "claude", ...full, summary: { error: FILTER, at: "gpt", text: "a summary" } }, full)}\n${filler}`;
  await s.prompt(agent(brief, { name: "kid", ...now }), agent(brief, { model: "gpt-one", ...now }), agent(brief, { model: "claude-two", ...now }), agent(brief, { name: "third", ...now }), ok);
  await s.settled(1, 60_000);
  s.lost = ["kid 1"];
  s.fails(2, /^Nothing went out/);
  const [kid, , , third] = s.results("Agent").map((r) => r.text);
  assert.match(kid, /state="failed"[^]*the provider stopped a summary of its session/);
  assert.match(third, /state="done"[^>]* model="scripted\/plain"/);
  assert.deepEqual(s.requests(1).filter((r) => !r.summary).map((r) => r.model), ["claude-one", "gpt-one", "plain"]);
});

await run("a child that goes on begins with the stops that its parent has on record", { extensions: { "moves.ts": MOVES } }, async (s) => {
  const ends = script({ error: "Output blocked by content filtering policy" });
  await s.prompt(agent(`go to claude-one\n${ends}`, { name: "kid", model: "gpt-one", ...now }), agent(`fault: content filter\ngo to claude-two\n${script({ text: "went back" })}`, { resume: "kid", ...now }), ok);
  await s.settled(1, 30_000);
  s.lost = ["kid 1", "kid 2"];
  assert.deepEqual(s.requests(1).map((r) => r.model), ["claude-one"]);
});

await run("a message that came while a summary was on its way is not held by the stop of that summary, and the brief is", { settings }, async (s) => {
  const brief = `a brief\n${script({ ...full, ...call("bash", { command: "until [ -e tool ]; do sleep 0.05; done" }), summary: { error: "Output blocked by content filtering policy", until: "go" } }, { text: "through" })}\n${filler}`;
  const [late, early] = [script({ text: "answered late" }), script({ text: "answered early" })];
  await s.prompt(agent(brief, { name: "kid" }), ok);
  await until(() => s.requests(1).length === 1, "the request of the brief");
  await s.prompt(call("steer_subagent", { agent_id: "kid", message: early }), ok);
  await until(() => s.results("steer_subagent").length === 1, "the message ahead of the summary");
  fs.writeFileSync(path.join(s.cwd, "tool"), "");
  await until(() => s.requests(1).some((r) => r.summary), "the summary");
  await s.prompt(call("steer_subagent", { agent_id: "kid", message: late }), ok);
  await until(() => s.results("steer_subagent").length === 2, "the message");
  fs.writeFileSync(path.join(s.cwd, "go"), "");
  await until(() => s.notices().join("").includes('name="kid"'), "the end of the child");
  s.lost = ["kid 1"];
  for (const { text } of s.results("steer_subagent")) assert.match(text, /reads the message at its next step/);
  assert.match(s.notices().join(""), /name="kid" state="failed"[^]*the provider stopped a summary of its session[^]*2 message\(s\) to it were not read/);
  await s.prompt(beside(agent(late, { name: "fresh", ...now }), agent(brief, { model: "gpt-one", ...now }), agent(early, now)), ok);
  await until(() => s.results("Agent").length === 4, "the calls behind it", 30_000);
  const last = s.results("Agent").slice(1).map((r) => r.text);
  assert.ok(last.some((text) => /name="fresh" state="done"[^]*answered late/.test(text)), last.join("\n"));
  assert.equal(last.filter((text) => /^Nothing went out: the provider stopped this same brief in "kid" /.test(text)).length, 1, "the brief stays held");
  assert.ok(last.some((text) => /state="done"[^]*answered early/.test(text)), last.join("\n"));
  assert.equal(s.requests(1).filter((r) => r.last === late || r.last === early).length, 2);
  s.fails(1, /^Nothing went out/);
});

const ROUTER = `export default (pi) => pi.registerVirtualModel({
  provider: "scripted", id: "auto", name: "auto", thinkingLevels: ["high"],
  route: ({ thinkingLevel }, ctx) => ({ model: ctx.modelRegistry.find("scripted", "claude-one"), thinkingLevel }),
});`;
await run("a router is no way back to the provider that stopped a brief", { settings: { enabledModels: ["scripted/auto", "scripted/*"] }, extensions: { "router.ts": ROUTER } }, async (s) => {
  const brief = script({ error: STOP, at: "claude", text: "answered" });
  const auto = { model: "scripted/auto", ...now };
  await s.prompt(agent(brief, { name: "kid", ...auto }), agent(brief, auto), agent("more", { resume: "kid", ...now }), agent(brief, { name: "next", ...now }), ok);
  await s.settled(1, 40_000);
  const [kid, again, more, next] = s.results("Agent").map((r) => r.text);
  assert.match(kid, /state="failed"[^]*Provider stopped with: content_filtered/);
  assert.match(again, /^Nothing went out: the provider stopped this same brief in "kid"/);
  assert.match(more, /its brief did not go out\. The provider stopped what kid would send to scripted\/auto/);
  assert.match(next, /name="next" state="done"[^>]* model="scripted\/gpt-one"/);
  assert.deepEqual(s.requests(1).map((r) => r.model), ["claude-one", "gpt-one"]);
  s.fails(1, /^Nothing went out/);
  s.lost = ["kid 1", "kid 2"];
});

/** Keeps a child at work behind a run. */
const SLOW = `import { writeFileSync } from "node:fs";
export default (pi) => process.env.PI_SUBAGENTS_DEPTH && pi.on("agent_before_settle", () => (writeFileSync("slow", ""), new Promise((r) => setTimeout(r, 60_000))));`;
test("a stopped summary stands on record also where the session is killed ahead of the end of that pass", { timeout: 90_000 }, async (t) => {
  let s = Session.start({ settings, extensions: { "slow.ts": SLOW } });
  t.after(() => s.child.kill("SIGKILL"));
  await s.prompt(agent(`a brief\n${script({ ...full, summary: { error: FILTER } })}\n${filler}`, { name: "kid" }), ok);
  await until(() => fs.existsSync(path.join(s.cwd, "slow")), "the end of the child's run");
  await sleep(300);
  s.lost = ["kid 1"];
  await s.kill();
  await s.stop({ keep: true });
  fs.rmSync(path.join(s.agentDir, "extensions/slow.ts"));
  s = Session.start({ dir: s.dir, args: ["--continue"] });
  await s.prompt(agent("more", { resume: "kid", ...now }), ok);
  await s.settled(1, 30_000);
  assert.match(s.results("Agent")[0].text, /^Nothing was sent\. The provider stopped the last request of kid \(Provider finish_reason: content_filter\)/);
  assert.equal(s.requests(1).length, 2, "the brief and one summary");
  s.fails(1, /^Nothing was sent/);
  s.lost = ["kid 1"];
  await s.stop();
});

test("a stop in a child's process holds the session that had it and its forks, and no other session", { timeout: 90_000 }, async (t) => {
  const s = Session.start({ env: { PI_SUBAGENTS_DEPTH: "1" } });
  t.after(() => s.child.kill("SIGKILL"));
  const state = async () => (await s.rpc({ type: "get_state" })).data;
  const ends = [];
  const ask = async (text) => {
    const before = s.requests(1).length;
    await s.prompt({ text });
    await s.idle();
    ends.push([text, s.records.findLast((r) => r.type === "message_end" && r.message.role === "assistant").message.stopReason, s.requests(1).length - before]);
  };
  await ask("first");
  await s.prompt({ error: STOP });
  await s.idle();
  const { sessionFile, sessionId } = await state();
  await ask("held");
  await s.rpc({ type: "new_session" });
  assert.notEqual((await state()).sessionId, sessionId);
  await ask("unrelated");
  await s.rpc({ type: "switch_session", sessionPath: sessionFile });
  await ask("back");
  const { messages } = (await s.rpc({ type: "get_fork_messages" })).data;
  await s.rpc({ type: "fork", entryId: messages[1].entryId });
  await ask("fork ahead of the stop");
  const fork = (await state()).sessionFile;
  await s.rpc({ type: "new_session" });
  await ask("unrelated again");
  await s.rpc({ type: "switch_session", sessionPath: fork });
  await ask("the fork again");
  assert.deepEqual(ends, [["first", "stop", 1], ["held", "aborted", 0], ["unrelated", "stop", 1], ["back", "aborted", 0], ["fork ahead of the stop", "aborted", 0], ["unrelated again", "stop", 1], ["the fork again", "aborted", 0]]);
  s.broken = ["error", "aborted", "aborted", "aborted", "aborted"];
  await s.stop();
});

test("each request that pi can send for a stopped child asks first, and a reload keeps the stops", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-ways-"));
  const given = { PI_SUBAGENTS_DEPTH: "1", PI_CODING_AGENT_DIR: dir, PI_SUBAGENTS_STOPS: `kid ${JSON.stringify([{ by: "anthropic", kind: "filter", words: "", of: [] }])}` };
  const before = Object.fromEntries(Object.keys(given).map((name) => [name, process.env[name]]));
  const forget = () => ["held", "loaded", "parked"].forEach((name) => delete globalThis[Symbol.for(`subagents.${name}`)]);
  t.after(() => {
    forget();
    for (const name of Object.keys(given)) delete process.env[name];
    Object.assign(process.env, Object.fromEntries(Object.entries(before).filter(([, value]) => value !== undefined)));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  Object.assign(process.env, given);
  const model = (id, api = "scripted") => ({ id, api, provider: "scripted" });
  const [claude, gpt, router] = [model("claude-one"), model("gpt-one"), model("auto", "pi-virtual")];
  const told = [];
  let [handlers, cuts, id] = [new Map(), 0, "kid"];
  const emit = async (name, event, at = gpt) => {
    const sessionManager = { getHeader: () => ({ id }), getSessionId: () => id, getBranch: () => [], getEntries: () => [], getSessionFile: () => undefined };
    const ctx = { cwd: dir, mode: "rpc", hasUI: false, model: at, scopedModels: [], isIdle: () => true, isProjectTrusted: () => false, hasPendingMessages: () => false, abort: () => void (cuts += 1), ui: { setStatus: (_key, text) => void (text?.startsWith("{") && told.push(JSON.parse(text))) }, sessionManager };
    const answers = [];
    for (const handler of handlers.get(name) ?? []) answers.push(await handler(event, ctx));
    return answers.find((answer) => answer?.cancel || answer?.action === "stop") !== undefined;
  };
  const load = (reason) => {
    handlers = new Map();
    const own = { events: { emit() {}, on() {} }, on: (name, handler) => void handlers.set(name, [...(handlers.get(name) ?? []), handler]) };
    subagents(new Proxy(own, { get: (target, key) => target[key] ?? (() => undefined) }));
    return emit("session_start", { reason });
  };
  const ways = { turn_start: {}, context: { messages: [] }, session_before_compact: {}, session_before_tree: { preparation: { userWantsSummary: true } }, cache_warming_decision: {} };
  const heldAt = async (at) => {
    const held = [];
    for (const [name, event] of Object.entries(ways)) {
      cuts = 0;
      if ((await emit(name, event, at)) || cuts) held.push(name);
    }
    return held;
  };
  const [all, each] = [Object.keys(ways), Object.keys(ways).slice(1)];
  await load("startup");
  assert.deepEqual([await heldAt(claude), await heldAt(gpt), await heldAt(router)], [each, [], all]);
  assert.equal(await emit("session_before_tree", { preparation: { userWantsSummary: false } }, claude), false);
  await emit("session_before_compact", {});
  await emit("session_compact_failed", { reason: "manual", errorMessage: "Compaction failed: Turn prefix summarization failed: boom" });
  assert.deepEqual([await heldAt(gpt), told.filter(({ type }) => type === "summary")], [[], []]);
  await emit("session_before_compact", {});
  await emit("session_compact_failed", { reason: "manual", errorMessage: `Compaction failed: Turn prefix summarization failed: ${FILTER}` }, model("plain"));
  assert.deepEqual(told.filter(({ type }) => type === "summary"), [{ type: "summary", end: { stopReason: "error", errorMessage: FILTER, api: "scripted", model: "gpt-one" } }]);
  assert.deepEqual([await heldAt(claude), await heldAt(gpt), await heldAt(model("plain"))], [each, each, []]);
  await emit("session_shutdown", { reason: "reload" });
  await load("reload");
  assert.deepEqual([await heldAt(claude), await heldAt(gpt), await heldAt(model("plain"))], [each, each, []]);
  await emit("session_shutdown", { reason: "quit" });
  forget();
  id = "another";
  await load("startup");
  assert.deepEqual(await heldAt(claude), []);
  await emit("session_shutdown", { reason: "quit" });
});
