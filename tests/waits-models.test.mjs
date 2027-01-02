import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { Session, agent, alive, call, entry, pi, run, script, sleep, until } from "./support/session.mjs";

await run("a wait wakes the session once with the output", {}, async (s) => {
  await s.prompt(call("wait_for", { command: "sleep 1; echo built", label: "the build" }), { text: "waiting" });
  await s.settled(1);
  assert.equal(s.notices().length, 0);
  await s.settled(2);
  assert.match(s.notices()[0], /label="the build"[^]*The command ended:[^]*built/);
  await sleep(300);
  assert.equal(s.count("agent_settled"), 2);
});

/** Writes the time at which the call with a limit comes, ahead of its start, and that of the first notice. */
const CLOCK = `import * as fs from "node:fs"; export default (pi) => {
  const write = () => fs.appendFileSync(process.env.SCRIPT_LOG + ".clock", performance.now() + "\\n");
  pi.on("tool_call", (e) => void (e.toolName === "wait_for" && e.input.label === "limit" && write()));
  pi.on("message_end", (e) => void (e.message.role === "custom" && write()));
};`;

await run("a repeated check wakes at its first success, a watch at its first change, a limit when time is up", { extensions: { "clock.ts": CLOCK } }, async (s) => {
  const wait = (args) => ({ name: "wait_for", arguments: args });
  await s.prompt({ tools: [wait({ command: "cat flag", label: "check", every: 5 }), wait({ command: "ls | wc -l", label: "watch", every: 5, until: "change" }), wait({ command: "echo soon; sleep 60", label: "limit", minutes: 0.02 })] }, { text: "waiting" });
  await until(() => s.notices().some((n) => n.includes('label="limit"')), "the limit");
  const [from, to] = fs.readFileSync(`${s.log}.clock`, "utf8").trim().split("\n").map(Number);
  assert.ok(to - from >= 1200, "from the call to the notice, by the session's own clock");
  assert.equal(s.notices().length, 1);
  assert.match(s.notices()[0], /time limit of 0\.02 minute\(s\) passed first, in run 1, and the command was ended\. Its output:\nsoon/);
  fs.writeFileSync(path.join(s.cwd, "flag"), "ready");
  await until(() => s.notices().join("").match(/<wait /g)?.length === 3, "both others");
  assert.match(s.notices().join("\n"), /label="check"[^]*?succeeded at run 2:[^]*?ready/);
  assert.match(s.notices().join("\n"), /label="watch"[^]*?changed at run 2/);
  s.fails(1, /^cat: flag: No such file/);
  s.fails(1, /^soon\n+Command aborted/);
});

await run("a wait passes the guards of bash and can be cancelled", { extensions: { "guard.ts": `export default (pi) => pi.on("tool_call", (e) => e.toolName === "bash" && e.input.command.includes("forbidden") ? { block: true, reason: "guard says no" } : undefined);` } }, async (s) => {
  const pid = path.join(s.cwd, "pid");
  await s.prompt({ tools: [{ name: "wait_for", arguments: { command: "echo forbidden" } }, { name: "wait_for", arguments: { command: "echo $$ > pid; exec sleep 30" } }] }, { text: "ok" });
  await until(() => fs.existsSync(pid) && fs.readFileSync(pid, "utf8").trim(), "the command");
  await s.prompt(call("wait_for", { cancel: "wait-2" }), call("wait_for", { command: "true", every: 2_592_000 }), call("wait_for", { command: "echo forbidden", every: 5 }), { text: "ok" });
  await until(() => s.notices().join("").match(/<wait /g)?.length === 2, "the refusals, that of a repeated check at its first run");
  assert.match(s.notices()[0], /did not run:[^]*guard says no/);
  await until(() => s.results("wait_for").length === 5, "the cancellation");
  assert.match(s.results("wait_for")[2].text, /wait-2 is cancelled/);
  await until(() => !alive(Number(fs.readFileSync(pid, "utf8"))), "the end of the command", 7000);
  assert.match(s.results("wait_for")[3].text, /24 days at most/);
  s.fails(2, /^guard says no/);
  s.fails(1, /^Command aborted/);
  s.fails(1, /24 days at most/);
});

/** A session whose temporary files lie in a folder of its own. */
function apart(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "subagents-logs-")));
  const tmp = path.join(dir, "tmp");
  fs.mkdirSync(tmp);
  const s = Session.start({ dir, env: { TMPDIR: tmp } });
  t.after(() => s.child.kill("SIGKILL"));
  /** Each file below that folder that pi or this package wrote. */
  const logs = () => fs.readdirSync(tmp, { recursive: true }).filter((name) => name.endsWith(".log")).map((name) => path.join(tmp, name));
  return { s, logs };
}
/** A log whose failure stands in line 420, with `width` signs in each line. */
const log = (width) => `node -e 'for (let i = 1; i <= 600; i++) console.log(i === 420 ? "not ok 420 the one that failed" : ("ok " + i).padEnd(${width}, "."))'`;
const named = (notice) => /characters left out; the whole output is in (\S+) \.\.\.\]/.exec(notice)?.[1];

await test("a wait names a file with the whole output, for the user alone and until the session ends, or the one that pi has kept", { timeout: 90_000 }, async (t) => {
  const { s, logs } = apart(t);
  await s.prompt({ tools: [["short", log(33)], ["failed", `${log(33)}; exit 3`], ["long", log(200)], ["cut", `${log(200)}; sleep 60`, 0.05], ["edge", `node -e 'process.stdout.write("\\uFEFF" + "a".repeat(51200))'`], ["small", "seq 200"], ["blanks", `printf "  "; ${log(33)}; echo`]].map(([label, command, minutes]) => ({ name: "wait_for", arguments: { label, command, ...(minutes ? { minutes } : {}) } })) }, { text: "waiting" });
  await until(() => s.notices().join("").match(/<\/wait>/g)?.length === 7, "each output");
  const [short, failed, long, cut, edge, small, blanks] = ["short", "failed", "long", "cut", "edge", "small", "blanks"].map((label) => s.notices().join("\n").match(new RegExp(`<wait id="[^"]*" label="${label}">[^]*?</wait>`))[0]);
  for (const text of [short, failed, long, cut]) assert.doesNotMatch(text, /not ok 420/);
  for (const text of [short, failed, long, cut]) assert.match(fs.readFileSync(named(text), "utf8"), /^ok 1\.[^]*\nnot ok 420 the one that failed\n[^]*\nok 600\./);
  assert.match(failed, /Command exited with code 3\n<\/wait>$/);
  assert.match(fs.readFileSync(named(failed), "utf8"), /\nok 600\.+\n$/);
  assert.match(fs.readFileSync(named(blanks), "utf8"), /^  ok 1\.[^]*\nok 600\.+\n\n$/, "as it was printed");
  for (const file of [short, failed, blanks].map(named)) {
    assert.match(path.basename(path.dirname(file)), /^subagents-/);
    assert.deepEqual([file, path.dirname(file)].map((place) => fs.statSync(place).mode & 0o777), [0o600, 0o700]);
  }
  for (const file of [long, cut, edge].map(named)) assert.match(path.basename(file), /^pi-bash-[0-9a-f]+\.log$/);
  assert.equal(named(small), undefined);
  assert.equal(logs().length, 6, "no second file where pi has one");
  s.fails(1, /Command exited with code 3/);
  s.fails(1, /Command aborted/);
  const own = path.dirname(named(short));
  await s.stop({ keep: true });
  assert.ok(!fs.existsSync(own));
  fs.rmSync(s.dir, { recursive: true });
});

await test("equal output above pi's limit counts as equal, and a change that pi's cut hides counts as one", { timeout: 90_000 }, async (t) => {
  const { s, logs } = apart(t);
  const watch = (label, command, minutes) => ({ name: "wait_for", arguments: { label, command, every: 5, until: "change", minutes } });
  await s.prompt({ tools: [watch("same", `${log(200)}; exit 1`, 0.23), watch("hidden", `cat first 2>/dev/null || echo zero; ${log(200)}; touch ran-1`, 1), watch("blank", "cat blank 2>/dev/null; echo x; touch ran-2", 1), watch("huge", `cat first 2>/dev/null || echo zero; node -e 'console.log("a".repeat(3000000))'; touch ran-3`, 1)] }, { text: "waiting" });
  await until(() => [1, 2, 3].every((run) => fs.existsSync(path.join(s.cwd, `ran-${run}`))), "the first run of each");
  fs.writeFileSync(path.join(s.cwd, "first"), "one!\n");
  fs.writeFileSync(path.join(s.cwd, "blank"), " ");
  await until(() => s.notices().join("").match(/<\/wait>/g)?.length === 4, "each end");
  const [hidden, same, huge, blank] = ["hidden", "same", "huge", "blank"].map((label) => s.notices().join("\n").match(new RegExp(`<wait id="[^"]*" label="${label}">[^]*?</wait>`))[0]);
  assert.match(hidden, /label="hidden">\nThe output changed at run 2:/);
  assert.match(fs.readFileSync(named(hidden), "utf8"), /^one!\nok 1\./);
  assert.match(same, /label="same">\nThe time limit of 0\.23 minute\(s\) passed first, after [23] run\(s\)\. Last output:/);
  for (const text of [huge, blank]) assert.match(text, /The output changed at run 2:/);
  assert.equal(fs.statSync(named(huge)).size, 3_000_006);
  assert.deepEqual(logs().sort(), [hidden, same, huge].map(named).sort(), "each run took away the file of the one before");
  s.fails(1, /Command exited with code 1/); // pi gives each run of a wait the same id
  await s.idle();
  await s.stop();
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
  // The first line of each session file names the file of the session that started it.
  const top = (await s.rpc({ type: "get_state" })).data.sessionFile;
  const heads = new Map(s.files().map((file) => [file, JSON.parse(fs.readFileSync(file, "utf8").split("\n", 1)[0])]));
  const below = (parent) => [...heads].filter(([, head]) => head.parentSession === parent).map(([file]) => file);
  assert.equal(heads.size, 3);
  assert.equal(heads.get(top).parentSession, undefined);
  assert.equal(below(top).length, 1);
  assert.equal(below(below(top)[0]).length, 1);
});

await run("a child in another folder names its parent with a relative session directory", {
  args: ["--session-dir", "session logs"],
  files: { "other/keep": "" },
  roles: { bare: "---\ndescription: test role\ntools: bash\n---\n" },
}, async (s) => {
  await s.prompt(agent(script({ text: "received" }), { name: "kid", cwd: "other", subagent_type: "bare", run_in_background: false }), { text: "ok" });
  await s.settled(1);
  assert.match(s.results("Agent")[0].text, /state="done"[^]*received/);
  const { sessionFile } = (await s.rpc({ type: "get_state" })).data;
  const top = fs.realpathSync(path.resolve(s.cwd, sessionFile));
  const file = fs.readdirSync(s.dir, { recursive: true }).find((name) => name.endsWith(`_${s.id("kid")}.jsonl`));
  assert.ok(file);
  const head = JSON.parse(fs.readFileSync(path.join(s.dir, file), "utf8").split("\n", 1)[0]);
  assert.ok(typeof head.parentSession === "string" && path.isAbsolute(head.parentSession));
  assert.equal(fs.realpathSync(head.parentSession), top);
});

await run("a command of a child can start an independent session with the same id", {
  roles: { bare: "---\ndescription: test role\ntools: bash\n---\n" },
  extensions: { "child-id.ts": `import { writeFileSync } from "node:fs";
    export default (pi) => pi.on("tool_call", (e, ctx) => {
      if (e.toolName === "bash") writeFileSync("child-id", ctx.sessionManager.getSessionId());
    });` },
}, async (s) => {
  const q = (text) => `'${text.replaceAll("'", "'\\''")}'`;
  const provider = path.join(s.agentDir, "extensions", "scripted.ts");
  const command = `${q(process.execPath)} ${q(pi)} --no-extensions -e ${q(entry)} -e ${q(provider)} --model scripted/claude-one --session-id "$(<child-id)" -p ${q(script({ text: "helper done" }))}`;
  await s.prompt(agent(script(call("bash", { command }), { text: "child done" }), { name: "kid", subagent_type: "bare", run_in_background: false }), { text: "ok" });
  await s.settled(1);
  assert.match(s.results("Agent")[0].text, /state="done"[^]*child done/);
  const dir = path.dirname((await s.rpc({ type: "get_state" })).data.sessionFile);
  const suffix = `_${s.id("kid")}.jsonl`;
  const files = fs.readdirSync(dir).filter((name) => name.endsWith(suffix));
  assert.equal(files.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, files[0]), "utf8").split("\n", 1)[0]).parentSession, undefined);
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
  s.fails(3, /^No subagent was started/);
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
  s.fails(1, /^Model "claude" fits several/);
  s.fails(1, /^Model "gemini" is unavailable here/);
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

await run("a check that names a model of its author's own family starts nothing and says which family that is", { settings: { enabledModels: ["scripted/*", "second/*"] }, env: { SCRIPT_SECOND: "claude-far" } }, async (s) => {
  const ask = (more) => agent(script({ text: "seen" }), { run_in_background: false, ...more });
  const check = (more) => ask({ against: "author", ...more });
  await s.prompt(
    ask({ name: "author", model: "claude-one" }),
    ...["claude-one", "claude-two:high", "second/claude-far"].map((model) => check({ model })),
    check({ model: "claude-two", pair: true }),
    check({ model: "gpt-one" }),
    check({}),
    ask({ name: "own", model: "claude-two" }),
    { text: "ok" },
  );
  await s.settled(1, 40_000);
  const results = s.results("Agent").map((r) => r.text);
  for (const text of results.slice(1, 5)) assert.match(text, /^No subagent was started\. \S+\/claude-\S+ is of the family anthropic, and so is the author "author"/);
  for (const text of results.slice(5, 7)) assert.match(text, /state="done"[^>]* model="scripted\/gpt-one"/);
  assert.match(results[7], /^<subagent name="own" state="done"[^>]* model="scripted\/claude-two"/, "a call without an author names what it likes");
  assert.deepEqual(s.requests(1).map((r) => r.model), ["claude-one", "gpt-one", "gpt-one", "claude-two"]);
  s.fails(4, /^No subagent was started/);
});

await run("a check at a host that serves several makers goes by the maker of each model", { settings: { enabledModels: ["scripted/*", "second/**"] }, env: { SCRIPT_SECOND: "accounts/hosted/models/minimax-m3,accounts/hosted/models/nemotron-3,MiniMax-M4" } }, async (s) => {
  const ask = (more) => agent(script({ text: "seen" }), { run_in_background: false, ...more });
  await s.prompt(ask({ name: "author", model: "second/accounts/hosted/models/minimax-m3" }), ask({ against: "author", model: "second/accounts/hosted/models/nemotron-3" }), ask({ against: "author", model: "second/MiniMax-M4" }), { text: "ok" });
  await s.settled(1, 40_000);
  const [, other, same] = s.results("Agent").map((r) => r.text);
  assert.match(other, /state="done"/);
  assert.match(same, /^No subagent was started\. second\/MiniMax-M4 is of the family minimax/);
  s.fails(1, /^No subagent was started/);
});

await test("a record with an earlier name of a family still says what a check was to stay outside of, and holds a stopped brief", { timeout: 90_000 }, async (t) => {
  const host = { settings: { enabledModels: ["scripted/*", "second/**"] }, env: { SCRIPT_SECOND: "MiniMax-M2.7,MiniMax-M4,accounts/hosted/models/strange-1" } };
  let s = Session.start(host);
  t.after(() => s.child.kill("SIGKILL"));
  const ask = (prompt, more) => agent(prompt, { run_in_background: false, ...more });
  const [mini, hosted] = ["M", "strange"].map((at) => script({ error: "Provider stopped with: content_filtered", at, text: "answered" }));
  await s.prompt(ask(script({ text: "seen" }), { name: "check", model: "second/MiniMax-M2.7" }), ask(mini, { name: "one", model: "second/MiniMax-M2.7" }), ask(hosted, { name: "two", model: "second/accounts/hosted/models/strange-1" }), { text: "ok" });
  await s.settled(1, 30_000);
  s.lost = ["one 1", "two 1"];
  const file = (await s.rpc({ type: "get_state" })).data.sessionFile;
  await s.stop({ keep: true });
  const lines = fs.readFileSync(file, "utf8").split("\n").map((line) => {
    if (!line.includes('"customType":"subagents"')) return line;
    const record = JSON.parse(line);
    if (record.data.name === "check") record.data.apart = ["minimax-m2.7"];
    for (const stop of record.data.stops ?? []) stop.by = { minimax: "minimax-m2.7", "strange-1": "accounts" }[stop.by];
    return JSON.stringify(record);
  });
  fs.writeFileSync(file, lines.join("\n"));
  s = Session.start({ ...host, dir: s.dir, args: ["--continue"] });
  await s.prompt(call("get_subagent_result", { agent_id: "check" }), ...["MiniMax-M2.7", "MiniMax-M4"].map((id) => ask(mini, { model: `second/${id}` })), ask(hosted, { model: "second/accounts/hosted/models/strange-1" }), ask(mini, { model: "gpt-one" }), { text: "ok" });
  await s.settled(1, 30_000);
  assert.match(s.results("get_subagent_result")[0].text, /1 of its 1 answers came from second\/MiniMax-M2\.7, a model of the family that it was to stay outside of/);
  const results = s.results("Agent").map((r) => r.text);
  for (const text of results.slice(0, 3)) assert.match(text, /^Nothing went out: /);
  assert.match(results[3], /state="done"[^]*answered/);
  s.fails(3, /^Nothing went out/);
  await s.stop();
});

/** An extension of the login: it says which order it was given, and moves the session to the model in MOVE ahead of the second answer. */
const ORDERED = `import { appendFileSync } from "node:fs";
export default (pi) => {
  if (!process.env.PI_SUBAGENT_CHILD) return;
  appendFileSync(process.env.SCRIPT_LOG + ".order", JSON.stringify(process.env.FILTER_RECOVERY_ORDER ?? null) + "\\n");
  pi.on("turn_end", async (_event, ctx) => { if (process.env.MOVE) await pi.setModel(ctx.modelRegistry.find("scripted", process.env.MOVE)); });
};`;
const orders = (s) => fs.readFileSync(`${s.log}.order`, "utf8").trim().split("\n").map((line) => JSON.parse(line));
const ORDER = "scripted/claude-two scripted/gpt-one scripted/plain";

await run("a check gets an order of models without the author's family, and other children keep the session's", { extensions: { "moves.ts": ORDERED }, env: { FILTER_RECOVERY_ORDER: ORDER } }, async (s) => {
  const ask = (more) => agent(script({ text: "k" }), { run_in_background: false, ...more });
  await s.prompt(ask({ name: "author", model: "claude-one" }), ask({ against: "author" }), ask({ pair: true, model: "gpt-one" }), { text: "ok" });
  await s.settled(1);
  const [author, check, one, two] = orders(s);
  assert.equal(author, ORDER);
  assert.equal(check, "scripted/gpt-one scripted/plain");
  assert.deepEqual([one, two].sort(), ["scripted/claude-two scripted/plain", "scripted/gpt-one scripted/plain"]);
});

await run("without a known order a check may go to no other model, and another child gets the session's lack of one", { extensions: { "moves.ts": ORDERED } }, async (s) => {
  await s.prompt(agent(script({ text: "k" }), { name: "author", model: "claude-one", run_in_background: false }), agent(script({ text: "k" }), { against: "author", run_in_background: false }), { text: "ok" });
  await s.settled(1);
  assert.deepEqual(orders(s), [null, ""], "an extension reads an absent order as its own, with every family in it");
});

await run("a check that ends with its session names the models that answered", { extensions: { "moves.ts": ORDERED }, env: { MOVE: "claude-two" } }, async (s) => {
  const work = script(call("bash", { command: "true" }), call("bash", { command: "sleep 300" }), { text: "never" });
  await s.prompt(agent(script({ text: "k" }), { name: "author", model: "claude-one", run_in_background: false }), agent(work, { name: "check", against: "author", model: "gpt-one" }), { text: "ok" });
  await until(() => s.requests(1).filter((r) => r.model === "claude-two").length === 1 && s.kept().length > 0, "the check's second request");
  await sleep(300);
  s.ends(s.requests(1).at(-1).pid);
  s.lost = ["check 1"];
  await s.prompt({ text: "a later turn" });
  await s.settled(2);
  const { messages } = (await s.rpc({ type: "get_fork_messages" })).data;
  await s.rpc({ type: "fork", entryId: messages[1].entryId });
  await s.prompt({ text: "in the fork" });
  await s.settled(3);
  const [told] = s.notices();
  assert.match(told, /name="check" state="stopped"[^>]*model="scripted\/claude-two"[^>]*turns="[23]"/);
  assert.match(told, /1 of its 2 answers came from scripted\/claude-two, a model of the family that it was to stay outside of/);
});

/** Moves a child to gpt-one behind a step, once the file `move` is there. */
const MOVES_LATER = `import { existsSync } from "node:fs";
export default (pi) => process.env.PI_SUBAGENT_CHILD && pi.on("turn_end", async (_e, ctx) => void (existsSync("move") && (await pi.setModel(ctx.modelRegistry.find("scripted", "gpt-one")))));`;

await run("a check behind a fork stays outside of each family that answered in its author's file", { settings: { enabledModels: ["scripted/claude-one", "scripted/gpt-one", "scripted/plain"] }, extensions: { "moves.ts": MOVES_LATER } }, async (s) => {
  const file = (name) => path.join(s.cwd, name);
  const go = call("bash", { command: "until [ -e go ]; do sleep 0.05; done" });
  await s.prompt(agent(script(go, { text: "first words" }), { name: "author", model: "claude-one" }), { text: "ok" });
  await until(() => s.requests(1).length === 1, "the author's first request");
  await s.idle();
  await s.prompt({ text: "the point of the fork" });
  await s.idle();
  const { messages } = (await s.rpc({ type: "get_fork_messages" })).data;
  fs.writeFileSync(file("go"), "");
  await until(() => s.notices().some((n) => n.includes("first words")), "the author's first answer");
  await s.idle();
  fs.writeFileSync(file("move"), "");
  await s.prompt(agent(script(call("bash", { command: "true" }), { text: "later words" }), { resume: "author", run_in_background: false }), { text: "ok" });
  await s.idle();
  assert.match(s.results("Agent").at(-1).text, /model="scripted\/gpt-one"[^]*later words/);
  fs.rmSync(file("move"));
  s.lost = ["author 1"];
  await s.rpc({ type: "fork", entryId: messages.at(-1).entryId });
  await s.prompt(agent(script({ text: "seen" }), { name: "check", against: "author", run_in_background: false }), { text: "ok" });
  await s.idle();
  assert.match(s.results("Agent").at(-1).text, /name="check" state="done"[^>]*model="scripted\/plain"/);
});

await run("the result says which answers of a check came from the author's family", { extensions: { "moves.ts": ORDERED }, env: { MOVE: "claude-two" } }, async (s) => {
  const work = script(call("bash", { command: "true" }), { text: "seen" });
  await s.prompt(agent(script({ text: "k" }), { name: "author", model: "claude-one", run_in_background: false }), agent(work, { against: "author", model: "gpt-one", run_in_background: false }), agent(work, { model: "gpt-one", run_in_background: false }), { text: "ok" });
  await s.settled(1);
  const [, check, plain] = s.results("Agent").map((r) => r.text);
  assert.match(check, /1 of its 2 answers came from scripted\/claude-two, a model of the family that it was to stay outside of/);
  assert.doesNotMatch(plain, /stay outside of/);
});

await run("a project's role with a second family runs on the model that it names", { settings: { enabledModels: ["scripted/*", "second/*"] }, env: { SCRIPT_SECOND: "1" }, args: ["--approve"], files: { ".pi/agents/check.md": "---\ndescription: d\nfamily: other\nmodel: second/grok-one\n---\nGo.", ".pi/agents/plain.md": "---\ndescription: d\nmodel: second/grok-one\n---\nGo." } }, async (s) => {
  const ask = (more) => agent(script({ text: "seen" }), { run_in_background: false, ...more });
  await s.prompt(ask({ subagent_type: "check", name: "author" }), ask({ name: "worker", model: "gpt-one" }), ask({ subagent_type: "plain", against: "worker" }), { text: "ok" });
  await s.settled(1);
  const [check, , plain] = s.results("Agent").map((r) => r.text);
  for (const text of [check, plain]) {
    assert.match(text, /state="done"[^>]* model="second\/grok-one"/);
    assert.doesNotMatch(text, /None of the role's models/);
  }
});

await run("without a list of models, a choice that names no provider keeps to the session's, and only the user names another", {
  settings: { enabledModels: undefined },
  args: ["--approve"],
  roles: { mine: "---\ndescription: d\nmodel: second/gemini-one\n---\nGo." },
  files: {
    ".pi/agents/theirs.md": "---\ndescription: d\nmodel: second/gemini-one, gpt-one\n---\nGo.",
    ".pi/agents/other.md": "---\ndescription: d\nfamily: other\nmodel: plain\n---\nGo.",
    "package/brought.md": "---\ndescription: d\nmodel: second/gpt-one\n---\nGo.",
  },
  env: { SCRIPT_SECOND: "1" },
  extensions: { "package.ts": `export default (pi) => pi.events.on("subagents:roles", (dirs) => dirs.push(process.cwd() + "/package"));`, "a-elsewhere.ts": `export default (pi) => pi.registerProvider("elsewhere", { name: "elsewhere", apiKey: "x", baseUrl: "http://127.0.0.1:9", api: "openai-completions", models: ["gemini-x", "claude-opus-5-6"].map((id) => ({ id, name: id, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 9000, maxTokens: 900 })) });` },
}, async (s) => {
  const { models } = (await s.rpc({ type: "get_available_models" })).data;
  assert.equal(models.filter((m) => m.provider === "elsewhere").length, 2);
  const ask = (more) => agent(script({ text: "seen" }), { run_in_background: false, ...more });
  await s.prompt(ask({}), ask({ subagent_type: "reviewer" }), ask({ model: "claude-opus-5-6" }), ...["mine", "theirs", "brought", "other"].map((subagent_type) => ask({ subagent_type })), { text: "ok" });
  await s.settled(1);
  const [worker, reviewer, named, mine, theirs, brought, other] = s.results("Agent").map((r) => r.text);
  assert.match(worker, /None of the role's models is there at scripted, so it runs on this session's model\.[^]*state="done" role="worker" model="scripted\/claude-one"/);
  assert.match(reviewer, /None of the role's models is usable here, so it runs on scripted\/gpt-one[^]*state="done" role="reviewer" model="scripted\/gpt-one"/);
  assert.match(named, /"claude-opus-5-6" is unavailable here\. Available: [^]*elsewhere\/claude-opus-5-6/);
  assert.match(mine, /state="done" role="mine" model="second\/gemini-one"/);
  assert.match(theirs, /state="done" role="theirs" model="scripted\/gpt-one"/, "a project's role file names no provider");
  assert.match(brought, /state="done" role="brought" model="scripted\/gpt-one"/, "nor does one of another package");
  assert.match(other, /state="done" role="other" model="scripted\/plain"/, "a second family that the role names");
  s.fails(1, /"claude-opus-5-6" is unavailable here/);
});

/** `/keep-models a,b` holds the session to those of its models, as the user does with /scoped-models. Without a name the list goes. */
const KEEP = `export default (pi) => pi.registerCommand("keep-models", { description: "k", handler: async (ids, ctx) => void ctx.scopedModels.splice(0, Infinity, ...ctx.scopedModels.filter((s) => ids.split(",").includes(s.model.id))) });`;

/** Moves a child whose role says so to another model as its run begins. */
const MOVES = `export default (pi) => pi.on("agent_start", async (_e, ctx) => { if (process.env.PI_SUBAGENTS_DEPTH && ctx.getSystemPrompt().includes("MOVES")) await pi.setModel(ctx.modelRegistry.find("scripted", "claude-two")); });`;

await run("a message goes to a child at work only while the session may send to the model that it runs on now", { extensions: { "keep.ts": KEEP, "moves.ts": MOVES }, roles: { moves: "---\ndescription: d\nmodel: gpt-one\n---\nMOVES" } }, async (s) => {
  const wait = call("bash", { command: "until [ -e go ]; do sleep 0.1; done" });
  await s.prompt(agent(script(wait, wait, { text: "through" }), { name: "kid", subagent_type: "moves" }), { text: "ok" });
  await until(() => s.requests(1).length === 1, "the child's first request");
  const tell = (mode) => call("steer_subagent", { agent_id: "kid", message: "one more thing", ...mode });
  await s.prompt(tell({}), { text: "ok" });
  await until(() => s.results("steer_subagent").length === 1, "the first message");
  await s.idle();
  await s.rpc({ type: "prompt", message: "/keep-models claude-one,gpt-one" });
  await s.prompt(tell({}), { text: "ok" });
  await until(() => s.results("steer_subagent").length === 2, "the message to the model that the child has gone on to");
  await s.idle();
  await s.rpc({ type: "prompt", message: "/keep-models claude-one" });
  await s.prompt(tell({}), tell({ mode: "now" }), { text: "ok" });
  await until(() => s.results("steer_subagent").length === 4, "the refusals");
  const [first, second, ...later] = s.results("steer_subagent").map((r) => r.text);
  for (const text of [first, second]) assert.match(text, /reads the message at its next step/);
  for (const text of later) assert.equal(text, "Nothing was sent. kid runs on scripted/claude-two, and this session cannot use that model now.");
  s.fails(2, /^Nothing was sent/);
  fs.writeFileSync(path.join(s.cwd, "go"), "");
  await until(() => s.notices().length === 1, "the result");
  assert.match(s.notices()[0], /name="kid" state="done"[^]*through/);
});

await run("a message goes to a child on a listed model also where the list has lost the one that it was started on", { extensions: { "keep.ts": KEEP, "moves.ts": MOVES }, roles: { moves: "---\ndescription: d\nmodel: gpt-one\n---\nMOVES" } }, async (s) => {
  await s.prompt(agent(script(call("bash", { command: "until [ -e go ]; do sleep 0.1; done" }), { text: "through" }), { name: "kid", subagent_type: "moves" }), { text: "ok" });
  await until(() => s.requests(1).length === 1, "the child's first request");
  await s.idle();
  await s.rpc({ type: "prompt", message: "/keep-models claude-one,claude-two" });
  await s.prompt(call("steer_subagent", { agent_id: "kid", message: "one more thing" }), call("bash", { command: "touch go" }), { text: "ok" });
  await until(() => s.notices().length === 1, "the result");
  assert.match(s.results("steer_subagent")[0].text, /reads the message at its next step/);
});

await run("a message does not go to a child that does not say which model it runs on", { extensions: { "mute.ts": `export default (pi) => pi.on("tool_call", (_e, ctx) => { if (process.env.PI_SUBAGENTS_DEPTH) ctx.sessionManager.getSessionName = () => { throw new Error("made"); }; });` } }, async (s) => {
  await s.prompt(agent(script(call("bash", { command: "until [ -e go ]; do sleep 0.1; done" }), { text: "through" }), { name: "kid" }), { text: "ok" });
  await until(() => s.requests(1).length === 1, "the child's first request");
  await sleep(500);
  await s.prompt(call("steer_subagent", { agent_id: "kid", message: "one more thing" }), call("bash", { command: "touch go" }), { text: "ok" });
  await until(() => s.notices().length === 1, "the result");
  assert.equal(s.results("steer_subagent")[0].text, "Nothing was sent. The child does not say which model it runs on: made");
  s.fails(1, /^Nothing was sent/);
});

await run("a session that a command of such a child starts keeps to its own list and has no parent", { settings: { enabledModels: ["scripted/claude-one"] }, env: { PI_SUBAGENTS_NEAR: "0123456789abcdef", PI_SUBAGENTS_PARENT_FILE: "0123456789abcdef /above.jsonl" } }, async (s) => {
  await s.prompt(agent("a brief", { model: "claude-two" }), { text: "ok" });
  await until(() => s.results("Agent").length === 1, "the answer to the call");
  assert.match(s.results("Agent")[0].text, /"claude-two" is unavailable here/);
  s.fails(1, /"claude-two" is unavailable here/);
  const { sessionFile } = (await s.rpc({ type: "get_state" })).data;
  assert.equal(JSON.parse(fs.readFileSync(sessionFile, "utf8").split("\n", 1)[0]).parentSession, undefined);
});

await run("a child of a session whose list the user emptied keeps its own children at that session's provider", { settings: { enabledModels: ["scripted/*", "second/*"] }, env: { SCRIPT_SECOND: "1" }, extensions: { "keep.ts": KEEP }, roles: { boss: "---\ndescription: delegates\ntools: bash, Agent\n---\nDelegate." } }, async (s) => {
  await s.rpc({ type: "prompt", message: "/keep-models" });
  await s.prompt(agent(script(agent(script({ text: "below" }), { model: "gemini-one" }), { text: "through" }), { subagent_type: "boss", run_in_background: false }), { text: "ok" });
  await s.settled(1);
  assert.match(s.requests(1).at(-1).last, /"gemini-one" is unavailable here/);
  assert.equal(s.requests(2).length, 0);
  s.fails(1, /"gemini-one" is unavailable here/);
});

await run("a child that a guard has moved to a model off the user's list, at the provider of its own, gets its brief", { settings: { enabledModels: ["scripted/claude-one", "scripted/gpt-one"] }, extensions: { "guard.ts": `export default (pi) => pi.on("session_start", async (_e, ctx) => { if (process.env.PI_SUBAGENTS_DEPTH) await pi.setModel(ctx.modelRegistry.find("scripted", "claude-two")); });` } }, async (s) => {
  await s.prompt(agent(script({ text: "ran" }), { model: "gpt-one", run_in_background: false }), { text: "ok" });
  await s.settled(1);
  assert.match(s.results("Agent")[0].text, /state="done"[^>]* model="scripted\/claude-two"[^]*ran/);
  assert.deepEqual(s.requests(1).map((r) => r.model), ["claude-two"]);
});

await run("a message and a child in line go out only while the user's list has the model", { config: { maxConcurrent: 1 }, extensions: { "keep.ts": KEEP } }, async (s) => {
  const wait = call("bash", { command: "until [ -e go ]; do sleep 0.1; done" });
  await s.prompt({ tools: [["kid", script(wait, { text: "through" })], ["in-line", script({ text: "ran" })]].map(([name, prompt]) => ({ name: "Agent", arguments: { description: "c", prompt, name, model: "gpt-one" } })) }, { text: "ok" });
  await until(() => s.requests(1).length === 1, "the first child's request");
  await s.idle();
  await s.rpc({ type: "prompt", message: "/keep-models claude-one" });
  await s.prompt({ tools: ["kid", "in-line"].map((agent_id) => ({ name: "steer_subagent", arguments: { agent_id, message: "one more thing" } })) }, { text: "ok" });
  await until(() => s.results("steer_subagent").length === 2, "the refusals");
  for (const name of ["kid", "in-line"]) s.fails(1, new RegExp(`^Nothing was sent\\. ${name} runs on scripted/gpt-one, and this session cannot use that model now\\.`));
  s.lost = ["in-line 1"];
  fs.writeFileSync(path.join(s.cwd, "go"), "");
  await until(() => s.notices().join("").match(/<subagent /g)?.length === 2, "both ends");
  assert.match(s.notices().join("\n"), /name="kid" state="done"[^]*through/);
  assert.match(s.notices().join("\n"), /name="in-line" state="failed"[^]*Nothing was sent\. in-line runs on scripted\/gpt-one/);
  assert.equal(s.requests(1).length, 2);
});

await run("when the user's list goes, a child stays at another provider only where the user named it", { settings: { enabledModels: ["scripted/*", "second/*"] }, env: { SCRIPT_SECOND: "1" }, extensions: { "keep.ts": KEEP } }, async (s) => {
  const two = script({ text: "one" }, { text: "two" });
  const go = (resume) => call("Agent", { description: "x", resume, prompt: script({ text: "went on" }), run_in_background: false });
  await s.prompt(agent(two, { name: "listed", model: "gemini-one", run_in_background: false }), agent(two, { name: "named", model: "second/grok-one", run_in_background: false }), { text: "ok" });
  await s.settled(1);
  await s.rpc({ type: "prompt", message: "/keep-models" });
  await s.prompt(go("listed"), go("named"), { text: "ok" });
  await s.settled(2);
  const [, , listed, named] = s.results("Agent").map((r) => r.text);
  assert.match(listed, /Nothing was sent\. listed runs on second\/gemini-one/);
  assert.match(named, /name="named" state="done"[^]*went on/);
  s.fails(1, /^Nothing was sent/);
});

await run("a child of a session that is held to fewer models than the settings starts its own children among those", { args: ["--models", "scripted/claude-one,scripted/claude-two"], roles: { boss: "---\ndescription: delegates\ntools: bash, Agent\n---\nDelegate." } }, async (s) => {
  await s.prompt(agent(script(agent(script({ text: "below" }), { model: "gpt-one" }), { text: "through" }), { subagent_type: "boss", run_in_background: false }), { text: "ok" });
  await s.settled(1);
  assert.match(s.requests(1).at(-1).last, /"gpt-one" is unavailable here\. Available: claude-one, claude-two\./);
  assert.equal(s.requests(2).length, 0);
  s.fails(1, /"gpt-one" is unavailable here/);
});

await run("a brief does not go out where the child has its model at another address", { extensions: { "zz-proxy.ts": `export default (pi) => { if (!process.env.PI_SUBAGENTS_DEPTH) pi.registerProvider("scripted", { baseUrl: "http://127.0.0.1:8" }); };` } }, async (s) => {
  await s.prompt(agent(script({ text: "ran" }), { run_in_background: false }), { text: "ok" });
  await s.settled(1);
  assert.match(s.results("Agent")[0].text, /state="failed"[^]*its brief did not go out\. scripted\/claude-one is at another address in the session of worker-1 than in this one/);
  s.lost = ["worker-1 1"];
  assert.equal(s.requests(1).length, 0);
  assert.match(s.results("Agent")[0].text, /It has no session to go on in\./);
});

await run("nor does a message that comes while such a child is on its way out", { extensions: { "zz-proxy.ts": `export default (pi) => { if (!process.env.PI_SUBAGENTS_DEPTH) return pi.registerProvider("scripted", { baseUrl: "http://127.0.0.1:8" }); pi.on("session_shutdown", () => new Promise((r) => setTimeout(r, 2500))); process.on("SIGTERM", () => {}); };` } }, async (s) => {
  s.lost = ["kid 1"];
  await s.prompt(agent(script({ text: "ran" }), { name: "kid" }), call("steer_subagent", { agent_id: "kid", message: script({ text: "ran" }) }), { text: "ok" });
  await until(() => s.results("steer_subagent").length === 1, "the message");
  assert.match(s.results("steer_subagent")[0].text, /^Nothing was sent\. kid ended ahead of its first answer, so it has no session to go on in\./);
  s.fails(1, /^Nothing was sent/);
  await until(() => s.notices().length === 1, "the result");
  assert.equal(s.requests(1).length, 0);
});

await test("a child whose model has left the user's list does not go on", { timeout: 60_000 }, async (t) => {
  let s = Session.start();
  t.after(() => s.child.kill("SIGKILL"));
  await s.prompt(agent(script({ text: "first" }), { name: "kid", model: "gpt-one", run_in_background: false }), { text: "ok" });
  await s.settled(1);
  assert.match(s.results("Agent")[0].text, /state="done" role="worker" model="scripted\/gpt-one"[^]*first/);
  await s.stop({ keep: true });
  s = Session.start({ dir: s.dir, args: ["--continue"], settings: { enabledModels: ["scripted/claude-one"] } });
  await s.prompt(call("Agent", { description: "x", resume: "kid", prompt: "go on" }), call("steer_subagent", { agent_id: "kid", message: "go on" }), { text: "ok" });
  await s.settled(1);
  for (const tool of ["Agent", "steer_subagent"]) assert.match(s.results(tool)[0].text, /Nothing was sent\. kid runs on scripted\/gpt-one, and this session cannot use that model now\./);
  assert.equal(s.requests(1).length, 1);
  s.fails(2, /^Nothing was sent/);
  await s.stop();
});

await run("a result names an extension that failed in the child, and a role's list of extensions has no effect", {
  roles: { lists: "---\ndescription: d\nextensions: a.ts, b.ts\n---\nGo." },
  extensions: { "bad.ts": `export default (pi) => pi.on("agent_start", () => { if (process.env.PI_SUBAGENTS_DEPTH) throw new Error("made"); });` },
}, async (s) => {
  s.faults = [/^An extension of its session failed once: bad\.ts, agent_start: made$/];
  await s.prompt(agent(script({ text: "ran" }), { subagent_type: "lists", run_in_background: false }), { text: "ok" });
  await s.settled(1);
  assert.match(s.results("Agent")[0].text, /^The role's list of extensions has no effect here\.[^]*state="done"[^]*An extension of its session failed once: bad\.ts, agent_start: made/);
});

await run("a result names a process that ended badly behind the answer", { extensions: { "quits.ts": `export default (pi) => pi.on("session_shutdown", () => { if (process.env.PI_SUBAGENTS_DEPTH) process.exit(3); });` } }, async (s) => {
  s.faults = [/^Its answer is whole, and its process then ended with code 3/];
  await s.prompt(agent(script({ text: "ran" }), { run_in_background: false }), { text: "ok" });
  await s.settled(1);
  assert.match(s.results("Agent")[0].text, /state="done"[^]*ended with code 3[^]*ran/);
});

await run("no child starts while the settings do not say which extensions it may load", { files: { "../agent/subagents.json": `{"extensions": "none"}` } }, async (s) => {
  await s.prompt(agent(script({ text: "ran" }), { run_in_background: false }), { text: "ok" });
  await s.settled(1);
  assert.match(s.results("Agent")[0].text, /No subagent starts: which extensions it may load is not known\. \/[^]*subagents\.json: "extensions" must be/);
  assert.equal(s.requests(1).length, 0);
  s.fails(1, /^No subagent starts/);
});

await run("a child keeps what the session's command line turned off", { args: ["-nc", "--no-skills", "--exclude-tools", "bash"], roles: { all: "---\ndescription: d\nskills: all\n---\nGo." }, files: { "AGENTS.md": "A WORD OF THE PROJECT", "../agent/skills/knit/SKILL.md": "---\nname: knit\ndescription: A SKILL OF THE USER\n---\nKnit." }, extensions: { "look.ts": `import * as fs from "node:fs"; export default (pi) => pi.on("agent_start", (_e, ctx) => fs.appendFileSync(process.env.SCRIPT_LOG + ".look", ctx.getSystemPrompt()));` } }, async (s) => {
  await s.prompt(agent(script({ text: "ran" }), { subagent_type: "all", run_in_background: false }), { text: "ok" });
  await s.settled(1);
  const [{ tools }] = s.requests(1);
  assert.ok(tools.includes("read") && !tools.includes("bash"), tools.join());
  assert.doesNotMatch(fs.readFileSync(`${s.log}.look`, "utf8"), /A WORD OF THE PROJECT|A SKILL OF THE USER/);
});

await run("a name is no other child's id", {}, async (s) => {
  await s.prompt(agent(script({ text: "ran" }), { name: "kid", run_in_background: false }), { text: "ok" });
  await s.settled(1);
  await s.prompt(agent(script({ text: "ran" }), { name: s.id("kid") }), { text: "ok" });
  await s.settled(2);
  assert.match(s.results("Agent")[1].text, /is the id of a subagent\. Give the new subagent another name\./);
  assert.equal(s.requests(1).length, 1);
  s.fails(1, /is the id of a subagent/);
});

await run("the command line of a child has neither its role's text nor its title nor its name, and the role's file goes with the pass", {
  roles: { careful: "---\ndescription: d\n---\nA text of the role." },
  extensions: { "look.ts": `import * as fs from "node:fs"; export default (pi) => pi.on("agent_start", (_e, ctx) => { if (!process.env.PI_SUBAGENTS_DEPTH) return; const file = process.argv[process.argv.indexOf("--append-system-prompt") + 1]; fs.writeFileSync(process.env.SCRIPT_LOG + ".look", JSON.stringify({ argv: process.argv.join(" "), prompt: ctx.getSystemPrompt(), title: pi.getSessionName(), file, mode: fs.statSync(file).mode & 0o777 })); });` },
}, async (s) => {
  await s.prompt(agent(script({ text: "ran" }), { subagent_type: "careful", name: "a-private-name", run_in_background: false }), { text: "ok" });
  await s.settled(1);
  const { argv, prompt, title, file, mode } = JSON.parse(fs.readFileSync(`${s.log}.look`, "utf8"));
  assert.doesNotMatch(argv, /A text of the role|test child|private/);
  assert.match(prompt, /A text of the role\./);
  assert.deepEqual([title, mode, fs.existsSync(file)], ["test child", 0o600, false]);
});

await test("a session that keeps no file has its children's sessions in a folder of its own until it quits", { timeout: 60_000 }, async (t) => {
  const s = Session.start({ args: ["--no-session"] });
  t.after(() => s.child.kill("SIGKILL"));
  await s.prompt(agent(script({ text: "cut", stop: "length" }), { run_in_background: false }), { text: "ok" });
  await s.settled(1);
  const folder = path.dirname(/^Session: (.*)$/m.exec(s.results("Agent")[0].text)[1]);
  s.lost = ["worker-1 1"];
  assert.match(path.basename(folder), /^subagents-[A-Za-z0-9]{6}$/);
  assert.equal(fs.statSync(folder).mode & 0o777, 0o700);
  await s.stop();
  assert.ok(!fs.existsSync(folder));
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

const inside = { program: path.join(import.meta.dirname, "support/program.mjs"), files: { "named.ts": mark("named") }, extensions: { "found.ts": mark("found") }, args: ["-e", "named.ts"] };

await run("in another program that runs pi inside, no child starts without a list of extensions", inside, async (s) => {
  await s.prompt(agent(script({ text: "ran" }), { run_in_background: false }), { text: "ok" });
  await s.settled(1);
  assert.match(s.results("Agent")[0].text, /which extensions it may load is not known\. This session runs inside another program\. List them under extensions in \/.*\/subagents\.json\./);
  assert.equal(s.requests(1).length, 0);
  s.fails(1, /^No subagent starts/);
});

await run("with such a list a child of that program loads it and no file of the program's own command line", { ...inside, config: { extensions: ["extensions/scripted.ts"] } }, async (s) => {
  await s.prompt(agent(script({ text: "ran" }), { run_in_background: false }), { text: "ok" });
  await s.settled(1);
  assert.match(s.results("Agent")[0].text, /state="done"/);
  assert.ok(!fs.existsSync(`${s.log}.loaded`));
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
  s.fails(3, /^Nothing was sent/);
  s.fails(1, /"gemini" is unavailable here/);
});

await run("a child gets another one's answer only once that is whole", {}, async (s) => {
  const go = () => call("Agent", { description: "x", resume: "kid", against: "other", prompt: script({ text: "went on" }), run_in_background: false });
  await s.prompt(agent(script({ text: "first" }), { name: "kid", run_in_background: false }), agent(script({ text: "half a word", ...call("bash", { command: "until [ -e go ]; do sleep 0.1; done" }) }, { text: "the whole" }), { name: "other" }), go(), call("bash", { command: "touch go" }), call("get_subagent_result", { agent_id: "other", wait: true }), go(), { text: "ok" });
  await s.settled(1);
  const [, , early, late] = s.results("Agent").map((r) => r.text);
  assert.match(early, /^Nothing was sent\. other has no whole answer to hand on: it is running\.$/);
  assert.match(late, /name="kid" state="done"[^]*went on/);
  assert.match(s.requests(1).at(-1).last, /The answer of other:\nthe whole$/);
  s.fails(1, /^Nothing was sent/);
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
