import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { Reader } from "../src/reader.ts";
import { Screen, inOrder, layout } from "../src/screen.ts";
import { Transcript, ribbon, summarize } from "../src/transcript.ts";
import { until } from "./support/session.mjs";

const plain = { fg: (_c, t) => t, bold: (t) => t, inverse: (t) => `\x1b[7m${t}\x1b[27m` };
let dir;
before(() => {
  initTheme("dark");
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-screen-"));
});
/** Every screen that a test opened. Its timer would hold the process behind a test that failed. */
const opened = new Set();
after(() => {
  for (const screen of opened) screen.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

const line = (value) => `${JSON.stringify(value)}\n`;
const message = (m) => line({ type: "message", message: m });
const user = (text, at) => message({ role: "user", content: [{ type: "text", text }], timestamp: at });
const says = (at, took, ...content) => message({ role: "assistant", content, timestamp: at, durationMs: took, stopReason: content.some((c) => c.type === "toolCall") ? "toolUse" : "stop" });
const text = (t) => ({ type: "text", text: t });
const uses = (id, name, args) => ({ type: "toolCall", id, name, arguments: args });
const result = (id, at, took, out, more = {}) => message({ role: "toolResult", toolCallId: id, toolName: "x", content: [text(out)], isError: false, durationMs: took, timestamp: at, ...more });

const T0 = 1_798_000_000_000;
const RUN =
  line({ type: "session", version: 3, id: "x" }) +
  message({ role: "system", content: "long", timestamp: T0 }) +
  user("Fix the parser.\n1\n2\n3\n4\n5\n6", T0) +
  says(T0, 2000, { type: "thinking", thinking: "Where is\nthe table?" }, text("I read it first."), uses("a", "bash", { command: "ls\necho two" })) +
  result("a", T0 + 5000, 3000, "one\ttab\n\x1b[31mred\x1b[0m 漢字かな\nsecret word") +
  says(T0 + 5000, 1000, uses("b", "edit", { path: "src/p.ts", edits: [{}, {}] }), uses("c", "read", { path: "x.ts", offset: 10, limit: 5 })) +
  message({ role: "toolResult", toolCallId: "b", toolName: "edit", content: [text("done")], details: { diff: "  1 same\n- 2 old\n+ 2 new" }, isError: false, durationMs: 10, timestamp: T0 + 6010 }) +
  result("c", T0 + 6020, 20, "no such file", { isError: true }) +
  says(T0 + 6020, 1000, text("## Done\n\nThe table was **built twice**."));

const write = (name, content) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
};
const load = async (name, content) => {
  const transcript = new Transcript(write(name, content));
  await transcript.refresh();
  return transcript;
};

test("a session file becomes steps with their times, results and failures", async () => {
  const t = await load("steps.jsonl", RUN);
  assert.deepEqual(
    t.steps.map((s) => [s.kind, s.text.split("\n")[0], s.to - s.from, s.tool?.result?.error]),
    [["brief", "Fix the parser.", 0, undefined], ["thinking", "Where is", 2000, undefined], ["text", "I read it first.", 2000, undefined], ["tool", "ls", 3000, false], ["tool", "src/p.ts", 10, false], ["tool", "x.ts:10-14", 20, true], ["text", "## Done", 1000, undefined]],
  );
  assert.equal(t.output(t.steps[4]).diff, "  1 same\n- 2 old\n+ 2 new");
  assert.match(t.output(t.steps[3]).text, /secret word/);
  assert.equal(summarize("web", { q: "x", n: 3, o: {} }), "x 3");
});

test("what is appended later is read from where the last read ended, also when a line arrives in halves", async () => {
  const cut = RUN.length - 60;
  const t = await load("grow.jsonl", RUN.slice(0, cut));
  assert.equal(t.steps.length, 6);
  fs.appendFileSync(t.file, RUN.slice(cut));
  await t.refresh();
  await t.refresh();
  assert.equal(t.steps.length, 7);
});

test("a line longer than the read buffer is read whole", async () => {
  const t = await load("long.jsonl", `${says(T0, 1, uses("a", "bash", { command: "cat" }))}${result("a", T0 + 9, 5, "x".repeat(3_000_000))}${says(T0 + 9, 1, text("after"))}`);
  assert.equal(t.steps.length, 2);
  assert.equal(t.output(t.steps[0]).text.length, 3_000_000);
});

test("a call without a result is lost once the model goes on", async () => {
  const t = await load("lost.jsonl", says(T0, 1, uses("a", "bash", { command: "sleep" })) + user("go on", T0 + 10));
  assert.equal(t.steps[0].tool.lost, undefined);
  fs.appendFileSync(t.file, says(T0 + 20, 1, text("ok")));
  await t.refresh();
  assert.equal(t.steps[0].tool.lost, true);
});

test("search finds text in messages and in results, and minds case only when asked to", async () => {
  const t = await load("search.jsonl", RUN);
  assert.deepEqual(await t.search("secret word"), [3]);
  assert.deepEqual(await t.search("done"), [4, 6]);
  assert.deepEqual(await t.search("Done"), [6]);
  assert.deepEqual(await t.search('"'), []);
});

test("a ribbon shows short failures and changes, leaves out idle time, and points at steps", () => {
  const span = (from, to, kind, step) => ({ from, to, kind, step });
  const r = ribbon([span(0, 50_000, "model", 0), span(50_000, 50_001, "error", 1), span(50_001, 100_000, "tool", 2), span(9_000_000, 9_100_000, "tool", 3)], 20);
  assert.equal(r.ms, 200_000);
  assert.deepEqual(r.cells.map((c) => c.kind[0]).join(""), "mmmmmetttttttttttttt");
  assert.deepEqual([r.cells[5].step, r.cells[19].step, r.column(9_000_000)], [1, 3, 10]);
  const busy = ribbon(Array.from({ length: 400 }, (_, i) => span(i * 1000, i * 1000 + 1000, i % 10 ? "tool" : "error", i)), 10);
  assert.ok(busy.cells.every((c) => c.kind === "tool"), "one failure in ten steps does not mark a crowded column");
  assert.deepEqual(ribbon([], 5).cells.map((c) => c.kind), Array(5).fill("idle"));
});

test("the reader shows each line once from start to end, and back", async () => {
  const many = Array.from({ length: 60 }, (_, i) => says(T0 + i * 10, 1, ...(i % 3 ? [] : [text(`Message ${i}\n\nwith two parts`)]), uses(`c${i}`, "bash", { command: `echo ${i}` })) + result(`c${i}`, T0 + i * 10 + 5, 1, `out ${i}`)).join("");
  const reader = new Reader(await load("many.jsonl", many), plain);
  const all = reader.render(60, 10_000, 0).map((r) => r.text);
  reader.select(0, 0);
  const down = reader.render(60, 9, 0).map((r) => r.text);
  for (let i = 0; i < 500 && !reader.follow; i++) {
    reader.scroll(1, 0);
    down.push(reader.render(60, 9, 0).at(-1).text);
  }
  assert.deepEqual(down.slice(0, all.length), all);
  assert.ok(down.length - all.length <= 1);
  const up = [];
  for (let i = 0; i < 500; i++) {
    up.push(reader.render(60, 9, 0)[0].text);
    reader.scroll(-1, 0);
  }
  assert.deepEqual(up.slice(0, all.length - 8).reverse().map(String), all.slice(0, all.length - 8));
  reader.select(30, 0);
  assert.ok(reader.render(60, 9, 0).some((r) => r.step === 30));
});

test("a step taller than the window is read through before the next one", async () => {
  const reader = new Reader(await load("tall.jsonl", says(T0, 1, text(Array.from({ length: 30 }, (_, i) => `- item ${i}`).join("\n"))) + says(T0 + 5, 1, text("next"))), plain);
  reader.render(40, 10, 0);
  reader.select(0, 0);
  const seen = new Set();
  let presses = 0;
  while (reader.selected === 0 && presses++ < 20) {
    for (const row of reader.render(40, 10, 0)) seen.add(stripVTControlCharacters(row.text).trim());
    reader.move(1, 0);
  }
  for (let i = 0; i < 30; i++) assert.ok(seen.has(`- item ${i}`), `item ${i} after ${presses} presses`);
  assert.equal(reader.selected, 1);
});

const spent = { turns: 3, usage: { cost: { total: 0.123 } } };
const child = (name, state, more = {}) => ({ id: name, name, label: `job of ${name} 漢字`, role: "worker", model: "p/global.anthropic.claude-opus-5-6", effort: "high", state, passes: 1, startedAt: Date.now() - 65_000, ...(state === "running" ? {} : { endedAt: Date.now() - 5000 }), spent, ...more });

function open(children, files = {}, size = { columns: 120, rows: 30 }) {
  const calls = [];
  const listeners = new Set();
  const manager = {
    list: () => children,
    get activeCount() {
      return children.filter((c) => c.state === "running").length;
    },
    file: (c) => files[c.id],
    listen: (l) => (listeners.add(l), () => listeners.delete(l)),
    steer: async (c, said) => (calls.push(["steer", c.name, said]), `${c.name} reads it.`),
    stop: async (c, why) => void calls.push(["stop", c.name, why]),
    tell: () => {},
  };
  const outcomes = [];
  const tui = { terminal: size, requestRender() {} };
  const keys = { matches: (data, id) => ({ "tui.select.up": "\x1b[A", "tui.select.down": "\x1b[B", "tui.select.cancel": "\x1b", "tui.select.pageUp": "\x1b[5~", "tui.select.pageDown": "\x1b[6~" })[id] === data };
  const screen = new Screen(tui, plain, keys, manager, (o) => outcomes.push(o));
  opened.add(screen);
  return { screen, calls, outcomes, size, listeners, draw: () => screen.render(size.columns), press: (...all) => all.forEach((k) => screen.handleInput(k)) };
}

test("both panes from 104 columns on, one at a time below; the head shrinks with the height", () => {
  assert.deepEqual(layout(104, 30, false), { list: 30, run: 71, body: 29, head: 4 });
  assert.equal(layout(200, 30, true).list, 44);
  assert.deepEqual(layout(80, 15, false), { list: 80, run: 0, body: 14, head: 2 });
  assert.deepEqual(layout(80, 10, true), { list: 0, run: 80, body: 9, head: 1 });
});

test("running children come first, and the latest to end leads the rest", () => {
  const order = inOrder([child("old", "done", { endedAt: 1 }), child("new", "failed", { endedAt: 9 }), child("line", "queued"), child("run", "running")]);
  assert.deepEqual(order.map((c) => c.name), ["run", "line", "new", "old"]);
});

test("the word on a child without a run fits too", () => {
  for (const state of ["queued", "running", "done"]) {
    const s = open([child("kid", state)], {}, { columns: 24, rows: 12 });
    s.press("\r");
    const lines = s.draw();
    assert.ok(lines.some((l) => /It starts|It is starting|Its session/.test(l)), state);
    for (const l of lines) assert.ok(visibleWidth(l) <= 24, l);
  }
});

test("every row fits at every size, in every state of the screen", async () => {
  const run = write("fit.jsonl", RUN);
  const children = [child("run-漢字-with-a-very-long-name-indeed", "running", { pass: { progress: { since: Date.now(), phase: "model", doing: "bash x", unread: 0, live: { kind: "text", text: `writing 漢字 ${"long ".repeat(80)}` } }, spent, watchLive: () => () => {} } }), child("bad", "failed", { error: `boom ${"why ".repeat(60)}` }), child("wait", "queued"), ...Array.from({ length: 30 }, (_, i) => child(`k${i}`, "done"))];
  const files = Object.fromEntries(children.map((c) => [c.id, run]));
  for (const columns of [10, 24, 31, 50, 80, 103, 104, 140, 260]) {
    for (const rows of [5, 8, 12, 20, 24, 60]) {
      const s = open(children, files);
      await until(() => s.draw().some((l) => l.includes("built twice")), "the run");
      Object.assign(s.size, { columns, rows });
      for (const key of ["", "\r", "\x1b[A", "\x1b[A", "\r", "?", "?", "/", "secret", "\r", "s", "\x1b", "x", "\x1b[6~", "\t", "\x1b", "\x1b"]) {
        if (key) s.press(key);
        const lines = s.draw();
        assert.ok(lines.length <= rows, `${columns}x${rows} after ${JSON.stringify(key)}: ${lines.length} rows`);
        for (const l of lines) assert.ok(visibleWidth(l) <= columns, `${columns}x${rows} after ${JSON.stringify(key)}: ${JSON.stringify(l)}`);
      }
      s.screen.dispose();
      assert.equal(s.listeners.size, 0);
    }
  }
});

test("keys read, open, jump, find, message and stop; each hint names a key that works", async () => {
  const run = write("keys.jsonl", RUN);
  const s = open([child("kid", "running", { pass: { progress: { since: Date.now(), phase: "tools", doing: "", unread: 0 }, spent, watchLive: () => () => {} } }), child("other", "done")], { kid: run, other: run });
  await until(() => s.draw().some((l) => l.includes("built twice")), "the run");
  assert.match(s.draw().at(-1), /enter read.*s send a message.*x stop.*a new subagent.*\? keys.*esc close/);
  s.press("\r", "E");
  assert.ok(s.draw().some((l) => /▎ ✗ read x\.ts:10-14/.test(l)));
  s.press("W", "\r");
  assert.ok(s.draw().some((l) => l.includes("+ 2 new")));
  s.press("/", "s", "e", "c", "r", "e", "t", "\r");
  await until(() => s.draw().at(-1).includes("1/1"), "the match");
  s.press("\r");
  assert.ok(s.draw().some((l) => l.includes("red 漢字かな")), "escape sequences are taken out of what a tool printed");
  s.press("\x1b", "s", ..."look left", "\r");
  assert.deepEqual(s.calls, [["steer", "kid", "look left"]]);
  s.press("x");
  assert.match(s.draw().at(-1), /Press x again/);
  s.press("j", "x");
  assert.equal(s.calls.length, 1, "another key takes the question back");
  s.press("x");
  assert.deepEqual(s.calls[1], ["stop", "kid", "the user stopped it"]);
  s.press("\t");
  assert.ok(s.draw().some((l) => /other {2}job of other/.test(l)));
  s.press("\x1b", "a");
  assert.deepEqual(s.outcomes, [{ kind: "new" }]);
  s.press("\x1b");
  assert.deepEqual(s.outcomes[1], { kind: "close" });
});

test("a click opens a step, a click on the ribbon goes to that time, the wheel scrolls", async () => {
  const run = write("mouse.jsonl", RUN);
  const s = open([child("kid", "done"), child("two", "done")], { kid: run, two: run });
  await until(() => s.draw().some((l) => l.includes("built twice")), "the run");
  const at = (type, x, y, more = {}) => s.screen.handleMouse({ type, button: "left", x, y, screenX: x, screenY: y, width: 120, height: 30, shift: false, alt: false, ctrl: false, ...more });
  const row = s.draw().findIndex((l) => l.includes("edit src/p.ts"));
  assert.equal(at("click", 60, row).handled, true);
  assert.ok(s.draw().some((l) => l.includes("- 2 old")));
  at("click", layout(120, 30, true).list + 3, 2);
  assert.ok(s.draw().some((l) => /▎ .*(Fix the parser|Where is|I read)/.test(l)));
  s.size.rows = 12;
  const before = s.draw();
  at("wheel", 60, 8, { wheelDelta: 3, height: 12 });
  assert.notDeepEqual(s.draw(), before);
  s.size.rows = 30;
  const two = s.draw().findIndex((l) => /two/.test(l.slice(0, 30)));
  at("click", 5, two);
  assert.ok(s.draw().some((l) => /two {2}job of two/.test(l)));
});

test("without a subagent the screen says how to start one", () => {
  const s = open([]);
  assert.ok(s.draw().some((l) => l.includes("press a to start one")));
  s.press("\r", "s", "x", "/", "\t", "j");
  assert.equal(s.calls.length, 0);
});

test("paths are shown from the child's folder, or from home", () => {
  assert.equal(summarize("read", { path: "/w/src/a.ts", offset: 3 }, "/w"), "src/a.ts:3");
  assert.equal(summarize("edit", { path: `${os.homedir()}/x.ts` }, "/w"), "~/x.ts");
  assert.equal(summarize("bash", { command: "ls /w/src" }, "/w"), "ls /w/src");
});

test("what is being written follows the last step, wrapped, and keeps to its share in a long run", async () => {
  const live = { kind: "text", text: `First paragraph ${"goes on ".repeat(30)}\n\n**Last words**` };
  const kid = child("kid", "running", { pass: { progress: { since: Date.now(), phase: "model", doing: "bash ls", unread: 0, live }, spent: { ...spent, turns: 0 }, watchLive: () => () => {} } });
  const short = write("live.jsonl", says(T0, 1, uses("a", "bash", { command: "ls" })) + result("a", T0 + 5, 1, "x"));
  const s = open([kid], { kid: short });
  await until(() => s.draw().some((l) => l.includes("$ ls")), "the run");
  const lines = s.draw().map((l) => stripVTControlCharacters(l).slice(33));
  const at = lines.findIndex((l) => l.includes("$ ls"));
  assert.match(lines[at + 2], /First paragraph goes on/);
  assert.ok(lines.findIndex((l) => l.includes("Last words")) > at + 4);
  live.text = "word\n\n".repeat(5000);
  const long = write("live-long.jsonl", Array.from({ length: 80 }, (_, i) => says(T0 + i * 10, 1, uses(`c${i}`, "bash", { command: `echo ${i}` })) + result(`c${i}`, T0 + i * 10 + 5, 1, "x")).join(""));
  const l = open([kid], { kid: long });
  await until(() => l.draw().some((row) => row.includes("echo 79")), "the long run");
  assert.equal(l.draw().length, 30);
  assert.ok(l.draw().filter((row) => row.includes("$ echo")).length >= 16);
});
