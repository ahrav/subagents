import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { Session, agent, alive, call, script, sleep, until } from "./support/session.mjs";

const RELOAD = `export default (pi) => pi.registerCommand("again", { description: "reload", handler: async (_a, ctx) => { await ctx.reload(); } });`;
const childText = (s) => s.requests(1).map((r) => r.last);

async function run(name, options, body) {
  await test(name, { concurrency: false, timeout: 90_000 }, async () => {
    const s = Session.start(options);
    try {
      await body(s);
    } catch (error) {
      error.message += `\nnotices: ${JSON.stringify(s.notices()).slice(0, 2500)}`;
      error.message += `\nstderr: ${s.stderr.slice(-1500)}\nlast: ${JSON.stringify(s.records.slice(-4)).slice(0, 2000)}`;
      throw error;
    } finally {
      await s.stop();
    }
  });
}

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

await run("one failing child leaves its siblings running, and a failure keeps the partial text", {}, async (s) => {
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
  assert.match(parent[2].last, /early bird/);
});

await run("steering reaches a child at its next step", {}, async (s) => {
  await s.prompt(agent(script(call("bash", { command: "sleep 1.5" }), { text: "first" }), { name: "kid" }), { text: "ok" });
  await until(() => s.requests(1).length === 1, "the child's first request");
  await s.prompt(call("steer_subagent", { agent_id: "kid", message: "also look left" }), { text: "sent" });
  await until(() => s.notices().length === 1, "the result");
  assert.match(s.results("steer_subagent")[0].text, /reads the message at its next step/);
  assert.ok(childText(s).some((t) => t.includes("also look left")));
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
});

await run("a message to a finished child goes on in its session", {}, async (s) => {
  await s.prompt(agent(script({ text: "pass one" }), { name: "kid" }), { text: "ok" });
  await until(() => s.notices().length === 1, "the first result");
  await s.settled(2);
  await s.prompt(call("steer_subagent", { agent_id: "kid", message: script({ text: "pass two" }) }), { text: "ok" });
  await until(() => s.notices().length === 2, "the second result");
  assert.match(s.notices()[1], /pass two/);
  const dir = path.dirname(s.records.find((r) => r.type === "response" && r.data?.sessionFile)?.data.sessionFile ?? (await s.rpc({ type: "get_state" })).data.sessionFile);
  const files = fs.readdirSync(dir, { recursive: true }).filter((f) => /kid-[0-9a-f]+\.jsonl$/.test(f));
  assert.equal(files.length, 1);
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
  await s.prompt(call("steer_subagent", { agent_id: "kid", message: "no longer needed", mode: "stop" }), { text: "ok" });
  await s.settled(2);
  assert.match(s.results("steer_subagent")[0].text, /state="stopped"[^]*no longer needed/);
  await until(() => !alive(pid), "the grandchild's end", 7000);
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
  await s.settled(1);
  await sleep(2500);
  assert.equal(s.requests(0).length, 2, "nothing woke the session");
  await s.prompt({ text: "back" });
  await s.settled(2);
  assert.equal(s.notices().length, 1);
  assert.equal(s.requests(0).length, 3);
});

await run("a child outlives a reload and its result still arrives", { extensions: { "again.ts": RELOAD } }, async (s) => {
  await s.prompt(agent(script(call("bash", { command: "sleep 2.5" }), { text: "still here" }), { name: "kid" }), { text: "ok" });
  await until(() => s.requests(1).length === 1, "the child's first request");
  await s.settled(1);
  const { pid } = s.requests(1)[0];
  await s.rpc({ type: "prompt", message: "/again" });
  assert.ok(alive(pid));
  await until(() => s.notices().length === 1, "the result after the reload");
  assert.match(s.notices()[0], /still here/);
});

await test("a child ends when its parent is killed", { timeout: 60_000 }, async () => {
  const s = Session.start();
  await s.prompt(agent(script(call("bash", { command: "sleep 300" }))), { text: "ok" });
  await until(() => s.requests(1).length === 1, "the child's first request");
  const { pid } = s.requests(1)[0];
  s.child.kill("SIGKILL");
  await until(() => !alive(pid), "the child's end", 10_000);
  await s.stop();
});

await test("quitting stops children, and the next run of the session can continue them", { timeout: 60_000 }, async () => {
  const s = Session.start();
  await s.prompt(agent(script(call("bash", { command: "sleep 300" })), { name: "kid" }), { text: "ok" });
  await until(() => s.requests(1).length === 1, "the child's first request");
  const { pid } = s.requests(1)[0];
  await s.stop({ keep: true });
  await until(() => !alive(pid), "the child's end", 7000);
  const again = Session.start({ dir: s.dir, args: ["--continue"] });
  await again.prompt(call("get_subagent_result", {}), call("Agent", { description: "go on", resume: "kid", prompt: script({ text: "continued" }) }), { text: "ok" });
  await until(() => again.notices().length === 1, "the result");
  assert.match(again.results("get_subagent_result")[0].text, /kid: stopped/);
  assert.match(again.notices()[0], /continued/);
  await again.stop();
});

await run("a silent model is a failure after the stall limit; a long tool run is not", { config: { stallMinutes: 0.1 } }, async (s) => {
  await s.prompt({
    tools: [
      { name: "Agent", arguments: { description: "x", name: "silent", prompt: script({ text: "one", ...call("bash", { command: "true" }) }, { hang: true }) } },
      { name: "Agent", arguments: { description: "x", name: "busy", prompt: script(call("bash", { command: "sleep 8" }), { text: "patience" }) } },
    ],
  });
  await until(() => s.notices().join("").match(/<subagent /g)?.length === 2, "both results");
  assert.match(s.notices().join("\n"), /name="silent" state="failed"[^]*sent nothing/);
  assert.match(s.notices().join("\n"), /name="busy" state="done"[^]*patience/);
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

await run("a print run stays until its children are through", { }, async (s) => {
  const { spawnSync } = await import("node:child_process");
  const root = path.resolve(import.meta.dirname, "..");
  const out = spawnSync(process.execPath, [path.join(root, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js"), "-p", "-e", path.join(root, "src/index.ts"), "--model", "scripted/claude-one", script(agent(script({ text: "child done", delayMs: 500 })), { text: "launched" }, { text: "final words" })], { cwd: s.cwd, encoding: "utf8", timeout: 30_000, env: { ...process.env, PI_CODING_AGENT_DIR: s.agentDir, SCRIPT_LOG: s.log, PI_OFFLINE: "1", AWS_PROFILE: "", AWS_EC2_METADATA_DISABLED: "true", AWS_CONFIG_FILE: "/dev/null", AWS_SHARED_CREDENTIALS_FILE: "/dev/null" } });
  assert.deepEqual([out.status, out.signal, out.error], [0, null, undefined], out.stderr);
  assert.match(out.stdout, /final words/, out.stderr);
  assert.ok(s.requests(0).some((r) => r.last.includes("child done")));
});
