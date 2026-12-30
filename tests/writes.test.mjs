import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { guardWrites } from "../src/writes.ts";
import { Session, agent, call, run, script, sleep, until } from "./support/session.mjs";

const read = (file) => call("read", { path: file });
const write = (file, content) => call("write", { path: file, content });
const edit = (file, oldText, newText) => call("edit", { path: file, edits: [{ oldText, newText }] });
const bash = (command) => call("bash", { command });
const there = (s, file) => fs.readFileSync(path.join(s.cwd, file), "utf8");
/** What a child was told behind each of its calls, from its own requests. */
const heard = (s) => s.requests(1).map((r) => r.last);
const UNREAD = /^Nothing was written\. .* is there already, and you have not read it/;
const TAKEN = /^Nothing was written\. .* is being changed by another agent at this moment/;
const CHANGED = /^Nothing was written\. .* has changed since you last read it/;

await run("of two children that rewrite one file, the second loses nothing of the first one's change", { files: { "list.txt": "start\n" } }, async (s) => {
  const child = (name, ...steps) => ({ name: "Agent", arguments: { description: "x", name, prompt: script(...steps) } });
  await s.prompt({
    tools: [
      child("one", read("list.txt"), bash("until [ -e two-has-read ]; do sleep 0.05; done"), write("list.txt", "start\none\n"), bash("touch one-is-through"), { text: "one is in" }),
      child("two", read("list.txt"), bash("touch two-has-read; until [ -e one-is-through ]; do sleep 0.05; done"), write("list.txt", "start\ntwo\n"), { text: "two is in" }),
    ],
  });
  await until(() => s.notices().join("").match(/<subagent /g)?.length === 2, "both results");
  assert.equal(there(s, "list.txt"), "start\none\n");
  await s.idle();
  await s.prompt(call("Agent", { description: "x", resume: "two", prompt: script(read("list.txt"), write("list.txt", "start\none\ntwo\n"), { text: "both are in" }), run_in_background: false }), { text: "ok" });
  await until(() => s.results("Agent").length === 3, "the second try");
  assert.equal(there(s, "list.txt"), "start\none\ntwo\n");
  s.fails(1, CHANGED);
});

await run("a child writes over what it knows and over nothing else", { files: { "old.txt": "old\n", "known.txt": "a\nb\n", "edited.txt": "a\nb\n", "empty.txt": "", "real.txt": "r\n" } }, async (s) => {
  fs.symlinkSync("real.txt", path.join(s.cwd, "link.txt"));
  fs.symlinkSync(".", path.join(s.cwd, "here"));
  const steps = [
    write("old.txt", "x"), // refused: it never read this file
    edit("old.txt", "old", "older"),
    write("old.txt", "x"), // refused: an edit shows it a part alone
    write("new/one.sh", "1"),
    bash("chmod +x new/one.sh"),
    write("new/one.sh", "2"),
    write("empty.txt", "filled"),
    read("known.txt"),
    edit("known.txt", "a", "A"),
    write("known.txt", "whole"),
    read("edited.txt"),
    bash("printf 'a\\nb\\nfrom another\\n' > edited.txt"),
    edit("edited.txt", "a\n", "A\n"),
    write("edited.txt", "whole"), // refused: the edit went through, and the other change stays unseen
    read("link.txt"),
    write("real.txt", "by its own name"),
    write("here/deep/new.txt", "1"),
    write("here/deep/new.txt", "2"), // its folder is there by now, and behind a link
    { text: "done" },
  ];
  await s.prompt(agent(script(...steps), { run_in_background: false }), write("known.txt", "the session itself"), { text: "ok" });
  await s.settled(1, 40_000);
  assert.deepEqual(heard(s).flatMap((text, i) => (UNREAD.test(text) ? [[i, "unread"]] : CHANGED.test(text) ? [[i, "changed"]] : [])), [[1, "unread"], [3, "unread"], [14, "changed"]]);
  assert.deepEqual(["old.txt", "new/one.sh", "empty.txt", "known.txt", "edited.txt", "real.txt", "deep/new.txt"].map((file) => there(s, file)), ["older\n", "2", "filled", "the session itself", "A\nb\nfrom another\n", "by its own name", "2"]);
  s.fails(2, UNREAD);
  s.fails(1, CHANGED);
});

await run("a child that goes on still knows what it has read and written, and hears of a change in between", { files: { "a.txt": "a\n", "b.txt": "b\n" } }, async (s) => {
  const go = (...steps) => call("Agent", { description: "x", resume: "kid", prompt: script(...steps, { text: "ok" }), run_in_background: false });
  await s.prompt(agent(script(read("a.txt"), read("b.txt"), write("c.txt", "c"), { text: "ok" }), { name: "kid", run_in_background: false }), bash("echo new >> b.txt"), go(write("a.txt", "A"), write("b.txt", "B"), write("c.txt", "C")), { text: "ok" });
  await s.settled(1);
  assert.deepEqual(["a.txt", "b.txt", "c.txt"].map((file) => there(s, file)), ["A", "b\nnew\n", "C"]);
  s.fails(1, CHANGED);
});

await run("a file that an extension changes behind a write counts as the child's own, and a child without the tool read is not checked", { files: { "a.txt": "a\n" }, roles: { blind: "---\ndescription: d\ntools: bash, write\n---\nGo." }, extensions: { "format.ts": `import * as fs from "node:fs"; export default (pi) => pi.on("tool_result", (e) => void (process.env.PI_SUBAGENTS_DEPTH && e.toolName === "write" && fs.appendFileSync(e.input.path, " formatted")));` } }, async (s) => {
  await s.prompt(agent(script(write("b.txt", "1"), write("b.txt", "2"), { text: "ok" }), { run_in_background: false }), agent(script(write("a.txt", "A"), { text: "ok" }), { subagent_type: "blind", run_in_background: false }), { text: "ok" });
  await s.settled(1);
  assert.deepEqual(["a.txt", "b.txt"].map((file) => there(s, file)), ["A formatted", "2 formatted"]);
});

/** Holds a write that says so between the check and its start, as a slow guard does. */
const SLOW = `import * as fs from "node:fs"; export default (pi) => pi.on("tool_call", async (e) => {
  if (!process.env.PI_SUBAGENTS_DEPTH || e.toolName !== "write" || !e.input.content.includes("slow")) return;
  fs.writeFileSync("held", "");
  while (!fs.existsSync("go")) await new Promise((r) => setTimeout(r, 20));
});`;

await test("between the check of one child and the end of its write no other child changes the file", { timeout: 60_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-claims-"));
  const tmp = path.join(dir, "tmp");
  fs.mkdirSync(tmp);
  const folder = path.join(tmp, `subagents-claims-${process.getuid()}`);
  const claims = () => fs.readdirSync(folder);
  const s = Session.start({ dir, env: { TMPDIR: tmp }, files: { "f.txt": "start\n" }, extensions: { "slow.ts": SLOW } });
  t.after(() => s.child.kill("SIGKILL"));
  const child = (name, ...steps) => ({ name: "Agent", arguments: { description: "x", name, prompt: script(...steps, { text: "ok" }) } });
  await s.prompt({ tools: [child("one", read("f.txt"), write("f.txt", "start\nslow\n"), bash("touch through")), child("two", read("f.txt"), bash("until [ -e held ]; do sleep 0.05; done"), write("f.txt", "two"), edit("f.txt", "start", "two"), bash("touch refused; until [ -e through ]; do sleep 0.05; done"), write("f.txt", "two"), edit("f.txt", "slow\n", "slow\ntwo\n"))] }, { text: "ok" });
  await until(() => fs.existsSync(path.join(s.cwd, "refused")), "both refusals");
  const [name] = claims();
  assert.match(name, /^[0-9a-f]{32}\.claim$/);
  assert.equal(fs.statSync(folder).mode & 0o777, 0o700);
  const old = () => fs.utimesSync(path.join(folder, name), new Date(), new Date(Date.now() - 11_000));
  old();
  await until(() => Date.now() - fs.statSync(path.join(folder, name)).mtimeMs < 5000, "a sign of the holder");
  fs.writeFileSync(path.join(s.cwd, "go"), "");
  await until(() => s.notices().join("").match(/<subagent /g)?.length === 2, "both results");
  assert.equal(there(s, "f.txt"), "start\nslow\ntwo\n");
  assert.deepEqual(claims(), []);
  s.fails(2, TAKEN);
  s.fails(1, CHANGED);
  // A child that was killed in the middle of a write leaves its claim behind.
  fs.writeFileSync(path.join(folder, name), "");
  old();
  await s.idle();
  await s.prompt(agent(script(read("f.txt"), write("f.txt", "three"), write("f.txt", "four"), { text: "ok" }), { run_in_background: false }), { text: "ok" });
  await until(() => s.results("Agent").length === 3, "the third child");
  assert.equal(there(s, "f.txt"), "four");
  assert.deepEqual(claims(), []);
  await s.stop();
});

/** A child that only this check knows: `begin` gives why a call may not run, and `end` ends it. */
const guard = (cwd, stored = []) => {
  const on = {};
  const entries = [...stored];
  const pi = { on: (name, handler) => (on[name] = handler), getActiveTools: () => ["read", "write"], appendEntry: (customType, data) => void entries.push({ type: "custom", customType, data }) };
  guardWrites(pi);
  let id = 0;
  const recall = () => on.session_tree({}, { sessionManager: { getBranch: () => entries } });
  recall();
  const begin = async (toolName, name) => {
    const toolCallId = `c${++id}`;
    const answer = await on.tool_call({ toolName, toolCallId, input: { path: name } }, { cwd });
    return { reason: answer?.reason, end: (isError = false) => on.tool_execution_end({ toolCallId, isError }) };
  };
  return { pi, entries, recall, begin };
};

test("one alone takes over an abandoned claim, and a claim ends also where the session file cannot be written", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-claims-"));
  const before = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  t.after(() => {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
    fs.rmSync(dir, { recursive: true });
  });
  const folder = path.join(dir, `subagents-claims-${process.getuid()}`);
  const first = await guard(dir).begin("write", "a.txt");
  const [name] = fs.readdirSync(folder);
  await first.end();
  for (let round = 0; round < 20; round += 1) {
    fs.writeFileSync(path.join(folder, name), "");
    fs.utimesSync(path.join(folder, name), new Date(), new Date(Date.now() - 11_000));
    const calls = await Promise.all(Array.from({ length: 12 }, () => guard(dir).begin("write", "a.txt")));
    assert.equal(calls.filter(({ reason }) => reason === undefined).length, 1);
    assert.ok(calls.every(({ reason }) => reason === undefined || TAKEN.test(reason)));
    for (const { end } of calls) await end();
    assert.deepEqual(fs.readdirSync(folder), []);
  }
  // A holder that was asleep is still there, and one that lets go at this moment leaves the file to one other alone.
  const asleep = await guard(dir).begin("write", "a.txt");
  fs.utimesSync(path.join(folder, name), new Date(), new Date(Date.now() - 60_000));
  assert.match((await guard(dir).begin("write", "a.txt")).reason, TAKEN);
  await asleep.end();
  for (let round = 0; round < 50; round += 1) {
    const holder = await guard(dir).begin("write", "a.txt");
    const [, ...calls] = await Promise.all([holder.end(), ...Array.from({ length: 8 }, async (_, i) => (await sleep(i % 2), guard(dir).begin("write", "a.txt")))]);
    assert.ok(calls.filter(({ reason }) => reason === undefined).length <= 1);
    for (const { end } of calls) await end();
  }
  const full = guard(dir);
  full.pi.appendEntry = () => {
    throw new Error("ENOSPC");
  };
  const call = await full.begin("write", "b.txt");
  fs.writeFileSync(path.join(dir, "b.txt"), "b");
  await assert.rejects(call.end(), /ENOSPC/);
  assert.deepEqual(fs.readdirSync(folder), []);
  // A folder that others can write into holds no claims, and then the state alone counts.
  fs.chmodSync(folder, 0o777);
  await sleep(10);
  for (const { reason, end } of [await guard(dir).begin("write", "c.txt"), await guard(dir).begin("write", "c.txt")]) assert.equal(reason, void (await end()));
  assert.match((await guard(dir).begin("write", "b.txt")).reason, UNREAD);
  assert.deepEqual(fs.readdirSync(folder), []);
});

test("what a child knows of a file is what it saw last, on the branch that it is on", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-seen-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const file = path.join(dir, "a.txt");
  fs.writeFileSync(file, "old");
  const child = guard(dir);
  await (await child.begin("read", file)).end();
  const slow = await child.begin("read", file);
  const write = await child.begin("write", file);
  assert.equal(write.reason, undefined);
  fs.writeFileSync(file, "its own");
  await write.end();
  await slow.end();
  const next = await child.begin("write", file);
  assert.equal(next.reason, undefined, "a read that ends late does not take away what a write showed");
  await next.end(true);
  child.entries.length = 0;
  child.recall();
  const forgotten = await child.begin("write", file);
  assert.match(forgotten.reason, UNREAD);
  await forgotten.end(true);
  // Another one makes the file between the look at it and the edit.
  const other = path.join(dir, "b.txt");
  const edit = await child.begin("edit", other);
  fs.writeFileSync(other, "from another");
  await edit.end();
  const over = await child.begin("write", other);
  assert.match(over.reason, UNREAD);
  await over.end(true);
});

const RELOAD = `export default (pi) => pi.registerCommand("again", { description: "reload", handler: async (_a, ctx) => { await ctx.reload(); } });`;

await test("the check stands behind a reload of the child", { timeout: 60_000 }, async (t) => {
  const s = Session.start({ files: { "a.txt": "a\n" }, extensions: { "again.ts": RELOAD }, env: { PI_SUBAGENTS_DEPTH: "1" } });
  t.after(() => s.child.kill("SIGKILL"));
  await s.prompt(write("a.txt", "x"), { text: "ok" });
  await s.settled(1);
  await s.rpc({ type: "prompt", message: "/again" });
  await s.prompt(write("a.txt", "x"), call("wait_for", {}), { text: "ok" });
  await s.settled(2);
  assert.equal(there(s, "a.txt"), "a\n");
  assert.deepEqual(s.results("write").map(({ text }) => UNREAD.test(text)), [true, true]);
  assert.match(s.results("wait_for")[0].text, /Nothing is being waited for/, "the tools are there too");
  s.fails(2, UNREAD);
  await s.stop();
});
